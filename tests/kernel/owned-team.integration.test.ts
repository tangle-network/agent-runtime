import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  createFileRunContext,
  createOwnedTeam,
  createSupervisor,
  FileResultBlobStore,
  type OwnedTeamEvent,
} from '../../src/runtime'
import type { AgentSpec } from '../../src/runtime/supervise/types'
import { testAgentProfile } from './test-agent-profile'

it('keeps publications private across nodes, meters live work, cancels a sibling and reopens the archive', async () => {
  const ids = ['author', 'reviewer', 'solver', 'checker']
  const events: OwnedTeamEvent[] = []
  const team = createOwnedTeam({
    members: ids,
    meterThreshold: 10,
    onEvent: (event) => events.push(event),
  })
  const other = createOwnedTeam({ members: ['reviewer', 'publisher'] })
  const reviewer = team.member('reviewer')
  const author = team.member('author')
  const first = author.append('a', 'first publication')
  expect(author.append('a', first.text)).toBe(first)
  expect(() => author.append('a', 'different')).toThrow()
  const reading = author.read({ waitForAllWriters: true })
  expect(events.at(-1)).toEqual({ type: 'idle', member: 'author' })
  reviewer.charge('first', 4)
  reviewer.charge('second', 6)
  expect(reviewer.charge('second', 6)).toBe(10)
  expect(() => reviewer.charge('second', 8)).toThrow()
  expect(events.filter((event) => event.type === 'meter_crossed')).toEqual([
    { type: 'meter_crossed', member: 'reviewer', previous: 4, total: 10, threshold: 10 },
  ])
  for (const id of ids.slice(1)) team.member(id).append('a', id)
  const snapshot = await reading
  expect(snapshot.map((entry) => entry.writer)).toEqual(ids)
  expect(Object.isFrozen(snapshot) && Object.isFrozen(snapshot[0])).toBe(true)
  expect(await other.member('reviewer').read()).toEqual([])
  expect(() => other.member('author')).toThrow()

  const directory = await mkdtemp(join(tmpdir(), 'owned-team-'))
  let child: ReturnType<typeof spawn> | undefined
  let notifyStarted!: () => void
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve
  })
  let exited: Promise<NodeJS.Signals | null> | undefined
  const executorSpec: AgentSpec = {
    profile: testAgentProfile('reviewer'),
    harness: null,
    executor: {
      runtime: 'owned-team-process',
      async execute(_task, signal) {
        // Use only the scope signal here: this process must be stopped through its real Handle.
        child = spawn(process.execPath, ['-e', 'process.send("ready"); process.stdin.resume()'], {
          signal,
          stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
        })
        const error = once(child, 'error')
        exited = new Promise((resolve) => child!.once('exit', (_code, sig) => resolve(sig)))
        await once(child, 'message')
        notifyStarted()
        const [reason] = await error
        throw reason
      },
      resultArtifact() {
        throw new Error('Cancelled child has no terminal artifact')
      },
      async teardown() {
        child?.kill()
        await exited
        return { destroyed: true }
      },
    },
  }
  const worker = { name: 'reviewer', executorSpec, act: async () => 'done' }
  try {
    const context = createFileRunContext(directory)
    const runId = 'owned-team-cancellation'
    await createSupervisor().run(
      {
        name: 'owner',
        async act(_task, scope) {
          const spawned = scope.spawn(worker, 'work', {
            label: 'reviewer',
            budget: { maxIterations: 1 },
          })
          if (!spawned.ok) throw new Error(spawned.reason)
          team.attach('reviewer', spawned.handle)
          await started
          team.closeMember('author')
          expect(team.accept('author')).toBe(true)
          expect(team.accept('solver')).toBe(false)
          await scope.next()
          return 'accepted'
        },
      },
      'coordinate',
      { ...context, resume: false, runId, budget: { maxIterations: 10 } },
    )
    expect(await exited).toBe('SIGTERM')
    const records = await context.journal.loadTree(runId)
    expect(records).toContainEqual(
      expect.objectContaining({ kind: 'cancelled', source: 'worker-handle' }),
    )
    expect(() => reviewer.append('later', 'too late')).toThrow()
    expect(other.member('reviewer').signal.aborted).toBe(false)
    const foreignReader = other.member('reviewer')
    foreignReader.append('private', 'outside the first team')
    const foreignWait = foreignReader.read({ waitForAllWriters: true })
    other.closeMember('publisher')
    await expect(foreignWait).rejects.toThrow('publisher closed without publishing')
    const ref = await team.archive(new FileResultBlobStore(directory))
    expect(await new FileResultBlobStore(directory).get(ref)).toEqual({
      accepted: 'author',
      entries: snapshot,
      members: ids.map((id) => ({ id, tokens: id === 'reviewer' ? 10 : 0 })),
    })
  } finally {
    child?.kill()
    await rm(directory, { recursive: true, force: true })
  }
})
