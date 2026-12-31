/**
 * #3321: what holds a place of `environmentPlaces`, and what those who wait for one are told. Each
 * run asks a provider whose state is on disk for one environment per worker, at a bound of one.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironmentCapabilities,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished, vi } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { withRuntimeLimits } from '../../src/runtime/runtime-limits'
import {
  createEnvironmentPlaces,
  type EnvironmentPlaces,
  RunEnvironmentPlaces,
} from '../../src/runtime/supervise/environment-places'
import { createInMemoryRunContext } from '../../src/runtime/supervise/run-context'
import { scopeNodeReaders } from '../../src/runtime/supervise/scope-observation'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, Scope, SupervisorOpts } from '../../src/runtime/supervise/types'
import { workspaceCheckpointMs } from '../../src/runtime/supervise/workspace-checkpoint'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { fastClock } from '../helpers/fast-clock'
import { testAgentProfile } from '../kernel/test-agent-profile'

type Environment = NonNullable<Awaited<ReturnType<NonNullable<AgentEnvironmentProvider['get']>>>>
interface Faults {
  /** Before the provider creates. */
  readonly refuse?: (name: string) => void
  /** After it created. */
  readonly answer?: (name: string) => void
  /** Before a session answers its result. */
  readonly result?: (name: string) => unknown
  /** What one delete answers; a throw leaves the environment standing. */
  readonly destroy?: () => unknown
  readonly ignoresFilter?: boolean
  /** The provider's name. Every provider that is given one opens its environment under one id. */
  readonly provider?: string
  /** The dollars on the receipt that ends each stream; without it their cost is unknown. */
  readonly cost?: number
}
const failure = (status: number, message: string) =>
  Object.assign(new Error(`${status}: ${message}`), { name: 'ServerError', status })

const usage = { inputTokens: 3, outputTokens: 2 }

async function service(faults: Faults) {
  const directory = await mkdtemp(join(tmpdir(), 'environment-places-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const base = durableRetainedProvider(join(directory, 'provider.json'), faults.provider)
  const creates: string[] = []
  const names = new Map<string, string>()
  const wrap = (environment: Environment): Environment => ({
    ...environment,
    session: (...args) => {
      const session = environment.session!(...args)
      return {
        ...session,
        async *events(options) {
          yield* session.events(options)
          if (faults.cost === undefined) return
          await faults.result?.(names.get(environment.id)!)
          // A bare `cost` is no receipt. Without its provenance it closes every limit as unknown.
          yield {
            type: 'result',
            data: {
              finalText: 'durable result',
              success: true,
              usageMode: 'cumulative',
              costProvenance: 'provider-receipt',
            },
            usage: { ...usage, cost: faults.cost },
          }
        },
        result: async () => {
          await faults.result?.(names.get(environment.id)!)
          return { ...(await session.result()), usage }
        },
      }
    },
    destroy: async () => {
      const answer = await faults.destroy?.()
      await environment.destroy!()
      return answer as undefined
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => {
      const name = typeof input.profile === 'string' ? input.profile : (input.profile.name ?? '')
      creates.push(name)
      faults.refuse?.(name)
      const sameId = faults.provider === undefined ? {} : { idempotencyKey: 'same' }
      const environment = await base.create({ ...input, ...sameId })
      names.set(environment.id, name)
      faults.answer?.(name)
      return wrap(environment)
    },
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && wrap(environment)
    },
    list: (query) => base.list!(faults.ignoresFilter ? undefined : query),
  }
  const standing = async () => (await base.list!()).map(({ id }) => id)
  return { base, provider, creates, standing }
}

const worker = (name: string, provider: AgentEnvironmentProvider): Agent<unknown, unknown> =>
  Object.assign(
    { name, act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile(name),
        harness: null,
        executorFactory: providerAsExecutor(provider, { capacityRetryWindowMs: 200 }),
      },
    },
  )

/** A root that stays in its turn until its run's deadline stops it, and what its check then says. */
interface Busy extends Required<Pick<Agent<unknown, unknown>, 'resultFromSettled'>> {
  readonly onStop?: () => void
}
const deadline = (): Partial<SupervisorOpts> => ({
  budget: { maxIterations: 9, maxTokens: 1_000, deadlineMs: 3_000 },
  signal: AbortSignal.timeout(50_000),
})

/** Run one worker per name, at most ten seconds. */
async function team(
  names: readonly string[],
  provider: AgentEnvironmentProvider | ((name: string) => AgentEnvironmentProvider),
  environmentPlaces: EnvironmentPlaces,
  options: Partial<SupervisorOpts> = {},
  busy?: Busy,
  onStart?: (scope: Scope<unknown>) => void,
) {
  const ended: Record<string, string> = {}
  let openAtStart = 0
  const result = await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      ...(busy === undefined ? {} : { resultFromSettled: busy.resultFromSettled }),
      async act(_task, scope) {
        openAtStart = environmentPlaces.open
        onStart?.(scope)
        for (const name of names) {
          const agent = worker(name, typeof provider === 'function' ? provider(name) : provider)
          expect(
            scope.spawn(agent, 'task', {
              key: name,
              label: name,
              budget: { maxIterations: 1, maxTokens: 10 },
            }).ok,
          ).toBe(true)
        }
        for (let next = await scope.next(); next !== null; next = await scope.next())
          ended[next.handle.label] = next.kind === 'down' ? `down: ${next.reason}` : next.kind
        if (busy !== undefined)
          await new Promise((_, reject) =>
            scope.signal.addEventListener('abort', () => {
              busy.onStop?.()
              reject(scope.signal.reason)
            }),
          )
        return 'finished'
      },
    },
    'task',
    {
      ...createInMemoryRunContext(),
      runId: 'environment-places',
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
      budget: { maxIterations: 9, maxTokens: 1_000 },
      teardownConfirmMs: 500,
      signal: AbortSignal.timeout(10_000),
      environmentPlaces,
      ...options,
    },
  )
  return {
    kind: result.kind,
    out: result.kind === 'winner' ? result.out : undefined,
    ended,
    openAtStart,
  }
}

it.each(['keep', 'release'] as const)(
  'under retainedAtSettlement %s a create refused for good frees its place for the next worker',
  async (retainedAtSettlement) => {
    const { provider, creates, standing } = await service({
      refuse: (name) => {
        if (name === 'bad') throw failure(400, 'no such image')
      },
    })
    const places = createEnvironmentPlaces(1)
    const { kind, ended } = await team(['bad', 'good'], provider, places, { retainedAtSettlement })
    expect([kind, ended.good], JSON.stringify(ended)).toEqual(['winner', 'done'])
    expect(ended.bad).toContain('down')
    // The second ask, under the same key, is what proves that nothing stands.
    expect(creates).toEqual(['bad', 'bad', 'good'])
    expect([places.open, await standing()]).toEqual([0, []])
  },
)

type Create = AgentEnvironmentProvider['create']
// It asks for a longer pause than the worker waits, so the worker never asks again itself.
const noRoom = () =>
  Object.assign(failure(503, 'no room'), { code: 'CAPACITY_EXHAUSTED', retryAfterMs: 60_000 })

/**
 * A worker that is cancelled once its first create was cut off as the Sandbox client's is: refused
 * once, that asks again inside the same create, gets no answer, and throws its limit or the abort
 * with the refusal as the cause. `made` is what the service did without an answer, or what it
 * answers after the cancel (`a late answer`), and `later` answers every later ask.
 */
function cutWorker(
  provider: AgentEnvironmentProvider,
  made: (input: Parameters<Create>[0]) => unknown,
  later: Create,
  endedBy = 'a cancel',
) {
  let cancel = () => {}
  let asks = 0
  const create: Create = async (input) => {
    if (asks++ > 0) return later(input)
    const environment = await made(input)
    setTimeout(() => cancel(), 20)
    if (endedBy !== 'its own limit')
      await new Promise((resolve) => input.signal!.addEventListener('abort', resolve))
    if (endedBy === 'a late answer') return environment as Awaited<ReturnType<Create>>
    throw Object.assign(new Error('no answer', { cause: noRoom() }), {
      name: endedBy === 'a cancel' ? 'AbortError' : 'TimeoutError',
    })
  }
  return {
    asks: () => asks,
    start: (scope: Scope<unknown>) => {
      const spawned = scope.spawn(worker('cut', { ...provider, create }), 'task', {
        key: 'cut',
        label: 'cut',
        budget: { maxIterations: 1, maxTokens: 10 },
      })
      if (!spawned.ok) throw new Error(spawned.reason)
      cancel = () => spawned.handle.abort('withdrawn')
    },
  }
}

it.each([
  // The second ask, under the same key, finds the machine.
  { endedBy: 'its own limit', next: 'done', asks: 2 },
  { endedBy: 'a cancel', next: 'done', asks: 2 },
  // No worker waits for the place, so the end of the run looks for the machine.
  { endedBy: 'a cancel', next: undefined, asks: 1 },
  { endedBy: 'a late answer', next: undefined, asks: 1 },
])(
  'a machine made after a refusal for room is deleted when $endedBy ends its create (next worker: $next)',
  async ({ endedBy, next, asks }) => {
    const { provider, standing } = await service({})
    const cut = cutWorker(provider, provider.create, provider.create, endedBy)
    const places = createEnvironmentPlaces(1)
    const names = next === undefined ? [] : ['next']
    const { ended } = await team(names, provider, places, {}, undefined, cut.start)
    const story = JSON.stringify(ended)
    expect(ended.cut, story).toContain('down')
    expect(ended.next, story).toBe(next)
    expect(await standing(), 'machines left').toEqual([])
    expect([places.open, cut.asks()]).toEqual([0, asks])
  },
)

it.each([
  { listed: 'nothing', made: false },
  { listed: 'its machine late', made: true },
])(
  'a create that was cut off and then refused for room frees its place when the provider lists $listed',
  async ({ made }) => {
    const minute = 60_000
    const now = fastClock()
    const { provider, standing } = await service({})
    const cut = cutWorker(
      provider,
      (input) => {
        if (made) setTimeout(() => void provider.create(input), minute)
      },
      () => {
        throw noRoom()
      },
    )
    const places = createEnvironmentPlaces(1)
    const waits = new Set<string>()
    const reading = setInterval(() => {
      for (const why of places.waitsFor) waits.add(why)
    }, 20)
    const begun = now()
    const options = { teardownConfirmMs: minute, signal: AbortSignal.timeout(30_000) }
    const { ended } = await team(['next'], provider, places, options, undefined, cut.start)
    const took = now() - begun
    clearInterval(reading)
    const story = JSON.stringify([ended, took / minute, [...waits]])
    expect(ended.cut, story).toContain('down')
    expect(ended.next, story).toBe('done')
    expect(took >= 10 * minute, story).toBe(!made)
    expect([...waits]).toEqual([
      expect.stringMatching(/:s0: a create without an answer may still make a machine until /),
    ])
    expect(cut.asks(), 'creates under the key').toBe(2)
    expect([places.open, await standing()]).toEqual([0, []])
  },
)

it('a machine that the end of a run finds and cannot delete is deleted for the next run', async () => {
  const failures = [failure(503, 'try again')]
  const { provider, standing } = await service({
    destroy: () => {
      const thrown = failures.shift()
      if (thrown !== undefined) throw thrown
    },
  })
  const places = createEnvironmentPlaces(1)
  const cut = cutWorker(provider, provider.create, provider.create)
  await team([], provider, places, {}, undefined, cut.start)
  expect([places.open, (await standing()).length, failures.length]).toEqual([1, 1, 0])
  const { ended } = await team(['next'], (await service({})).provider, places)
  expect(await standing(), 'machines left').toEqual([])
  expect([ended.next, places.open]).toEqual(['done', 0])
})

/** A provider whose first create ignores its signal, and answers once `answer` is called. */
function lateProvider(provider: AgentEnvironmentProvider) {
  let answer = () => {}
  const answered = new Promise<void>((resolve) => {
    answer = resolve
  })
  let asks = 0
  const create: Create = async (input) => {
    if (asks++ === 0) await answered
    return provider.create(input)
  }
  return { provider: { ...provider, create }, answer: () => answer(), asks: () => asks }
}
const keyed = (key: string) => ({
  profile: testAgentProfile(key),
  idempotencyKey: key,
  metadata: { retainedIdempotencyKey: key },
})

it('a late first answer does not give up the machine that a second create under its key uses', async () => {
  const { provider, standing } = await service({})
  const late = lateProvider(provider)
  const places = createEnvironmentPlaces(1)
  const run = new RunEnvironmentPlaces(places, new AbortController().signal, false)
  const placed = run.of('worker', 1).provider(late.provider)
  const limit = new AbortController()
  const first = placed.create({ ...keyed('used'), signal: limit.signal })
  await vi.waitUntil(() => late.asks() === 1, { timeout: 5_000 })
  limit.abort(new Error('no answer in time'))
  const second = await placed.create({ ...keyed('used'), signal: new AbortController().signal })
  late.answer()
  expect((await first).id).toBe(second.id)
  // Its worker left it standing, as one does whose machine is kept as evidence.
  await run.close(false)
  expect(await standing()).toEqual([second.id])
  expect(places.open).toBe(1)
})

it('a machine that answers a resumed create after the deadline is deleted at the end of the run', async () => {
  const { provider, standing } = await service({})
  const late = lateProvider(provider)
  const places = createEnvironmentPlaces(1)
  const run = new RunEnvironmentPlaces(places, new AbortController().signal, false)
  // The journal of the process before holds the intent of the create, and no environment.
  const intent = new Map([['cut', { key: 'cut', provider: provider.name }]])
  run.restore(
    [{ nodeId: 'worker', treeRoot: 'root', ended: false, environments: intent }],
    async () => 'released',
  )
  const deadline = new AbortController()
  const created = run
    .of('worker', 1)
    .provider(late.provider)
    .create({ ...keyed('cut'), signal: deadline.signal })
  await vi.waitUntil(() => late.asks() === 1, { timeout: 5_000 })
  deadline.abort(new Error('the deadline'))
  late.answer()
  await created
  expect(await standing()).toHaveLength(1)
  await run.close(false)
  expect([places.open, await standing()]).toEqual([0, []])
})

it('a provider whose list never answers does not hold the end of a run', async () => {
  const { provider } = await service({})
  // Runtime gives a lookup 30 s. Here that is a tenth of a second.
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const lookups = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => timeout(ms === 30_000 ? 100 : ms))
  onTestFinished(() => {
    lookups.mockRestore()
  })
  const silent = { ...provider, list: () => new Promise<never>(() => {}) }
  const cut = cutWorker(silent, provider.create, provider.create)
  const places = createEnvironmentPlaces(1)
  const held = new Promise((resolve) => setTimeout(resolve, 5_000, 'held'))
  const run = team([], provider, places, {}, undefined, cut.start).then(({ kind }) => kind)
  expect(await Promise.race([run, held])).toBe('winner')
  // Whether a machine was made is still not known.
  expect(places.open).toBe(1)
})

it('a parked machine that its provider cannot list keeps its place until it is deleted', async () => {
  const now = fastClock()
  const { provider, standing } = await service({})
  const parkedUntil = now() + 11 * 60_000
  const cut = cutWorker({ ...provider, list: undefined }, provider.create, (input) => {
    if (now() < parkedUntil)
      throw Object.assign(failure(503, 'parked'), { code: 'HOST_SLOT_UNAVAILABLE' })
    return provider.create(input)
  })
  const places = createEnvironmentPlaces(1)
  const options = { teardownConfirmMs: 60_000, signal: AbortSignal.timeout(30_000) }
  const { ended } = await team(['next'], provider, places, options, undefined, cut.start)
  expect(await standing(), 'machines left').toEqual([])
  expect([ended.next, places.open]).toEqual(['done', 0])
})

it('an environment whose agent may still run does not keep Runtime from deleting the next one', async () => {
  // Only the first close leaves its agent in doubt.
  const answers = [{ agentMayStillBeRunning: [{ runId: 'run-one' }] }]
  const { base, provider, standing } = await service({
    provider: 'unproven-of-two',
    destroy: () => answers.shift(),
  })
  const places = createEnvironmentPlaces(2)
  const run = new RunEnvironmentPlaces(places, new AbortController().signal, false)
  run.providers.set(provider.name, provider)
  const environments = new Map<string, { key: string; environmentId: string; provider: string }>()
  for (const key of ['one', 'two']) {
    const { id } = await base.create({ profile: testAgentProfile(key), idempotencyKey: key })
    environments.set(key, { key, environmentId: id, provider: provider.name })
  }
  const released: string[] = []
  run.restore([{ nodeId: 'left', treeRoot: 'root', ended: true, environments }], (_node, place) =>
    place.releaseLeft(
      async () => undefined,
      async ({ environmentId }) => {
        released.push(environmentId)
      },
    ),
  )
  const { ended } = await team(['next'], (await service({})).provider, places)
  expect(await standing(), 'environments that still run').toEqual([])
  expect(released, 'proven gone').toEqual([environments.get('two')!.environmentId])
  expect([ended.next, places.open]).toEqual(['done', 1])
})

it('a worker that waits is told when deleting an environment would free nothing', async () => {
  const { provider, standing } = await service({
    provider: 'unproven-alone',
    destroy: () => ({ agentMayStillBeRunning: [{ runId: 'run-alone' }] }),
  })
  const places = createEnvironmentPlaces(1)
  await team(['first'], provider, places)
  expect([places.open, await standing()]).toEqual([1, []])
  const { ended } = await team(['second'], (await service({})).provider, places)
  expect(ended.second).toContain('resume with a larger `environmentPlaces`')
  expect(ended.second).not.toContain('To free one by hand')
})

it.each(['keep', 'release'] as const)(
  'under retainedAtSettlement %s an execution in doubt keeps its environment only for a resume',
  async (retainedAtSettlement) => {
    const { provider, standing } = await service({
      result: (name) => {
        if (name === 'doubted') throw failure(502, 'bad gateway')
      },
    })
    const places = createEnvironmentPlaces(1)
    const context = createInMemoryRunContext()
    const { ended } = await team(['doubted', 'next'], provider, places, {
      ...context,
      retainedAtSettlement,
    })
    const story = JSON.stringify(ended)
    expect(ended.doubted, story).toContain('down')
    if (retainedAtSettlement === 'release') {
      expect(ended.next, story).toBe('done')
      expect([places.open, await standing()]).toEqual([0, []])
      return
    }
    expect(ended.next, story).toContain('a resume of this run recovers it')
    expect(await standing()).toHaveLength(1)
    // A resume in this process takes over the environment that its first run still counts.
    const resumed = await team([], provider, places, { ...context, resume: true })
    expect([resumed.openAtStart, places.open]).toEqual([1, 1])
    expect(await standing()).toHaveLength(1)
  },
)

it('the next run on a shared bound fails while an environment cannot be freed, and runs once it is gone', async () => {
  const { base, provider, standing } = await service({
    destroy: () => {
      throw failure(503, 'try again')
    },
  })
  const places = createEnvironmentPlaces(1)
  await team(['first'], provider, places)
  expect([places.open, places.waiting]).toEqual([1, 0])
  const next = (await service({})).provider
  const blocked = await team(['second'], next, places)
  // The first run may be someone else's, so its worker is counted and not named.
  expect(blocked.ended.second).toContain('released: 1 held by other runs that share this bound.')
  expect(blocked.ended.second).toContain('To free one by hand, delete that environment')
  expect(blocked.ended.second).not.toContain('larger')
  expect(places.waiting).toBe(0)
  // A sweeper deletes it, which the next wait learns from the provider.
  for (const id of await standing()) await (await base.get!(id))!.destroy!()
  const freed = await team(['third'], next, places)
  expect(freed.ended.third, JSON.stringify(freed)).toBe('done')
  expect(places.open).toBe(0)
})

it('a lead on a shared bound reads how many places of another run are stuck, and not which', async () => {
  const { provider, standing } = await service({
    destroy: () => {
      throw failure(503, 'try again')
    },
  })
  const places = createEnvironmentPlaces(2)
  await team(['first'], provider, places)
  const [stuck] = await standing()
  let lead: Scope<unknown> | undefined
  let read: { host: string; lead: readonly string[] } | undefined
  const next = await service({
    // It holds the second place until another worker's wait has asked for the first one.
    result: async (name) => {
      if (name !== 'long' || read !== undefined) return
      await vi.waitUntil(() => places.waitsFor.length > 0, { timeout: 5_000 })
      read = { host: places.waitsFor.join(), lead: lead!.workerCapacity.environments!.waitsFor }
    },
  })
  const { ended } = await team(['long', 'waits'], next.provider, places, {}, undefined, (scope) => {
    lead = scope
  })
  expect(read?.host).toContain(`environment ${stuck}: its run ended before its provider confirmed`)
  expect(read?.lead, 'what a lead reads about another run').toEqual([
    '1 held by other runs that share this bound',
  ])
  expect([ended.long, ended.waits], JSON.stringify(ended)).toEqual(['done', 'done'])
})

it('a place on a shared bound is asked for under the limits of the run that holds it', async () => {
  const places = createEnvironmentPlaces(1)
  const next = (await service({})).provider
  const limits: number[] = []
  let second: ReturnType<typeof team> | undefined
  const { provider } = await service({
    destroy: () => {
      if (places.waiting === 0) throw failure(503, 'try again')
      limits.push(workspaceCheckpointMs())
    },
  })
  // The first worker is settled and its root still at work when the second one asks.
  setTimeout(() => {
    second = withRuntimeLimits({ 'workspace-checkpoint-seconds': 5 }, () =>
      team(['second'], next, places),
    )
  }, 1_000)
  await withRuntimeLimits({ 'workspace-checkpoint-seconds': 2 }, () =>
    team(['first'], provider, places, deadline(), { resultFromSettled: async () => 'answer' }),
  )
  expect((await second!).ended.second).toBe('done')
  expect([...new Set(limits)], 'the limits a place was asked for under').toEqual([2_000])
})

it('a continuation that ends while its run closes does not lose its place on a shared bound', async () => {
  const { base, provider } = await service({})
  const { id } = await base.create({ profile: testAgentProfile('held'), idempotencyKey: 'held' })
  const places = createEnvironmentPlaces(1)
  const interrupted = new AbortController()
  const run = new RunEnvironmentPlaces(places, interrupted.signal, false)
  const earlier = { nodeId: 'earlier', treeRoot: 'root', ended: true, environments: new Map() }
  const open = { key: 'held', environmentId: id, provider: provider.name }
  run.restore(
    [
      {
        nodeId: 'later',
        treeRoot: 'root',
        ended: false,
        continues: earlier,
        environments: new Map([['held', open]]),
      },
    ],
    (_node, place) =>
      place.releaseLeft(
        async () => undefined,
        async () => {},
      ),
  )
  const later = run.of('later', 1)
  later.provider(provider)
  let proceed = () => {}
  const closing = new Promise<void>((resolve) => {
    proceed = resolve
  })
  later.settle(async () => {
    await closing
    return later.handBack!() ? 'released' : 'retry'
  })
  const next = team(['next'], (await service({})).provider, places)
  await vi.waitUntil(() => places.waiting > 0, { timeout: 5_000 })
  interrupted.abort()
  const closed = run.close(false)
  await new Promise((resolve) => setImmediate(resolve))
  await (await base.get!(id))!.destroy!()
  proceed()
  await closed
  const { ended } = await next
  expect(ended.next, 'the next run once the environment is gone').toBe('done')
  expect(places.open).toBe(0)
})

it("a run stopped by its deadline frees its place before its root's last check answers", async () => {
  const { base, provider, standing } = await service({
    destroy: () => {
      throw failure(503, 'try again')
    },
  })
  const next = (await service({})).provider
  const places = createEnvironmentPlaces(1)
  let second: Awaited<ReturnType<typeof team>> | undefined
  const first = await team(['first'], provider, places, deadline(), {
    async resultFromSettled(settled) {
      for (const id of await standing()) await (await base.get!(id))!.destroy!()
      second = await team(['second'], next, places)
      return settled.map(({ status }) => status).join()
    },
  })
  expect(second?.ended.second, JSON.stringify([first, second])).toBe('done')
  expect([first.kind, first.out, places.open]).toEqual(['winner', 'done', 0])
})

it('a worker of another run waits while a run that its deadline stopped still deletes', async () => {
  const places = createEnvironmentPlaces(1)
  const next = (await service({})).provider
  let second: ReturnType<typeof team> | undefined
  let answered = false
  const { provider, standing } = await service({
    destroy: async () => {
      if (second === undefined) throw failure(503, 'try again')
      await vi.waitUntil(() => answered || places.waiting > 0, { timeout: 5_000 })
    },
  })
  const first = await team(['first'], provider, places, deadline(), {
    onStop: () => {
      second = team(['second'], next, places).finally(() => {
        answered = true
      })
    },
    resultFromSettled: async () => 'answer',
  })
  const { ended } = await second!
  expect(ended.second, JSON.stringify([first, ended])).toBe('done')
  expect([first.kind, first.out, places.open]).toEqual(['winner', 'answer', 0])
  expect(await standing()).toEqual([])
})

it.each([
  { cost: 2, maxUsd: 1, why: '$2 is spent' },
  { cost: undefined, maxUsd: 1, why: 'work under it has no known dollar cost' },
  { cost: 2, maxUsd: undefined, why: undefined },
])(
  'a hire that waits only for a place starts unless a dollar limit closed (limit $maxUsd, cost $cost)',
  async ({ cost, maxUsd, why }) => {
    const places = createEnvironmentPlaces(1)
    const { provider, creates, standing } = await service({
      ...(cost === undefined ? {} : { cost }),
      // The first worker holds the only place until the second one waits for it.
      result: async (name) => {
        if (name === 'first')
          await vi.waitUntil(() => places.waiting === 1, { timeout: 5_000, interval: 5 })
      },
    })
    const limit = maxUsd === undefined ? {} : { maxUsd }
    const budget = { maxIterations: 9, maxTokens: 1_000, ...limit }
    const { ended } = await team(['first', 'second'], provider, places, { budget })

    expect(ended.first, 'the work that was running keeps its result').toBe('done')
    if (why === undefined) expect(ended.second).toBe('done')
    else {
      expect(ended.second).toContain(
        `budget-exhausted: the run's dollar limit of $${maxUsd} is closed: ${why}`,
      )
      expect(creates, 'environments that were asked for').toEqual(['first'])
    }
    expect([places.open, places.waiting, await standing()]).toEqual([0, 0, []])
    // The place is free for the next run, which has no dollar limit.
    expect((await team(['next'], provider, places)).ended.next).toBe('done')
  },
)

// Its stream names no cost, and its machine is given back before that stream has ended.
it.each(['breaks off', 'reports no use', 'is cancelled'] as const)(
  'a hire that waits for a place finds the dollar limit closed by a streamed worker that %s',
  async (how) => {
    const places = createEnvironmentPlaces(1)
    const { base } = await service({})
    const next = await service({})
    let stop = () => {}
    const streamed: AgentEnvironmentProvider = {
      ...base,
      // Without retained control, Runtime only streams the turn.
      capabilities: async () => ({}) as AgentEnvironmentCapabilities,
      create: async (input) => ({
        ...(await base.create({ ...input, idempotencyKey: 'streamed' })),
        async *stream(turn) {
          yield { type: 'text', data: { text: 'answer' } } as AgentEnvironmentEvent
          await vi.waitUntil(() => places.waiting === 1, { timeout: 5_000, interval: 5 })
          if (how === 'breaks off') throw new Error('the stream broke')
          if (how === 'is cancelled') {
            stop()
            await vi.waitUntil(() => turn.signal?.aborted, { timeout: 5_000, interval: 5 })
            throw new Error('the stream was cut')
          }
          const data = { outcome: { type: 'completed' } }
          yield { type: 'done', data } as AgentEnvironmentEvent
        },
      }),
    }
    const { ended } = await team(
      ['first', 'second'],
      (name) => (name === 'first' ? streamed : next.provider),
      places,
      { budget: { maxIterations: 9, maxTokens: 1_000, maxUsd: 1 } },
      undefined,
      (scope) => {
        stop = () => {
          const first = scope.view.nodes.find(({ label }) => label === 'first')!
          scopeNodeReaders.get(scope)!.abort(first.id, 'cancelled by an operator')
        }
      },
    )

    if (how === 'reports no use') expect(ended.first).toBe('done')
    else expect(ended.first).toContain('down: ')
    expect(next.creates, 'environments the hire asked for').toEqual([])
    expect(ended.second).toContain(
      "the run's dollar limit of $1 is closed: work under it has no known dollar cost",
    )
    expect([places.open, places.waiting]).toEqual([0, 0])
  },
)

it('after a restart only the environment of the lost create is deleted, whatever the provider lists', async () => {
  const { base, provider, standing } = await service({
    ignoresFilter: true,
    answer: (name) => {
      if (name === 'lost') throw failure(502, 'bad gateway')
    },
  })
  const foreign = await base.create({
    profile: testAgentProfile('foreign'),
    idempotencyKey: 'foreign',
    metadata: { retainedIdempotencyKey: 'foreign' },
  })
  const context = createInMemoryRunContext()
  // The end of a run deletes what a lost create made. This one can't look, as a dead process can't.
  const blind: AgentEnvironmentProvider = {
    ...provider,
    list: async () => {
      throw failure(503, 'no list')
    },
  }
  await team(['lost'], blind, createEnvironmentPlaces(1), context)
  expect(await standing()).toHaveLength(2)
  // A new process: same journal, a bound that has counted nothing.
  const places = createEnvironmentPlaces(1)
  const resumed = await team(['next'], provider, places, {
    ...context,
    resume: true,
    retainedAtSettlement: 'release',
  })
  expect(resumed.openAtStart).toBe(1)
  expect(resumed.ended.next, JSON.stringify(resumed)).toBe('done')
  expect(await standing()).toEqual([foreign.id])
  expect(places.open).toBe(0)
})

it.each([
  // Both executions stay in doubt, so the second admission must not count for the first.
  { retainedAtSettlement: 'keep', west: ['environment-same'], open: 2 },
  // The deletion that the journal records for one says nothing about the other, which failed.
  { retainedAtSettlement: 'release', west: [], open: 1 },
] as const)(
  'after a restart two providers that gave the same id are told apart ($retainedAtSettlement)',
  async ({ retainedAtSettlement, west, open }) => {
    const result = () => {
      throw failure(502, 'bad gateway')
    }
    const services = {
      east: await service({
        provider: `east-${retainedAtSettlement}`,
        result,
        destroy: () => {
          throw failure(503, 'try again')
        },
      }),
      west: await service({ provider: `west-${retainedAtSettlement}`, result }),
    }
    const providerOf = (name: string) => services[name as keyof typeof services].provider
    const context = createInMemoryRunContext()
    await team(['east', 'west'], providerOf, createEnvironmentPlaces(2), {
      ...context,
      retainedAtSettlement,
    })
    expect([await services.east.standing(), await services.west.standing()]).toEqual([
      ['environment-same'],
      west,
    ])
    // A new process: same journal, a bound that has counted nothing.
    const resumed = await team([], providerOf, createEnvironmentPlaces(2), {
      ...context,
      resume: true,
    })
    expect(resumed.openAtStart, 'environments that still stand').toBe(open)
  },
)
