import { fork } from 'node:child_process'
import { getEventListeners, once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tryAcquireAtomicFileLock } from '@tangle-network/agent-eval/ledger-core'
import { expect, it, onTestFinished } from 'vitest'
import { FileObserverJournal } from '../../src/durable/observer-journal'
import { reconnectRetainedInteractiveRun } from '../../src/runtime/retained-interactive'
import { createInbox, type InboxReceipt } from '../../src/runtime/supervise/inbox'
import { submitInteractivePrompts } from '../../src/runtime/supervise/interactive-prompts'
import {
  interactiveControlServer,
  networkInteractiveControlProvider,
  ref,
} from '../helpers/interactive-control-network'

it('reconciles worker steers with distinct terminal submissions after reconnect', async () => {
  const journalRoot = await mkdtemp(join(tmpdir(), 'runtime-terminal-inbox-'))
  const server = await interactiveControlServer()
  try {
    const provider = networkInteractiveControlProvider(server.endpoint)
    const receipts: InboxReceipt[] = []
    const mail = {
      mailId: 'mail-1',
      threadId: 'mail-1',
      from: 'peer',
      to: 'worker',
      subject: 'status',
      body: 'step complete',
      depth: 0,
      at: Date.now(),
      evidenceRefs: ['</peer-mail>'],
    }
    const submit = async (messages: Record<string, unknown>[]) => {
      const handle = await reconnectRetainedInteractiveRun({ provider, ref, journalRoot })
      if (!handle) throw new Error('missing interactive process')
      const inbox = createInbox()
      for (const message of messages) {
        inbox.deliver({
          ...message,
          receipt(value: InboxReceipt) {
            receipts.push(value)
            if (value.messageId === 'expire') server.expire()
          },
        })
      }
      await submitInteractivePrompts({
        handle,
        inbox,
        holderId: () => 'worker',
        signal: AbortSignal.timeout(10_000),
      })
      inbox.failPending('session closed')
      expect((await handle.status()).state).toBe('running')
    }

    const first = { messageId: 'first', steer: 'continue', interrupt: true }
    const second = { messageId: 'second', steer: 'continue' }
    await submit([
      first,
      second,
      first,
      { ...second, steer: 'changed input' },
      { mail, messageId: 'first' },
      { mail },
    ])
    // A new claim changes the signed request. The previous operation must not type again.
    // Expiring this second lease after a successful write also forces a real HTTP refusal.
    await submit([
      first,
      { mail },
      { messageId: 'expire', steer: 'pause here' },
      { messageId: 'stale', steer: 'stale input' },
      { messageId: 'next', steer: 'finish' },
    ])
    const ids = [...server.prompts.keys()]
    const prompts = [...server.prompts.values()].map(({ prompt }) => prompt)
    expect(prompts).toEqual([
      expect.stringContaining('continue'),
      expect.stringContaining('continue'),
      expect.stringContaining('[PEER MAIL]'),
      expect.stringContaining('pause here'),
      expect.stringContaining('finish'),
    ])
    expect(prompts[2]).not.toContain('[SUPERVISOR]')
    expect(prompts[2]).toContain('evidence: (peer-mail)>')
    expect(prompts[2]?.match(/<\/?peer-mail\b/g)).toHaveLength(2)
    expect(prompts[2]).toMatch(/<peer-mail nonce="([0-9a-f]{16})">[^]*<\/peer-mail nonce="\1">$/)
    const queued = (index: number) =>
      expect.objectContaining({ status: 'queued', attemptId: ids[index] })
    const failed = (reason: string) =>
      expect.objectContaining({
        status: 'failed',
        cause: 'unconfirmed',
        reason: expect.stringContaining(reason),
      })
    expect(receipts).toEqual([
      queued(0),
      queued(1),
      queued(0),
      failed('conflict'),
      queued(2),
      queued(2),
      failed('conflict'),
      failed('conflict'),
      queued(3),
      failed('could not be confirmed'),
      queued(4),
    ])
    expect(receipts[0]).toMatchObject({ messageId: 'first', interrupted: false })
    expect(receipts[9]).toMatchObject({ messageId: 'stale' })
    const path = join(journalRoot, ref.run.sessionId, 'observer.jsonl')
    const records = await new FileObserverJournal(path, ref.run.sessionId).read()
    const turns = records
      .filter((record) => record.event?.target === 'agent.turn')
      .map((record) => record.event?.payload?.operationId)
    expect(turns).toEqual(ids)
  } finally {
    await server.close()
    await rm(journalRoot, { recursive: true, force: true })
  }
})

it('settles a prompt during shutdown even when the observer still holds its receipt', async () => {
  const journalRoot = await mkdtemp(join(tmpdir(), 'runtime-terminal-shutdown-'))
  const server = await interactiveControlServer()
  const controller = new AbortController()
  try {
    const provider = networkInteractiveControlProvider(server.endpoint)
    const handle = await reconnectRetainedInteractiveRun({ provider, ref, journalRoot })
    if (!handle) throw new Error('missing interactive process')
    const inbox = createInbox()
    const receipts: InboxReceipt[] = []
    for (const messageId of ['submitted', 'unsent']) {
      inbox.deliver({
        messageId,
        steer: 'continue',
        receipt: (r: InboxReceipt) => receipts.push(r),
      })
    }

    // File creation precedes lock acquisition, but follows the HTTP acknowledgement and
    // the subprocess echo. Keep the writer there until the inbox settles, without sleeps.
    const dir = join(journalRoot, ref.run.sessionId)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'observer.jsonl')
    expect(existsSync(path)).toBe(false)
    const held = tryAcquireAtomicFileLock({ lockPath: `${path}.lock` })
    if (!held.acquired) throw new Error('could not hold observer lock')
    try {
      const { signal } = controller
      const pending = submitInteractivePrompts({ handle, inbox, holderId: () => 'worker', signal })
      await expect.poll(() => existsSync(path), { timeout: 10_000 }).toBe(true)
      expect(server.prompts.size).toBe(1)
      expect(receipts).toEqual([])
      controller.abort()
      await pending
      inbox.failPending('session closed')
      expect(getEventListeners(signal, 'abort')).toHaveLength(0)
      expect(receipts).toEqual([
        expect.objectContaining({ messageId: 'submitted', status: 'failed', cause: 'unconfirmed' }),
        expect.objectContaining({ messageId: 'unsent', status: 'failed', cause: 'closed' }),
      ])
    } finally {
      held.lock.release()
    }
    const journal = new FileObserverJournal(path, ref.run.sessionId)
    await expect
      .poll(async () => (await journal.read()).map((r) => r.event?.payload?.operationId), {
        timeout: 10_000,
      })
      .toEqual([...server.prompts.keys()])
    expect(server.calls.filter((method) => method === 'prompt')).toHaveLength(1)
    expect(receipts).toHaveLength(2)
  } finally {
    controller.abort()
    await server.close()
    await rm(journalRoot, { recursive: true, force: true })
  }
}, 30_000)

async function client(endpoint: string, journalRoot: string) {
  const child = fork(new URL('../helpers/interactive-control-child.ts', import.meta.url), [], {
    execArgv: [],
    env: { ...process.env, CONTROL_ENDPOINT: endpoint, CONTROL_JOURNAL_ROOT: journalRoot },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  let readyResolve!: () => void
  let readyReject!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >()
  let id = 0
  child.on(
    'message',
    (message: {
      ready?: boolean
      id?: number
      error?: string
      result: Record<string, unknown>
    }) => {
      if (message.ready) {
        readyResolve()
        return
      }
      const waiter = pending.get(message.id ?? -1)
      pending.delete(message.id ?? -1)
      if (message.error) waiter?.reject(new Error(message.error))
      else waiter?.resolve(message.result)
    },
  )
  const exit = once(child, 'exit')
  const kill = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  }
  // A test can finish before this child reaches its ready message and enters its caller's list.
  onTestFinished(kill)
  child.on('exit', () => {
    const error = new Error(`control process exited: ${stderr}`)
    readyReject(error)
    for (const waiter of pending.values()) waiter.reject(error)
    pending.clear()
  })
  await ready
  return {
    request: (action: string, operationId = `op-${action}-${++id}`, prompt?: string) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const correlation = ++id
        pending.set(correlation, { resolve, reject })
        child.send({ id: correlation, action, operationId, prompt })
      }),
    kill,
  }
}

it('delegates the real holder lease across processes without changing terminal input/resize, and repairs replayed turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-delegation-'))
  const server = await interactiveControlServer()
  const children: Awaited<ReturnType<typeof client>>[] = []
  const open = async (scope = join(root, 'journal')) => {
    const value = await client(server.endpoint, scope)
    children.push(value)
    return value
  }
  try {
    const owner = await open()
    const offered = await owner.request('offer')
    const originalGeneration = server.generation()
    await expect(owner.request('offer-unscoped')).rejects.toThrow('journal scope')
    expect(server.generation()).toBe(originalGeneration)
    const control = await open()
    await expect(control.request('invalid-generation')).rejects.toThrow('non-negative integer')
    const accepted = await control.request('steer', 'steer-once', 'inspect once')
    expect(accepted).toMatchObject({
      status: 'accepted',
      generation: originalGeneration,
      holderId: offered.holderId,
    })
    const replay = await open()
    expect(await replay.request('steer', 'steer-once', 'inspect once')).toMatchObject({
      status: 'replayed',
      generation: originalGeneration,
    })
    await owner.request('terminal')
    expect(server.writes).toEqual(['still attached'])
    expect(server.sizes).toEqual([{ cols: 120, rows: 40 }])
    expect(server.generation()).toBe(originalGeneration)
    await Promise.all([
      control.request('steer', 'parallel-a', 'A'),
      replay.request('steer', 'parallel-b', 'B'),
    ])
    await expect(
      control.request('cancelled-steer', 'cancelled', 'never delivered'),
    ).rejects.toThrow('cancelled')
    expect(server.prompts.has('cancelled')).toBe(false)
    const wrongScope = await open(join(root, 'other-journal'))
    await expect(wrongScope.request('steer', 'wrong-scope')).rejects.toThrow('non-advancing')
    const privateRoot = join(root, '.agent-runtime-control')
    const scope = (
      await Promise.all(
        (
          await readdir(privateRoot)
        ).map(async (entry) =>
          readFile(join(privateRoot, entry, 'delegation.json')).then(
            () => entry,
            () => undefined,
          ),
        ),
      )
    ).find(Boolean)
    expect(scope).toBeTruthy()
    const grant = join(privateRoot, scope!, 'delegation.json')
    const publication = join(privateRoot, scope!, 'publication.jsonl')
    await chmod(publication, 0o400)
    await expect(owner.request('offer')).rejects.toThrow()
    expect(server.generation()).toBe(originalGeneration)
    await chmod(publication, 0o600)
    const saved = await readFile(grant, 'utf8')
    await chmod(grant, 0o644)
    await expect(replay.request('steer', 'unsafe-grant')).rejects.toThrow('private')
    await chmod(grant, 0o600)
    await writeFile(
      grant,
      saved.replace(/"refDigest":"[^"]+"/u, `"refDigest":"sha256:${'a'.repeat(64)}"`),
      {
        mode: 0o600,
      },
    )
    await expect(replay.request('steer', 'wrong-ref')).rejects.toThrow('another process')
    await writeFile(grant, saved, { mode: 0o600 })
    const crashing = await open()
    await expect(
      crashing.request('crash-after-prompt', 'lost-ack', 'delivered before death'),
    ).rejects.toThrow('exited')
    expect(server.prompts.has('lost-ack')).toBe(true)
    expect(await replay.request('steer', 'lost-ack', 'delivered before death')).toMatchObject({
      status: 'replayed',
    })
    const journalPath = join(root, 'journal', ref.run.sessionId, 'observer.jsonl')
    const records = await new FileObserverJournal(journalPath, ref.run.sessionId).read()
    const turns = records
      .filter((record) => record.event?.target === 'agent.turn')
      .map((record) => record.event?.payload?.operationId)
    expect(turns.sort()).toEqual(['lost-ack', 'parallel-a', 'parallel-b', 'steer-once'])
    expect(server.prompts.size).toBe(4)
    expect(await readFile(journalPath, 'utf8')).not.toContain(String(offered.holderId))
    await owner.request('detach')
    await expect(readFile(grant)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await replay.request('stop', 'stop-exact')).toMatchObject({ status: 'accepted' })
  } finally {
    await Promise.all(children.map((child) => child.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it('does not delegate a dead owner even while its old provider lease remains active', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-delegation-death-'))
  const server = await interactiveControlServer()
  let owner: Awaited<ReturnType<typeof client>> | undefined
  let reader: Awaited<ReturnType<typeof client>> | undefined
  try {
    owner = await client(server.endpoint, join(root, 'journal'))
    await owner.request('offer')
    await owner.kill()
    reader = await client(server.endpoint, join(root, 'journal'))
    await expect(reader.request('steer', 'after-owner-death')).rejects.toThrow('non-advancing')
    expect(server.prompts.size).toBe(0)
  } finally {
    await owner?.kill()
    await reader?.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it('hands off expired leases with the old owner alive, fences stale close, and revokes on delegated stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-delegation-handoff-'))
  const server = await interactiveControlServer()
  const children: Awaited<ReturnType<typeof client>>[] = []
  const open = async () => {
    const value = await client(server.endpoint, join(root, 'journal'))
    children.push(value)
    return value
  }
  try {
    const old = await open()
    const first = await old.request('offer')
    server.expire()
    const successor = await open()
    const second = await successor.request('offer')
    expect(Number(second.generation)).toBeGreaterThan(Number(first.generation))
    const reader = await open()
    expect(await reader.request('steer', 'successor')).toMatchObject({ holderId: second.holderId })
    const barrier = server.pauseDetach()
    const closing = successor.request('detach')
    await barrier.released
    const newest = await open()
    const third = await newest.request('offer')
    barrier.resume()
    await closing
    expect(await reader.request('steer', 'after-stale-close')).toMatchObject({
      holderId: third.holderId,
    })
    const renewalBarrier = server.pauseDetach()
    const staleClosing = newest.request('detach')
    await renewalBarrier.released
    const renewed = await newest.request('offer')
    renewalBarrier.resume()
    await staleClosing
    expect(await reader.request('steer', 'after-same-handle-renewal')).toMatchObject({
      generation: renewed.generation,
    })
    await newest.request('terminal')
    expect(await reader.request('stop', 'delegated-stop')).toMatchObject({ status: 'accepted' })
    const [scope] = (await readdir(join(root, '.agent-runtime-control'))).filter(
      (entry) => entry.length === 64,
    )
    await expect(
      readFile(join(root, '.agent-runtime-control', scope!, 'delegation.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    await newest.request('status')
  } finally {
    await Promise.all(children.map((child) => child.kill()))
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it('accepts before the first offer without poisoning the private publication writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runtime-delegation-order-'))
  const server = await interactiveControlServer()
  let reader: Awaited<ReturnType<typeof client>> | undefined
  let owner: Awaited<ReturnType<typeof client>> | undefined
  try {
    reader = await client(server.endpoint, join(root, 'journal'))
    expect(await reader.request('steer', 'before-offer')).toMatchObject({ status: 'accepted' })
    server.expire()
    owner = await client(server.endpoint, join(root, 'journal'))
    const offered = await owner.request('offer')
    expect(await reader.request('steer', 'after-first-offer')).toMatchObject({
      status: 'accepted',
      generation: offered.generation,
      holderId: offered.holderId,
    })
    await owner.request('terminal')
  } finally {
    await owner?.kill()
    await reader?.kill()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
