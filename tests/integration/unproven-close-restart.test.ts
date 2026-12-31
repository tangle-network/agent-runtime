/**
 * A provider can close an environment without proof that its agent stopped. The environment is then
 * no longer found, and only what Runtime recorded says that the agent may still work. A process
 * that starts later has the journal and nothing else: it must not read "not found" as gone.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentCapabilities,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  Agent,
  Scope,
  Settled,
  SpawnEvent,
  SpawnJournal,
} from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const MAY_RUN = { agentMayStillBeRunning: [{ runId: 'run-7' }] }
const STOPPED = { agentMayStillBeRunning: [] }
const REASON = /run-7.*it may still be running/
const RUN_ID = 'unproven-restart'
const RUN = {
  runId: RUN_ID,
  rootIdentity: {
    profileDigest: canonicalCandidateDigest({ name: 'root' }),
    taskDigest: canonicalCandidateDigest('task'),
  },
  budget: { maxIterations: 9, maxTokens: 1_000 },
  teardownConfirmMs: 0,
}

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true })
})

/** Runtime as a later process loads it: every module is new, so nothing is known but the files. */
async function startProcess(directory: string) {
  vi.resetModules()
  const { providerAsExecutor } = await import(
    '../../src/runtime/environment-provider/provider-executor-admission'
  )
  const { createEnvironmentPlaces } = await import('../../src/runtime/supervise/environment-places')
  const owner = await import('../../src/runtime/supervise/retained-scope-owner')
  const { createFileRunContext } = await import('../../src/runtime/supervise/run-context')
  const { createSupervisor } = await import('../../src/runtime/supervise/supervisor')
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
  const spawn = (scope: Scope<unknown>, provider: AgentEnvironmentProvider, name: string) => {
    const budget = { maxIterations: 1, maxTokens: 10 }
    const spawned = scope.spawn(worker(name, provider), 'work', { key: name, label: name, budget })
    if (!spawned.ok) throw new Error(spawned.reason)
  }
  const context = createFileRunContext(join(directory, 'run'))
  const events = async () => (await context.journal.loadTree(RUN_ID)) ?? []
  return {
    ...owner,
    context,
    createEnvironmentPlaces,
    events,
    providerAsExecutor,
    spawn,
    supervisor: createSupervisor<unknown, unknown>(),
  }
}

/** A provider that forgets an environment at its close, whatever it answers about the agent. */
async function service() {
  const directory = await mkdtemp(join(tmpdir(), 'unproven-restart-'))
  directories.push(directory)
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const state = {
    answer: MAY_RUN as typeof MAY_RUN | typeof STOPPED,
    /** It builds a closed environment again from its id. */
    rebuilds: false,
    resultLost: false,
    /** It has no retained control: Runtime only streams a turn and journals no admission. */
    streams: false,
    /** The streamed turn breaks off. */
    breaks: false,
    /** A close is refused, and the environment stays. */
    refusesClose: false,
    creates: 0,
    closes: [] as string[],
  }
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async *stream() {
      const usage = { inputTokens: 3, outputTokens: 2 }
      yield { type: 'text', data: { text: 'done' } } as AgentEnvironmentEvent
      if (state.breaks) throw new Error('the stream broke')
      const data = { outcome: { type: 'completed' } }
      yield { type: 'done', data, usage } as AgentEnvironmentEvent
    },
    session: (...args) => {
      const session = environment.session!(...args)
      return {
        ...session,
        result: async () => {
          if (state.resultLost) throw new Error('provider result read lost')
          return { ...(await session.result()), usage: { inputTokens: 3, outputTokens: 2 } }
        },
      }
    },
    destroy: async () => {
      state.closes.push(environment.id)
      if (state.refusesClose) throw new Error('HTTP 503: try again later')
      await environment.destroy!()
      return state.answer as unknown as undefined
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    capabilities: async () =>
      state.streams ? ({} as AgentEnvironmentCapabilities) : await base.capabilities(),
    create: async (input) => {
      // Runtime gives a streamed turn's create no key.
      const idempotencyKey = input.idempotencyKey ?? `streamed-${++state.creates}`
      return wrap(await base.create({ ...input, idempotencyKey }))
    },
    get: async (id) => {
      const environment = await base.get!(id)
      if (environment) return wrap(environment)
      if (!state.rebuilds) return null
      const rebuilt = { id, provider: base.name, status: async () => 'running' }
      return wrap({ ...rebuilt, destroy: async () => {} } as unknown as AgentEnvironment)
    },
  }
  return { directory, provider, state }
}

const closesOf = (events: readonly SpawnEvent[], label: string) => {
  const spawned = events.find((event) => event.kind === 'spawned' && event.label === label)
  return events.flatMap((event) =>
    event.kind === 'environment-teardown' && event.id === spawned?.id ? [event] : [],
  )
}

/** The journal of a process that dies when it would write this kind of record. */
const dyingAt = (journal: SpawnJournal, kind: SpawnEvent['kind']): SpawnJournal => ({
  beginTree: journal.beginTree.bind(journal),
  loadTree: journal.loadTree.bind(journal),
  appendEvent: async (root, event) => {
    if (event.kind === kind) throw new Error('the process died')
    await journal.appendEvent(root, event)
  },
})

describe('a streamed worker whose close fails', () => {
  it.each([
    ['keeps its result when it had finished', false],
    ['is down when it had crashed', true],
  ])(
    '%s, and holds its place until Runtime asks again',
    async (_name, breaks) => {
      const { directory, provider, state } = await service()
      Object.assign(state, { streams: true, breaks, refusesClose: true, answer: STOPPED })
      const { context, createEnvironmentPlaces, spawn, supervisor } = await startProcess(directory)
      const places = createEnvironmentPlaces(1)
      let left: unknown
      const root: Agent<unknown, unknown> = {
        name: 'root',
        async act(_task, scope) {
          spawn(scope, provider, 'first')
          const first = await scope.next()
          const asked = state.closes.length
          left = { first, open: places.open, rows: scope.workerCapacity.unconfirmed }
          Object.assign(state, { breaks: false, refusesClose: false })
          // The run has one place, so this worker starts only when the first one's is free.
          spawn(scope, provider, 'second')
          const second = await scope.next()
          return { second: second?.kind, askedAgain: state.closes.slice(asked) }
        },
      }
      const result = await supervisor.run(root, 'task', {
        ...RUN,
        ...context,
        signal: AbortSignal.timeout(20_000),
        environmentPlaces: places,
      })
      const [environmentId] = state.closes
      const refused = expect.stringContaining('HTTP 503')
      expect(left).toMatchObject({
        first: breaks
          ? { kind: 'down', reason: expect.stringContaining('the stream broke') }
          : { kind: 'done', out: { content: 'done' }, unprovenStop: refused },
        open: 1,
        rows: [
          {
            label: 'first',
            environments: [{ provider: provider.name, environmentId }],
            detail: refused,
          },
        ],
      })
      expect(result).toMatchObject({
        kind: 'winner',
        out: { second: 'done', askedAgain: expect.arrayContaining([environmentId]) },
      })
      expect(result.teardownUnconfirmed ?? []).toEqual([])
      expect(places.open).toBe(0)
    },
    60_000,
  )
})

describe('an environment closed without proof that its agent stopped, after a restart', () => {
  it('holds the place of a worker that ended, until a close proves the agent stopped', async () => {
    const { directory, provider, state } = await service()
    const rootOf = (
      { spawn }: Awaited<ReturnType<typeof startProcess>>,
      name: string,
    ): Agent<unknown, unknown> => ({
      name: 'root',
      async act(_task, scope) {
        spawn(scope, provider, name)
        const settled = await scope.next()
        return settled?.kind
      },
    })
    const first = await startProcess(directory)
    const finished = await first.supervisor.run(rootOf(first, 'first'), 'task', {
      ...RUN,
      ...first.context,
      environmentPlaces: first.createEnvironmentPlaces(1),
    })
    expect(finished).toMatchObject({ kind: 'winner', out: 'done' })
    const [environmentId] = state.closes
    const left = {
      label: 'first',
      environments: [{ provider: provider.name, environmentId }],
      detail: expect.stringMatching(REASON),
    }
    expect(finished.teardownUnconfirmed).toMatchObject([left])

    // The provider finds nothing under the id. The run's one place stays taken.
    const second = await startProcess(directory)
    const waited = await second.supervisor.run(rootOf(second, 'second'), 'task', {
      ...RUN,
      ...second.context,
      signal: AbortSignal.timeout(5_000),
      environmentPlaces: second.createEnvironmentPlaces(1),
    })
    expect(closesOf(await second.events(), 'first')).toMatchObject([
      { environmentId, destroyed: false, stopUnproven: true, detail: left.detail },
    ])
    expect(waited.teardownUnconfirmed).toContainEqual(expect.objectContaining(left))

    // The provider builds the environment again and now has proof. This process has an earlier
    // clock.
    const third = await startProcess(directory)
    state.rebuilds = true
    state.answer = STOPPED
    const freed = await third.supervisor.run(rootOf(third, 'third'), 'task', {
      ...RUN,
      ...third.context,
      now: () => Date.now() - 3_600_000,
      environmentPlaces: third.createEnvironmentPlaces(1),
    })
    expect(freed).toMatchObject({ kind: 'winner', out: 'done' })
    expect(closesOf(await third.events(), 'first').map((event) => event.destroyed)).toEqual([
      false,
      true,
    ])
    expect(freed.teardownUnconfirmed ?? []).not.toContainEqual(
      expect.objectContaining({ label: 'first' }),
    )

    // The proof came after the unproven close, whatever the clocks say.
    state.rebuilds = false
    const fourth = await startProcess(directory)
    const last = await fourth.supervisor.run(rootOf(fourth, 'fourth'), 'task', {
      ...RUN,
      ...fourth.context,
      signal: AbortSignal.timeout(20_000),
      environmentPlaces: fourth.createEnvironmentPlaces(1),
    })
    expect(last).toMatchObject({ kind: 'winner', out: 'done' })
  }, 60_000)

  // A worker left one machine it knew, and the create of its next turn, whose answer never came.
  // Nothing lists a machine for that create, which may still make one, or its provider lists it.
  it.each([
    ['one of two machines, while the other create may still make one', false],
    ['a machine that only a list of its provider names', true],
  ])(
    'is recorded for %s',
    async (_name, listed) => {
      const { directory, provider, state } = await service()
      const key = 'lost-key'
      const run = async (name: string, journalOf = (journal: SpawnJournal) => journal) => {
        const process = await startProcess(directory)
        const root: Agent<unknown, unknown> = {
          name: 'root',
          async act(_task, scope) {
            process.spawn(scope, provider, name)
            return (await scope.next())?.kind
          },
        }
        const result = await process.supervisor.run(root, 'task', {
          ...RUN,
          ...process.context,
          journal: journalOf(process.context.journal),
          signal: AbortSignal.timeout(5_000),
          environmentPlaces: process.createEnvironmentPlaces(2),
        })
        return { result, closes: closesOf(await process.events(), 'first') }
      }
      state.refusesClose = true
      const requestDigest = canonicalCandidateDigest('request')
      const first = await run('first', (journal) => ({
        beginTree: journal.beginTree.bind(journal),
        loadTree: journal.loadTree.bind(journal),
        appendEvents: journal.appendEvents!.bind(journal),
        appendEvent: async (tree, event) => {
          if (event.kind === 'settled') {
            const events = (await journal.loadTree(tree)) ?? []
            const input = events.find((row) => row.kind === 'execution-input')!
            await journal.appendEvent(tree, { ...input, seq: 99 })
            await journal.appendEvent(tree, {
              kind: 'execution-admitted',
              id: event.id,
              admission: {
                phase: 'intent',
                provider: provider.name,
                idempotencyKey: key,
                runId: RUN_ID,
                turnId: 'lost-turn',
                sessionId: 'lost-session',
                executionId: 'lost-execution',
                requestedProfileDigest: requestDigest,
                requestDigest,
              },
              seq: 99,
              at: event.at,
            })
          }
          await journal.appendEvent(tree, event)
        },
      }))
      expect(first).toMatchObject({ result: { kind: 'winner', out: 'done' }, closes: [] })
      const [known] = state.closes
      const metadata = { retainedIdempotencyKey: key }
      const made = listed
        ? await provider.create({
            profile: testAgentProfile('first'),
            idempotencyKey: key,
            metadata,
          })
        : undefined

      // The next worker needs a place, so the provider is asked. It closes what it has.
      state.refusesClose = false
      const second = await run('second')
      const doubts = [known, ...(made === undefined ? [] : [made.id])].map((environmentId) => ({
        environmentId,
        destroyed: false,
        stopUnproven: true,
        detail: expect.stringMatching(REASON),
      }))
      expect(second.closes).toMatchObject(doubts)

      // Now it finds nothing, and only the record says that an agent may still work.
      const third = await run('third')
      expect(third.closes).toEqual(second.closes)
      expect(third.result).not.toMatchObject({ kind: 'winner', out: 'done' })
    },
    60_000,
  )

  it('leaves a streamed worker its result, and its place until a close has proof', async () => {
    const { directory, provider, state } = await service()
    state.streams = true
    const run = async (name: string) => {
      const process = await startProcess(directory)
      const places = process.createEnvironmentPlaces(1)
      const seen = { openAtStart: 0, settled: null as Settled<unknown> | null }
      const root: Agent<unknown, unknown> = {
        name: 'root',
        async act(_task, scope) {
          seen.openAtStart = places.open
          process.spawn(scope, provider, name)
          seen.settled = await scope.next()
          return 'finished'
        },
      }
      const result = await process.supervisor.run(root, 'task', {
        ...RUN,
        ...process.context,
        signal: AbortSignal.timeout(20_000),
        environmentPlaces: places,
      })
      return { ...seen, result, open: places.open }
    }
    const first = await run('first')
    // The lead reads both: the answer, and that its agent may still work.
    expect(first.settled).toMatchObject({
      kind: 'done',
      out: { content: 'done' },
      unprovenStop: expect.stringMatching(REASON),
    })
    const environments = [{ provider: provider.name, environmentId: state.closes[0] }]
    expect(first.result).toMatchObject({
      kind: 'winner',
      out: 'finished',
      teardownUnconfirmed: [{ label: 'first', status: 'done', environments, stopUnproven: true }],
    })
    expect(first.open).toBe(1)

    state.rebuilds = true
    state.answer = STOPPED
    const second = await run('second')
    expect(second.openAtStart).toBe(1)
    expect(second.settled).toMatchObject({ kind: 'done', out: { content: 'done' } })
    expect(second.result.kind).toBe('winner')
    expect(second.result.teardownUnconfirmed ?? []).toEqual([])
    expect(second.open).toBe(0)
  }, 60_000)

  it('stays unconfirmed when a later process releases the worker that was in doubt', async () => {
    const { directory, provider, state } = await service()
    state.resultLost = true
    const first = await startProcess(directory)
    const root: Agent<unknown, unknown> = {
      name: 'root',
      async act(_task, scope) {
        if (scope.resume === undefined) first.spawn(scope, provider, 'doubted')
        await scope.next()
        return 'finished'
      },
    }
    // It asks for the close, records the answer, and dies before it closes the worker's record.
    await first.supervisor
      .run(root, 'task', {
        ...RUN,
        ...first.context,
        journal: dyingAt(first.context.journal, 'teardown-unconfirmed'),
        retainedAtSettlement: 'release',
      })
      .catch(() => undefined)
    const closes = closesOf(await first.events(), 'doubted')
    const asked = state.closes.length
    expect(asked).toBeGreaterThan(0)
    expect(closes.at(-1)).toMatchObject({ destroyed: false, stopUnproven: true })

    const second = await startProcess(directory)
    const result = await second.supervisor.run(root, 'task', {
      ...RUN,
      ...second.context,
      recoverExecutor: second.providerAsExecutor(provider),
      retainedAtSettlement: 'release',
    })
    const later = closesOf(await second.events(), 'doubted').slice(closes.length)
    expect(later.length).toBeGreaterThan(0)
    const { detail } = closes[0]!
    for (const event of later)
      expect(event).toMatchObject({ destroyed: false, stopUnproven: true, detail })
    expect(result.teardownUnconfirmed).toMatchObject([
      {
        label: 'doubted',
        environments: [{ provider: provider.name, environmentId: closes[0]?.environmentId }],
        detail: expect.stringMatching(REASON),
      },
    ])
    expect(state.closes).toHaveLength(asked)
  }, 60_000)

  // A resumed run keeps what is retained unless it is told otherwise, and then releases nothing.
  it.each([
    ['keeps', {}],
    ['releases', { retainedAtSettlement: 'release' }],
  ] as const)(
    'stays unproven when the root looks for it and its run %s',
    async (ends, policy) => {
      const { directory, provider, state } = await service()
      const environment = await provider.create({
        profile: testAgentProfile('root'),
        idempotencyKey: 'root-key',
      })
      const admitted = {
        provider: provider.name,
        idempotencyKey: 'root-key',
        turnId: 'root-turn',
        sessionId: 'root-session',
        executionId: 'root-execution',
      }
      const requestDigest = canonicalCandidateDigest('request')
      const first = await startProcess(directory)
      const released = await first.supervisor.run(
        {
          name: 'root',
          async act(task, scope) {
            first.bindScopeRetainedOwnerProvider(scope, provider)
            await first.prepareScopeRetainedOwnerTask(scope, task)
            const { onAdmission } = first.scopeRetainedOwnerContext(scope)!
            await onAdmission({
              ...admitted,
              phase: 'intent',
              runId: RUN_ID,
              requestedProfileDigest: requestDigest,
              requestDigest,
            })
            await onAdmission({ ...admitted, phase: 'environment', environmentId: environment.id })
            return 'finished'
          },
        },
        'task',
        { ...RUN, ...first.context, retainedAtSettlement: 'release' },
      )
      const row = {
        id: RUN_ID,
        environments: [{ provider: provider.name, environmentId: environment.id }],
        detail: expect.stringMatching(REASON),
      }
      expect(released.teardownUnconfirmed).toMatchObject([row])

      const second = await startProcess(directory)
      const resumed = await second.supervisor.run(
        {
          name: 'root',
          async act(_task, scope) {
            second.bindScopeRetainedOwnerProvider(scope, provider)
            // Where the next turn would run: not there, which is all that this lookup proves.
            return await second.reconcileScopeRetainedOwnerEnvironment(scope)
          },
        },
        'task',
        { ...RUN, ...second.context, ...policy },
      )
      expect(resumed).toMatchObject({
        kind: 'winner',
        out: { state: 'lost', environmentId: environment.id },
        teardownUnconfirmed: [row],
      })
      const closes = (await second.events()).filter(
        (event) => event.kind === 'environment-teardown',
      )
      expect(closes).toMatchObject([
        { destroyed: false, stopUnproven: true },
        { destroyed: false, retired: true },
        ...(ends === 'releases' ? [{ destroyed: false, stopUnproven: true }] : []),
      ])
      expect(state.closes).toHaveLength(1)
    },
    60_000,
  )
})
