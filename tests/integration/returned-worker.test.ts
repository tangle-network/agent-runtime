/**
 * A manager gives a finished worker its work back. The worker's computer stopped meanwhile with its
 * files, and a new worker goes on in it, in the same conversation. The computer ends with whoever
 * could still have called the worker back.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import type { MakeWorkerAgent, SettledWorker } from '../../src/mcp/tools/coordination-contracts'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { REBUILT_COMPUTER_NOTICE } from '../../src/runtime/supervise/leaf-continuation'
import { BUDGET_CONTINUATION_TASK } from '../../src/runtime/supervise/retained-executor'
import {
  RunParkedError,
  sleepScopeWait,
  withRunParking,
} from '../../src/runtime/supervise/run-parking'
import { workerFromBackend } from '../../src/runtime/supervise/supervise-worker-backend'
import type { Agent, Scope, SupervisorOpts } from '../../src/runtime/supervise/types'
import { compileFixture } from '../helpers/compile-fixture'
import { type FakeBridgeTurn, startFakeBridge, streamTurn } from '../helpers/fake-cli-bridge'
import { noMoney, perWorker, sleepingComputers, workerProfile } from '../helpers/sleeping-computers'

let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/returned-worker-child.ts')
}, 60_000)
afterAll(async () => {
  await fixture?.dispose()
})

type Reply = Record<string, unknown> & { workerId: string }
type Call = (name: string, args: object) => Promise<Reply>

const until = async (met: () => boolean): Promise<void> => {
  while (!met()) await new Promise((resolve) => setTimeout(resolve, 2))
}

async function freshDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'returned-worker-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const DAY = 24 * 3_600_000

async function manager(
  patienceMs?: number,
  workersOn?: (provider: AgentEnvironmentProvider) => MakeWorkerAgent,
) {
  const computers = sleepingComputers(await freshDirectory(), patienceMs)
  const { service, provider, context, run } = computers
  const makeWorkerAgent = workersOn?.(provider) ?? computers.makeWorkerAgent
  return {
    service,
    manage: (
      act: (call: Call, next: () => Promise<SettledWorker>) => Promise<unknown>,
      options?: Partial<SupervisorOpts>,
    ) =>
      run(async (scope) => {
        const { tools, settled, awaitWake } = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent,
          perWorker,
        })
        const wait = { signal: scope.signal, heartbeatMs: 60_000, debounceMs: 0 }
        let read = 0
        return await act(
          async (name, args) =>
            (await tools.find((tool) => tool.name === name)!.handler(args)) as Reply,
          async () => {
            while (settled().length <= read)
              if ((await awaitWake(wait)) === undefined && settled().length <= read)
                throw new Error('no worker is left to wait for')
            return settled()[read++]!
          },
        )
      }, options),
  }
}

const states = (service: ReturnType<typeof sleepingComputers>['service']): string[] =>
  Object.values(service.computers()).map(({ name, state }) => `${name} ${state}`)

it('goes on in the same computer and conversation, which cost no place meanwhile', async () => {
  const { service, manage } = await manager()
  const stop = Promise.withResolvers<void>()
  service.beforeSleep = (name) => (name === 'writer' ? stop.promise : undefined)
  const replies: Record<string, Reply> = {}
  await manage(
    async (call, next) => {
      const profile = workerProfile('writer')
      const first = await call('spawn_worker', { profile, task: 'Write it.' })
      // The result is here before the computer stopped.
      expect(await next()).toMatchObject({ status: 'done', id: first.workerId })
      expect(states(service)).toEqual(['writer running'])

      // The only place comes free with the stop, so another worker runs while this one sleeps.
      const otherProfile = workerProfile('other')
      const other = await call('spawn_worker', { profile: otherProfile, task: 'Something else.' })
      stop.resolve()
      expect(await next()).toMatchObject({ status: 'done', id: other.workerId })

      const instruction = 'Shorten it.'
      replies.returned = await call('steer_agent', { workerId: first.workerId, instruction })
      const second = replies.returned.workerId
      expect(await next()).toMatchObject({ status: 'done', id: second })
      expect(replies.returned).toMatchObject({
        resumed: 'continued',
        priorWorkerId: first.workerId,
      })
      expect(second).not.toBe(first.workerId)

      replies.again = await call('steer_agent', { workerId: first.workerId, instruction })
      expect(replies.again).toMatchObject({ delivered: false, continuedBy: second })

      // The manager needs it no longer.
      expect(await call('cancel_worker', { workerId: second })).toMatchObject({ released: true })
      expect(states(service).filter((line) => line.startsWith('writer'))).toEqual([])
      return 'finished'
    },
    { environmentPlaces: 1, workerSlots: 1 },
  )
  expect(service.mostRunning).toBe(1)
  const [first, second, ...more] = service.turns().filter(({ name }) => name === 'writer')
  expect(more).toEqual([])
  expect(second).toMatchObject({
    prompt: 'Shorten it.',
    environmentId: first!.environmentId,
    sessionId: first!.sessionId,
    after: first!.executionId,
  })
  expect(second!.executionId).not.toBe(first!.executionId)
  // The end of the run deletes what was only kept to be called back.
  expect(states(service)).toEqual([])
})

it('gives its place to another worker when it is called back before its computer stopped', async () => {
  const { service, manage } = await manager()
  const stop = Promise.withResolvers<void>()
  service.beforeSleep = (name) => (name === 'writer' ? stop.promise : undefined)
  await manage(
    async (call, next) => {
      const profile = workerProfile('writer')
      const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
      await next()
      // This one gets the only worker slot and waits for the only place, and the returned worker
      // waits for that slot.
      const otherProfile = workerProfile('other')
      const other = await call('spawn_worker', { profile: otherProfile, task: 'Something else.' })
      const back = await call('steer_agent', { workerId, instruction: 'Shorten it.' })
      expect(back).toMatchObject({ resumed: 'continued' })
      expect(states(service)).toEqual(['writer running'])
      stop.resolve()
      await expect
        .poll(() => service.turns().map(({ name }) => name), { timeout: 10_000 })
        .toContain('other')
      expect(await next()).toMatchObject({ status: 'done', id: other.workerId })
      expect(await next()).toMatchObject({ status: 'done', id: back.workerId })
      return 'finished'
    },
    { environmentPlaces: 1, workerSlots: 1 },
  )
  expect(service.turns().map(({ name }) => name)).toEqual(['writer', 'other', 'writer'])
  expect(service.mostRunning).toBe(1)
  expect(states(service)).toEqual([])
})

it('calls no worker back under a key, which names work that is done once', async () => {
  const { service, makeWorkerAgent, run } = sleepingComputers(await freshDirectory())
  // What the run threw would only end it, so the answers are read after it.
  let withKey: string[] = []
  let sameKey: unknown
  let withoutKey: unknown
  await run(async (scope) => {
    const writer = makeWorkerAgent(workerProfile('writer'))
    const options = { budget: perWorker, label: 'writer', returnable: true, key: 'draft' }
    const spawned = scope.spawn(writer, 'Write it.', options)
    if (!spawned.ok) throw new Error(spawned.reason)
    const { id } = spawned.handle
    await scope.next()
    await until(() => states(service)[0] === 'writer asleep')
    withKey = ['draft', 'a new key'].map((key) => {
      try {
        const back = scope.spawn(writer, 'Shorten it.', { ...options, key, returnTo: id })
        return back.ok ? `key '${key}' started another worker` : back.reason
      } catch (error) {
        return (error as Error).message
      }
    })
    sameKey = scope.spawn(writer, 'Write it.', options)
    withoutKey = scope.spawn(writer, 'Shorten it.', { ...options, key: undefined, returnTo: id })
    await scope.next()
    return 'finished'
  })
  const refused = expect.stringContaining('`returnTo` takes no `key`')
  expect(withKey).toEqual([refused, refused])
  // The key still answers with the result of its worker, which can still be called back.
  expect(sameKey).toMatchObject({ ok: true, prior: { state: 'completed' } })
  expect(withoutKey).toMatchObject({ ok: true, prior: { state: 'continued' } })
  expect(service.turns().map(({ prompt }) => prompt)).toEqual(['Write it.', 'Shorten it.'])
})

it('takes the same path when a named node is spawned again to resume', async () => {
  const { service, manage } = await manager()
  let again: Reply | undefined
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    again = await call('spawn_worker', { profile, task: 'Shorten it.', continuity: 'resume' })
    expect((await next()).status).toBe('done')
    return 'finished'
  })
  expect(again).toMatchObject({ resumed: 'continued' })
  const turns = service.turns()
  expect(turns.map(({ prompt }) => prompt)).toEqual(['Write it.', 'Shorten it.'])
  expect(new Set(turns.map((turn) => `${turn.environmentId} ${turn.sessionId}`)).size).toBe(1)
})

it.each<{
  why: string
  asked: string[]
  pair?: false
  beforeSleep?: () => never
  budget?: SupervisorOpts['budget']
}>([
  { why: 'its provider cannot stop it', pair: false, asked: ['destroy writer'] },
  {
    why: 'its provider does not confirm the stop',
    beforeSleep: () => {
      throw new Error('502: Bad gateway')
    },
    asked: ['sleep writer', 'destroy writer'],
  },
  {
    why: 'the run cannot pay for another round',
    budget: { maxIterations: 9, maxTokens: 5 },
    asked: ['destroy writer'],
  },
])('deletes the computer of a finished worker when $why', async (row) => {
  const { service, manage } = await manager()
  service.pair = row.pair ?? true
  service.beforeSleep = row.beforeSleep ?? service.beforeSleep
  let reply: Reply | undefined
  await manage(async (call, next) => {
    const { workerId } = await call('spawn_worker', {
      profile: workerProfile('writer'),
      task: 'Write it.',
      ...(row.budget && { budget: row.budget }),
    })
    expect((await next()).status).toBe('done')
    await until(() => states(service).length === 0)
    reply = await call('steer_agent', { workerId, instruction: 'Shorten it.' })
    return 'finished'
  }, row.budget && { budget: row.budget })
  expect(service.asked).toEqual(row.asked)
  expect(reply).toMatchObject({ delivered: false, outcome: 'already-settled' })
  expect(reply!.reason).toContain('spawn a fresh worker')
  expect(service.turns()).toHaveLength(1)
})

it('keeps a computer for a worker that had reserved all of the budget', async () => {
  const { service, manage } = await manager()
  await manage(
    async (call, next) => {
      const { workerId } = await call('spawn_worker', {
        profile: workerProfile('writer'),
        task: 'Write it.',
      })
      await next()
      const instruction = 'Shorten it.'
      const back = await call('steer_agent', { workerId, instruction })
      expect(back).toMatchObject({ resumed: 'continued' })
      await next()
      return 'finished'
    },
    { budget: { maxIterations: 9, maxTokens: perWorker.maxTokens } },
  )
  expect(new Set(service.turns().map(({ environmentId }) => environmentId)).size).toBe(1)
})

const wakes = (service: ReturnType<typeof sleepingComputers>['service']): number =>
  service.asked.filter((what) => what === 'wake writer').length

it.each([
  { why: 'there is no room', error: { code: 'HOST_SLOT_UNAVAILABLE' } },
  { why: 'its provider answers 502', error: { status: 502 } },
])('asks again when $why at the first start', async ({ why, error }) => {
  const { service, manage } = await manager()
  service.beforeWake = () => {
    if (wakes(service) === 1) throw Object.assign(new Error(why), error)
  }
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    await until(() => states(service)[0] === 'writer asleep')
    await call('steer_agent', { workerId, instruction: 'Shorten it.' })
    expect((await next()).status).toBe('done')
    return 'finished'
  })
  expect(service.asked.slice(0, 3)).toEqual(['sleep writer', 'wake writer', 'wake writer'])
  expect(new Set(service.turns().map(({ environmentId }) => environmentId)).size).toBe(1)
})

it('asks for the computer of a worker with a deadline longer than its window', async () => {
  // The way of a real run, which builds the worker with a check before its deadline is known.
  const { service, manage } = await manager(undefined, (provider) =>
    workerFromBackend(
      { backend: 'provider', provider, capacityRetryWindowMs: 1 },
      { check: () => true },
    ),
  )
  service.beforeWake = () => {
    if (wakes(service) < 3) throw new Error('502: Bad gateway')
  }
  await manage(async (call, next) => {
    const { workerId } = await call('spawn_worker', {
      profile: workerProfile('writer'),
      task: 'Write it.',
      budget: { deadlineMs: 15_000 },
    })
    await next()
    await until(() => states(service)[0] === 'writer asleep')
    await call('steer_agent', { workerId, instruction: 'Shorten it.' })
    const ended = await next()
    expect(ended.status, ended.reason).toBe('done')
    return 'finished'
  })
  expect(wakes(service)).toBe(3)
  expect(new Set(service.turns().map(({ environmentId }) => environmentId)).size).toBe(1)
})

it('names the way back to a worker whose conversation a Bridge keeps', async () => {
  const turns: FakeBridgeTurn[] = []
  const bridge = await startFakeBridge((body, res) => {
    turns.push(body)
    streamTurn(res, body, 'written')
  })
  onTestFinished(() => bridge.close())
  const { manage } = await manager(undefined, () =>
    workerFromBackend({ backend: 'bridge', bridgeUrl: bridge.url, bridgeBearer: 'test' }),
  )
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    const reply = await call('steer_agent', { workerId, instruction: 'Shorten it.' })
    expect(reply).toMatchObject({ delivered: false, outcome: 'already-settled' })
    expect(reply.reason).toContain("the same profile ('writer'), continuity: 'resume'")
    // What the reply names does go on in the conversation.
    await call('spawn_worker', { profile, task: 'Shorten it.', continuity: 'resume' })
    expect((await next()).status).toBe('done')
    return 'finished'
  })
  expect(turns).toHaveLength(2)
  expect(new Set(turns.map((turn) => turn.session_id)).size).toBe(1)
})

it('tells a returned worker once that its computer was rebuilt from a backup', async () => {
  const { service, manage } = await manager()
  service.comesBack = () => (service.wanted.length === 1 ? 'backup' : undefined)
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    let { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    for (const instruction of ['Shorten it.', 'Once more.']) {
      await until(() => states(service)[0] === 'writer asleep')
      workerId = (await call('steer_agent', { workerId, instruction })).workerId
      expect(await next()).toMatchObject({ status: 'done', id: workerId })
    }
    return 'finished'
  })
  expect(service.turns().map(({ prompt }) => prompt)).toEqual([
    'Write it.',
    `${REBUILT_COMPUTER_NOTICE} Shorten it.`,
    'Once more.',
  ])
  expect(service.wanted).toEqual(['first files', 'backup'])
})

const OTHER_FILES = ['did not come back with the files it had', 'it came back with an empty disk']

it.each<{
  why: string
  refuse?: (asked: number) => Error | undefined
  other?: true
  reason: string[]
  left: string[]
}>([
  {
    why: 'does not start again',
    refuse: () => new Error('its disk is broken'),
    reason: ['did not start again', 'its disk is broken'],
    left: [],
  },
  // What it has now can be the only copy, so it is not deleted.
  { why: 'has other files', other: true, reason: OTHER_FILES, left: ['writer asleep'] },
  {
    why: 'has other files after a wait for money',
    other: true,
    refuse: (asked: number) => (asked === 1 ? noMoney() : undefined),
    reason: OTHER_FILES,
    left: ['writer asleep'],
  },
  {
    why: 'gets no money for a day',
    refuse: noMoney,
    reason: ['had no money for this worker', 'It had not begun'],
    left: [],
  },
])('says so when its computer $why, and keeps the earlier result', async (row) => {
  const { service, manage } = await manager(1)
  service.beforeWake = () => {
    const refused = row.refuse?.(wakes(service))
    if (refused === undefined) return
    // The second refusal for money is the last one of the day.
    if (wakes(service) > 1) service.aheadMs = 2 * DAY
    throw refused
  }
  if (row.other) service.comesBack = () => 'empty disk'
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    await until(() => states(service)[0] === 'writer asleep')
    await call('steer_agent', { workerId, instruction: 'Shorten it.' })
    const ended = await next()
    expect(ended.status).toBe('down')
    for (const part of row.reason) expect(ended.reason).toContain(part)
    expect(states(service)).toEqual(row.left)
    const read = await call('observe_agent', { workerId })
    expect(JSON.stringify(read)).toContain('durable result')
    return 'finished'
  })
  expect(service.turns()).toHaveLength(1)
  expect(states(service)).toEqual(row.left)
})

it('leaves no computer of a returned worker that is cancelled before it starts', async () => {
  const { service, manage } = await manager()
  const busy = Promise.withResolvers<void>()
  service.beforeTurn = (name) => (name === 'other' ? busy.promise : undefined)
  await manage(
    async (call, next) => {
      const profile = workerProfile('writer')
      const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
      await next()
      await until(() => states(service)[0] === 'writer asleep')
      // The one slot is taken, so the returned worker only queues.
      await call('spawn_worker', { profile: workerProfile('other'), task: 'Something else.' })
      await until(() => service.turns().some(({ name }) => name === 'other'))
      const back = await call('steer_agent', { workerId, instruction: 'Shorten it.' })
      expect(await call('cancel_worker', { workerId: back.workerId })).toMatchObject({
        cancelled: true,
      })
      expect(await next()).toMatchObject({ status: 'down', id: back.workerId })
      expect(states(service)).toEqual(['other running'])
      busy.resolve()
      await next()
      return 'finished'
    },
    { workerSlots: 1 },
  )
  expect(service.asked).not.toContain('wake writer')
  expect(service.turns()).toHaveLength(2)
})

/** A run that may park, whose only worker has finished. */
async function parkableRun(
  computers: ReturnType<typeof sleepingComputers>,
  afterMs: number,
  act: (scope: Scope<unknown>, writer: Agent<unknown, unknown>, id: string) => Promise<unknown>,
): Promise<unknown> {
  const { context, makeWorkerAgent, run } = computers
  const park = { afterMs }
  return withRunParking(park, undefined, 'root', context.journal, Date.now, undefined, () =>
    run(async (scope) => {
      const writer = makeWorkerAgent(workerProfile('writer'))
      const options = { budget: perWorker, label: 'writer', returnable: true }
      const spawned = scope.spawn(writer, 'Write it.', options)
      if (!spawned.ok) throw new Error(spawned.reason)
      await scope.next()
      return await act(scope, writer, spawned.handle.id)
    }),
  ).catch((error: unknown) => error)
}

it.each([
  { provider: 'deletes', refusals: 0, left: [], next: [] },
  // Its stop failed, so it was asked for before the run parks.
  { provider: 'deletes at the second request', refusals: 1, left: [], next: [] },
  {
    provider: 'does not delete',
    refusals: Number.POSITIVE_INFINITY,
    left: ['writer asleep'],
    // The process that wakes the run asks again.
    next: ['destroy writer'],
  },
])('a run parks without the computer that its provider $provider', async (row) => {
  const directory = await freshDirectory()
  const computers = sleepingComputers(directory)
  const { service, context } = computers
  const failed = () => {
    throw new Error('502: Bad gateway')
  }
  const deletes = () => service.asked.filter((what) => what === 'destroy writer').length
  service.beforeDestroy = () => deletes() <= row.refusals && failed()
  if (row.refusals === 1) service.beforeSleep = failed
  const ended = await parkableRun(computers, 20, async (scope) => {
    await until(() => (row.refusals === 1 ? deletes() > 0 : states(service)[0] === 'writer asleep'))
    await sleepScopeWait(scope, DAY, scope.signal, 'paused-root')
    return 'did not park'
  })
  // Nobody is left to call the worker back.
  expect(ended).toBeInstanceOf(RunParkedError)
  expect(states(service)).toEqual(row.left)
  const events = (await context.journal.loadTree('root')) ?? []
  const before = events.slice(
    0,
    events.findIndex(({ kind }) => kind === 'run-parked'),
  )
  const gone = before.some((event) => event.kind === 'environment-teardown' && event.destroyed)
  expect(gone).toBe(row.left.length === 0)

  const next = sleepingComputers(directory)
  await next.run(async () => 'finished', { resume: true })
  expect(states(next.service)).toEqual([])
  expect(next.service.asked).toEqual(row.next)
  expect(service.turns()).toHaveLength(1)
})

it('keeps the computer of a finished worker in a pause that is too short to park', async () => {
  const computers = sleepingComputers(await freshDirectory())
  const { service } = computers
  const ended = await parkableRun(computers, 400, async (scope, writer, returnTo) => {
    await until(() => states(service)[0] === 'writer asleep')
    await sleepScopeWait(scope, 600, scope.signal, 'paused-root')
    expect(states(service)).toEqual(['writer asleep'])
    const options = { budget: perWorker, label: 'writer', returnTo }
    const back = scope.spawn(writer, 'Shorten it.', options)
    expect(back).toMatchObject({ ok: true, prior: { state: 'continued' } })
    expect((await scope.next())?.kind).toBe('done')
    return 'did not park'
  })
  expect(ended).toMatchObject({ kind: 'winner', out: 'did not park' })
  expect(service.turns().map(({ prompt }) => prompt)).toEqual(['Write it.', 'Shorten it.'])
  expect(new Set(service.turns().map(({ environmentId }) => environmentId)).size).toBe(1)
})

function runProcess(directory: string, phase: string) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [fixture.path, directory, phase], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        killSignal: 'SIGTERM',
      })
      let out = ''
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          out += chunk
        })
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal, out }))
    },
  )
}

it.each<{
  left: string
  state: string[]
  turns: string[]
  named?: true
  first?: string
  after?: string
  meanwhile?: 'its computer was deleted'
  kept?: string[]
  ended?: string
}>([
  { left: 'running', state: ['writer running'], turns: ['Write it.'] },
  { left: 'asleep', state: ['writer asleep'], turns: ['Write it.'] },
  // The later worker is in the journal, so the next process goes on with it in the same computer.
  {
    left: 'called-back',
    state: ['writer asleep'],
    turns: ['Write it.', 'Shorten it.'],
    named: true,
  },
  // It was called back before the stop was confirmed. Its turn runs, so nobody may stop it now.
  {
    left: 'sent',
    state: ['writer running'],
    turns: ['Write it.', 'Shorten it.', 'Shorten it.'],
    first: 'wake writer',
  },
  // It got more budget in the computer where it had ended over its first one. That one never slept,
  // so nobody starts it, and nobody stops it under the turn.
  {
    left: 'more-budget',
    state: ['writer running'],
    turns: ['Write it.', BUDGET_CONTINUATION_TASK, BUDGET_CONTINUATION_TASK],
    first: 'destroy writer',
  },
  // The later worker ended with neither a start nor a delete, so nobody else deletes the computer.
  { left: 'stuck', state: ['writer asleep'], turns: ['Write it.'], named: true },
  // It waited for money to start, and the next process finds other files, or a day without money.
  {
    left: 'refused',
    after: 'resume-other-files',
    state: ['writer asleep'],
    turns: ['Write it.'],
    named: true,
    kept: ['writer asleep'],
    ended: 'did not come back with the files it had',
  },
  {
    left: 'refused',
    after: 'resume-no-money',
    state: ['writer asleep'],
    turns: ['Write it.'],
    named: true,
    ended: 'It had not begun',
  },
  // Its provider deleted the computer between the processes: before its start, or as it waited for
  // money.
  {
    left: 'called-back',
    meanwhile: 'its computer was deleted',
    state: ['writer asleep'],
    turns: ['Write it.'],
    named: true,
    ended: 'is gone at its provider',
  },
  {
    left: 'refused',
    meanwhile: 'its computer was deleted',
    state: ['writer asleep'],
    turns: ['Write it.'],
    named: true,
    ended: 'is gone at its provider',
  },
  // Its turn was on the way, so the next process sends the same one, which tells of the rebuild.
  {
    left: 'rebuilt',
    state: ['writer running'],
    turns: [
      'Write it.',
      `${REBUILT_COMPUTER_NOTICE} Shorten it.`,
      `${REBUILT_COMPUTER_NOTICE} Shorten it.`,
    ],
    named: true,
  },
])(
  'a manager process that dies leaves no computer of its finished worker ($left) $after $meanwhile',
  { timeout: 90_000 },
  async ({ left, state, turns, named, first, after = 'resume', meanwhile, kept = [], ended }) => {
    const directory = await freshDirectory()
    const died = await runProcess(directory, left)
    expect(died.signal, died.out).toBe('SIGKILL')
    const { service, provider, context } = sleepingComputers(directory)
    // What the test is about: the journal says finished, and its computer still stands.
    const before = (await context.journal.loadTree('root')) ?? []
    expect(before.map(({ kind }) => kind)).toContain('settled')
    expect(states(service)).toEqual(state)
    if (meanwhile !== undefined)
      for (const id of Object.keys(service.computers())) await (await provider.get!(id))!.destroy!()

    const next = await runProcess(directory, after)
    expect(next.code, next.out).toBe(0)
    expect(states(service), next.out).toEqual(kept)
    const said = JSON.parse(next.out.trim().split('\n').at(-1)!) as Record<
      'asked' | 'ended',
      string[]
    >
    if (first !== undefined) expect(said.asked[0]).toBe(first)
    if (ended !== undefined)
      expect(said.ended).toContainEqual(
        expect.stringMatching(new RegExp(` down for good: [^]*${ended}`)),
      )
    const sent = service.turns()
    expect(sent.map(({ prompt }) => prompt)).toEqual(turns)
    // The next process knows which files the computer has to come back with.
    const called = before.find((event) => event.kind === 'spawned' && event.continues)
    const files = called?.kind === 'spawned' ? called.continues?.files : undefined
    expect(files).toEqual(named && { filesystemId: 'first files' })
    expect(new Set(sent.map(({ environmentId }) => environmentId)).size).toBe(1)
  },
)
