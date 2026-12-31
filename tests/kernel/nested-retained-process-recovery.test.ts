import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { driverChild, driverExecutorFactory } from '../../src/runtime/supervise/driver-executor'
import {
  RetainedExecutionPendingError,
  registerRetainedExecutorPreparation,
} from '../../src/runtime/supervise/retained-executor'
import {
  createFileRunContext,
  createInMemoryRunContext,
} from '../../src/runtime/supervise/run-context'
import { meterRuntimeOwnedAccounting } from '../../src/runtime/supervise/scope'
import { supervise } from '../../src/runtime/supervise/supervise'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import { supervisorAgent } from '../../src/runtime/supervise/supervisor-agent'
import type {
  Agent,
  AgentSpec,
  ExecutorFactory,
  Settled,
  SpawnJournal,
} from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { jsonRpc } from '../helpers/coordination-http'
import { coordinationProxy } from '../helpers/coordination-proxy'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { HANG_BOUND_MS } from '../helpers/observable-state'
import { runtimeToolDeclarations, testAgentProfile } from './test-agent-profile'

it.each([
  { known: true, managerTokens: 5 },
  { known: false, managerTokens: 0 },
])(
  'restores resource accounting (known=$known, managerTokens=$managerTokens)',
  async ({ known, managerTokens }) => {
    const directory = await mkdtemp(join(tmpdir(), 'nested-process-recovery-'))
    const runDirectory = join(directory, 'run')
    const context = createFileRunContext(runDirectory, { withDriver: true })
    let releaseChild!: () => void
    const parentOpened = new Promise<void>((resolve) => {
      releaseChild = resolve
    })
    let releaseRoot!: () => void
    const rootInspected = new Promise<void>((resolve) => {
      releaseRoot = resolve
    })
    let parentActing!: () => void
    const parentActs = new Promise<void>((resolve) => {
      parentActing = resolve
    })
    let recovery: Promise<unknown> | undefined
    let freshFactories = 0
    let recovering = false
    let parentActed = false
    let creates = 0
    let interrupted = false
    const provider = (): AgentEnvironmentProvider => {
      const base = durableRetainedProvider(join(directory, 'provider.json'))
      const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
        ...environment,
        session: (id, options) => {
          const session = environment.session!(id, options)
          return {
            ...session,
            async *events(eventOptions) {
              // The retained child cannot make progress until its manager is running again.
              // A terminal-await recovery preflight blocks the only code that can open this gate.
              if (recovering) {
                const signal = eventOptions?.signal
                let onAbort: (() => void) | undefined
                try {
                  await Promise.race([
                    Promise.all([parentOpened, rootInspected]),
                    new Promise<never>((_resolve, reject) => {
                      onAbort = () =>
                        reject(signal?.reason ?? new Error('child observation aborted'))
                      if (signal?.aborted) onAbort()
                      else signal?.addEventListener('abort', onAbort, { once: true })
                    }),
                  ])
                } finally {
                  if (onAbort) signal?.removeEventListener('abort', onAbort)
                }
              }
              yield* session.events(eventOptions)
            },
            result: async () => ({
              ...(await session.result()),
              usage: { inputTokens: 3, outputTokens: 2 },
            }),
          }
        },
      })
      return {
        ...base,
        create: async (input) => {
          creates++
          return wrap(await base.create(input))
        },
        get: async (id) => {
          const environment = await base.get!(id)
          return environment ? wrap(environment) : null
        },
      }
    }
    const profile = testAgentProfile('retained-child')
    const worker = (): Agent<unknown, unknown> =>
      Object.assign(
        { name: 'retained-child', act: async () => 'unused' },
        {
          executorSpec: {
            profile,
            harness: null,
            executorFactory: providerAsExecutor(provider(), { destroyOnSettle: false }),
          },
        },
      )
    const managerProfile = testAgentProfile('manager')
    const manager = (journal: SpawnJournal): Agent<unknown, unknown> =>
      driverChild(
        managerProfile,
        {
          name: 'manager',
          async act(_task, scope) {
            if (recovering) {
              parentActed = true
              parentActing()
              expect(scope.view.inFlight).toBe(1)
              expect(scope.budget.reservedTokens).toBe(10)
              expect(scope.budget.tokensLeft).toBe(20 - managerTokens)
              releaseChild()
            } else {
              await meterRuntimeOwnedAccounting(scope, {
                iterations: 0,
                tokens: { input: managerTokens, output: 0 },
                resources: { compute: { unit: 'GPU-second', amount: 7, known } },
                usd: 0,
                ms: 0,
              })
              const child = scope.spawn(worker(), 'child task', {
                key: 'child',
                budget: { maxIterations: 1, maxTokens: 10 },
              })
              expect(child.ok).toBe(true)
            }
            const settled = await scope.next()
            if (!recovering)
              throw new RetainedExecutionPendingError(new Error('manager observation interrupted'))
            expect(settled?.handle.id).toBe('root:s0:s0')
            return {
              finalizedBy: 'manager',
              child: settled?.kind === 'done' ? settled.out : undefined,
            }
          },
        },
        journal,
        undefined,
        undefined,
        providerAsExecutor(provider(), { destroyOnSettle: false }),
      )
    const common = {
      runId: 'root',
      budget: { maxIterations: 3, maxTokens: 30 },
      workerSlots: 2,
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
    }
    const journal: SpawnJournal = {
      beginTree: context.journal.beginTree.bind(context.journal),
      loadTree: context.journal.loadTree.bind(context.journal),
      appendEvent: async (root, event) => {
        await context.journal.appendEvent(root, event)
        if (
          !interrupted &&
          event.kind === 'execution-admitted' &&
          event.admission.phase === 'dispatched'
        ) {
          interrupted = true
          throw new Error('lost local dispatch acknowledgement')
        }
      },
    }
    const abort = new AbortController()
    let cutoff: ReturnType<typeof setTimeout> | undefined
    try {
      await expect(
        createSupervisor<string, unknown>().run(
          {
            name: 'root',
            async act(_task, scope) {
              const child = scope.spawn(manager(journal), 'manager task', {
                key: 'manager',
                budget: { maxIterations: 3, maxTokens: 30 },
              })
              expect(child.ok).toBe(true)
              await scope.next()
            },
          },
          'task',
          { ...context, ...common, journal },
        ),
      ).rejects.toThrow('durable state unavailable')
      expect(interrupted).toBe(true)
      expect(creates).toBe(1)
      const interruptedParent = (await context.journal.loadTree('root')) ?? []
      expect(
        interruptedParent
          .filter((event) => event.kind === 'metered')
          .reduce(
            (sum, event) =>
              sum +
              (event.kind === 'metered' ? event.spend.tokens.input + event.spend.tokens.output : 0),
            0,
          ),
      ).toBe(0)
      // The nested meter committed before the outage; its parent projection must wait for resume.
      const nestedBefore = (await context.journal.loadTree('root/root:s0')) ?? []
      expect(
        nestedBefore
          .filter((event) => event.kind === 'metered')
          .reduce(
            (total, event) => total + (event.kind === 'metered' ? event.spend.tokens.input : 0),
            0,
          ),
      ).toBe(managerTokens)
      recovering = true
      // Recovery must reopen the manager while its retained child still waits on it. A preflight
      // that awaited the child's terminal would never reach the manager, so the manager acting is
      // the event, and the hang bound only names a recovery that never gets there.
      cutoff = setTimeout(
        () => abort.abort(new Error('recovery blocked parent coordination')),
        HANG_BOUND_MS,
      )
      void parentActs.then(() => clearTimeout(cutoff))
      const restarted = createFileRunContext(runDirectory, { withDriver: true })
      const recoveryFactory = registerRetainedExecutorPreparation(
        providerAsExecutor(provider(), { destroyOnSettle: false }),
        ({ spawned }) =>
          spawned.ownedTreeRoot === undefined
            ? undefined
            : {
                spec: (
                  manager(restarted.journal) as Agent<unknown, unknown> & {
                    executorSpec: AgentSpec
                  }
                ).executorSpec,
                factory: driverExecutorFactory,
              },
      )
      const pending = createSupervisor<string, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            expect(scope.view.inFlight).toBe(1)
            expect(scope.budget.reservedTokens).toBe(30)
            expect(scope.budget.tokensLeft).toBe(0)
            const fresh = scope.spawn(
              () => {
                freshFactories++
                return worker()
              },
              'fresh task',
              {
                key: 'fresh',
                budget: { maxIterations: 1, maxTokens: 31 },
              },
            )
            // The recovered manager still holds the whole pool, so even what it returns could not
            // cover this spawn: it is refused for budget before anything is constructed. Recovery
            // took its slots past the bound.
            expect(fresh).toMatchObject({ ok: false, reason: 'budget-exhausted' })
            expect(freshFactories).toBe(0)
            releaseRoot()
            const settled = await scope.next()
            expect(settled?.handle.id).toBe('root:s0')
            return settled?.kind === 'done' ? settled.out : undefined
          },
        },
        'task',
        {
          ...restarted,
          ...common,
          resume: true,
          signal: abort.signal,
          recoverExecutor: recoveryFactory,
        },
      )
      recovery = pending
      const result = await pending
      expect(parentActed).toBe(true)
      expect(result.kind, result.kind === 'no-winner' ? result.reason : undefined).toBe('winner')
      expect(result.spentTotal.tokens.input + result.spentTotal.tokens.output).toBe(
        5 + managerTokens,
      )
      expect(result.spentTotal.resources).toEqual({
        compute: { unit: 'GPU-second', amount: 7, known },
      })
      const parentResourceCharges = ((await context.journal.loadTree('root')) ?? []).flatMap(
        (event) =>
          event.kind === 'metered' && event.spend.resources?.compute
            ? [event.spend.resources.compute]
            : [],
      )
      expect(parentResourceCharges.reduce((amount, resource) => amount + resource.amount, 0)).toBe(
        7,
      )
      expect(parentResourceCharges.every((resource) => resource.known)).toBe(known)
      if (result.kind === 'winner') expect(result.out).toMatchObject({ finalizedBy: 'manager' })
      expect(creates).toBe(1)
      const events = (await context.journal.loadTree('root/root:s0')) ?? []
      expect(
        events.filter((event) => event.kind === 'spawned' && event.id === 'root:s0:s0'),
      ).toHaveLength(1)
      expect(
        events.filter((event) => event.kind === 'execution-input' && event.id === 'root:s0:s0'),
      ).toHaveLength(1)
      expect(
        events.filter((event) => event.kind === 'settled' && event.id === 'root:s0:s0'),
      ).toHaveLength(1)
    } finally {
      if (cutoff) clearTimeout(cutoff)
      releaseChild()
      releaseRoot()
      abort.abort()
      await recovery?.catch(() => undefined)
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it('keeps nested cleanup uncertainty after the driver scope closes', async () => {
  const context = createInMemoryRunContext({ withDriver: true })
  const artifact = {
    outRef: 'internal:child',
    out: 'completed child',
    spent: { iterations: 0, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
  }
  const child = Object.assign(
    { name: 'child', act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile('child'),
        harness: null,
        executor: {
          runtime: 'router',
          execute: async () => artifact,
          teardown: async () => ({
            destroyed: false,
            detail: 'provider did not acknowledge deletion',
          }),
          resultArtifact: () => artifact,
        },
      },
    },
  )
  const manager = driverChild(
    testAgentProfile('manager'),
    {
      name: 'manager',
      async act(_task, scope) {
        expect(scope.spawn(child, 'work', { budget: { maxIterations: 1, maxTokens: 10 } }).ok).toBe(
          true,
        )
        // The provider did not delete the machine. The work was done all the same.
        expect(await scope.next()).toMatchObject({
          kind: 'done',
          out: 'completed child',
          unprovenStop: expect.stringContaining('provider did not acknowledge deletion'),
        })
        return 'finalized manager'
      },
    },
    context.journal,
  )
  const result = await createSupervisor<string, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        expect(
          scope.spawn(manager, 'manage', { budget: { maxIterations: 2, maxTokens: 20 } }).ok,
        ).toBe(true)
        expect(await scope.next()).toMatchObject({ kind: 'done', out: 'finalized manager' })
        // The cleanup uncertainty is still recorded — that is what this test is for, and it
        // survives on its own channel rather than on the live-worker counter.
        expect(scope.workerCapacity.unconfirmed.map((node) => node.id)).toContain('root:s0')
        // But the settled node no longer occupies a worker slot: replacement work starts. The slot
        // bound counts workers that are running, and this one is not (#1183).
        let constructed = false
        const fresh = scope.spawn(
          () => {
            constructed = true
            return child
          },
          'fresh',
          { budget: { maxIterations: 1, maxTokens: 10 } },
        )
        expect(fresh.ok).toBe(true)
        expect(constructed).toBe(true)
        await scope.next()
        return 'observed nested cleanup uncertainty'
      },
    },
    'task',
    {
      ...context,
      runId: 'root',
      workerSlots: 2,
      budget: { maxIterations: 4, maxTokens: 100 },
      // The leaf never confirms, so a short retry window reaches the same named uncertainty.
      teardownConfirmMs: 30,
    },
  )
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  expect(result.teardownUnconfirmed?.map((node) => node.id)).toContain('root:s0')
})

it('recovers the parent and healthy sibling when an expired manager settles before adoption', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nested-expired-recovery-'))
  const runDirectory = join(directory, 'run')
  let context = createFileRunContext(runDirectory, { withDriver: true })
  let clock = Date.parse('2026-10-03T01:14:44.139Z')
  let recovering = false
  const acted: string[] = []
  let openParent!: () => void
  const parentOpened = new Promise<void>((resolve) => {
    openParent = resolve
  })
  let recoveryFactory: ExecutorFactory<unknown>
  const manager = (name: string): Agent<unknown, unknown> =>
    driverChild(
      testAgentProfile(name),
      {
        name,
        async act() {
          acted.push(`${recovering ? 'recovered' : 'original'}:${name}`)
          if (!recovering)
            throw new RetainedExecutionPendingError(new Error('manager observation interrupted'))
          await parentOpened
          return name
        },
      },
      context.journal,
      undefined,
      undefined,
      recoveryFactory,
    )
  recoveryFactory = registerRetainedExecutorPreparation(
    () => {
      throw new Error('recovery must not dispatch a replacement leaf')
    },
    ({ profile }) => ({
      spec: (
        manager(profile.name!) as Agent<unknown, unknown> & {
          executorSpec: AgentSpec
        }
      ).executorSpec,
      factory: driverExecutorFactory,
    }),
  )
  const common = {
    runId: 'root',
    budget: { maxIterations: 10, maxTokens: 100, deadlineMs: 21_600_000 },
    now: () => clock,
    workerSlots: 2,
    retainedAtSettlement: 'keep' as const,
    rootIdentity: {
      profileDigest: canonicalCandidateDigest({ name: 'root' }),
      taskDigest: canonicalCandidateDigest('task'),
    },
  }
  const abort = new AbortController()
  let cutoff: ReturnType<typeof setTimeout> | undefined
  try {
    await createSupervisor<string, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          for (const [name, deadlineMs] of [
            ['expired', 10_800_000],
            ['healthy', 18_000_000],
          ] as const) {
            expect(
              scope.spawn(manager(name), 'manager task', {
                key: name,
                budget: { maxIterations: 3, maxTokens: 30, deadlineMs },
              }).ok,
            ).toBe(true)
            expect((await scope.next())?.kind).toBe('down')
          }
        },
      },
      'task',
      { ...context, ...common },
    )
    const before = (await context.journal.loadTree('root'))!
    expect(
      before.filter((event) => event.kind === 'reconciled' && event.settledSeq !== undefined),
    ).toHaveLength(2)
    expect(before.filter((event) => event.kind === 'settled')).toHaveLength(0)
    // The production failure resumed a six-hour root after its three-hour directors expired.
    // Reopen the actual file stores with the original budgets; do not edit their journal dates.
    clock = Date.parse('2026-10-03T04:27:00.000Z')
    context = createFileRunContext(runDirectory, { withDriver: true })
    recovering = true
    let parentActed = false
    const outcomes: Settled<unknown>[] = []
    // The parent opening is the event; the hang bound only names a recovery that never reopens it.
    cutoff = setTimeout(() => {
      if (!parentActed) abort.abort(new Error('recovery never reopened the parent'))
      openParent()
    }, HANG_BOUND_MS)
    void parentOpened.then(() => clearTimeout(cutoff))
    const result = await createSupervisor<string, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          parentActed = true
          openParent()
          for (let next = await scope.next(); next; next = await scope.next()) outcomes.push(next)
          return 'parent continued with its original healthy child'
        },
      },
      'task',
      {
        ...context,
        ...common,
        resume: true,
        recoverExecutor: recoveryFactory,
        signal: abort.signal,
      },
    )
    expect(parentActed, JSON.stringify(result)).toBe(true)
    expect(outcomes).toHaveLength(2)
    expect(outcomes.find((outcome) => outcome.handle.id === 'root:s0')).toMatchObject({
      kind: 'down',
      reason: 'child deadline exceeded',
      retainedExecution: 'pending',
    })
    expect(outcomes.find((outcome) => outcome.handle.id === 'root:s1')).toMatchObject({
      kind: 'done',
      out: 'healthy',
    })
    expect(result, JSON.stringify(result)).toMatchObject({
      kind: 'winner',
      out: 'parent continued with its original healthy child',
    })
    expect(abort.signal.aborted).toBe(false)
    expect(acted).toEqual(['original:expired', 'original:healthy', 'recovered:healthy'])
    const after = (await context.journal.loadTree('root'))!
    expect(after.slice(0, before.length)).toEqual(before)
    expect(
      after.filter((event) => event.kind === 'spawned' && event.parent === 'root'),
    ).toHaveLength(2)
    expect(after.filter((event) => event.kind === 'settled')).toMatchObject([
      { id: 'root:s1', status: 'done' },
    ])
    expect(after.filter((event) => event.kind === 'reconciled').at(-1)).toMatchObject({
      id: 'root:s0',
      reason: 'child deadline exceeded',
      spent: { tokensKnown: false, usdKnown: false },
    })
    expect(JSON.stringify(after)).not.toContain('recovery startup failed')
  } finally {
    if (cutoff) clearTimeout(cutoff)
    openParent()
    abort.abort()
    await rm(directory, { recursive: true, force: true })
  }
})

/** A manager's own time box that passed while no supervisor ran stops it before its tree is
 *  restored. The turn its worker had been sent may be finished, and nobody asks. */
it('names the unread turn below a manager whose own time box passed while the run was down', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nested-unread-turn-'))
  const startedAt = Date.parse('2026-12-31T00:00:00.000Z')
  let clock = startedAt
  let creates = 0
  let interrupted = false
  const provider = durableRetainedProvider(join(directory, 'provider.json'))
  const leaf = () =>
    providerAsExecutor(
      {
        ...provider,
        create: (input) => {
          creates += 1
          return provider.create(input)
        },
      },
      { destroyOnSettle: false },
    )
  const worker: Agent<unknown, unknown> = Object.assign(
    { name: 'worker', act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile('worker'),
        harness: null,
        executorFactory: leaf(),
      },
    },
  )
  const manager = (journal: SpawnJournal): Agent<unknown, unknown> =>
    driverChild(
      testAgentProfile('manager'),
      {
        name: 'manager',
        async act(_task, scope) {
          const spawned = scope.spawn(worker, 'compute', {
            key: 'worker',
            budget: { maxIterations: 1, maxTokens: 10 },
          })
          expect(spawned.ok).toBe(true)
          await scope.next()
        },
      },
      journal,
      undefined,
      undefined,
      leaf(),
    )
  const common = {
    runId: 'root',
    budget: { maxIterations: 3, maxTokens: 30, deadlineMs: 6 * 3_600_000 },
    now: () => clock,
    workerSlots: 2,
    retainedAtSettlement: 'keep' as const,
    teardownConfirmMs: 30,
    rootIdentity: {
      profileDigest: canonicalCandidateDigest({ name: 'root' }),
      taskDigest: canonicalCandidateDigest('task'),
    },
  }
  try {
    const context = createFileRunContext(join(directory, 'run'), { withDriver: true })
    // The process loses its storage right after the worker's turn was sent and recorded.
    const journal: SpawnJournal = {
      beginTree: context.journal.beginTree.bind(context.journal),
      loadTree: context.journal.loadTree.bind(context.journal),
      appendEvent: async (root, event) => {
        await context.journal.appendEvent(root, event)
        if (event.kind === 'execution-admitted' && event.admission.phase === 'dispatched') {
          interrupted = true
          throw new Error('the storage is gone')
        }
      },
    }
    await expect(
      createSupervisor<string, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            const spawned = scope.spawn(manager(journal), 'manage', {
              key: 'manager',
              budget: { maxIterations: 3, maxTokens: 30, deadlineMs: 3 * 3_600_000 },
            })
            expect(spawned.ok).toBe(true)
            await scope.next()
          },
        },
        'task',
        { ...context, ...common, journal },
      ),
    ).rejects.toThrow('durable state unavailable')
    expect(interrupted).toBe(true)

    clock = startedAt + 4 * 3_600_000
    const restarted = createFileRunContext(join(directory, 'run'), { withDriver: true })
    const result = await createSupervisor<string, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect((await scope.next())?.kind).toBe('down')
          return 'the root goes on without the manager'
        },
      },
      'task',
      {
        ...restarted,
        ...common,
        resume: true,
        recoverExecutor: registerRetainedExecutorPreparation(leaf(), ({ spawned }) =>
          spawned.ownedTreeRoot === undefined
            ? undefined
            : {
                spec: (
                  manager(restarted.journal) as Agent<unknown, unknown> & {
                    executorSpec: AgentSpec
                  }
                ).executorSpec,
                factory: driverExecutorFactory,
              },
        ),
      },
    )
    const unread =
      'the provider may hold a finished result that was not read back: ' +
      'no result is recorded for the last turn of root:s0:s0'
    const settlement = ((await restarted.journal.loadTree('root')) ?? [])
      .filter((event) => event.kind === 'reconciled' && event.id === 'root:s0')
      .at(-1)
    expect(settlement, JSON.stringify(result)).toMatchObject({
      reason: expect.stringMatching(new RegExp(`deadline exceeded; ${unread}$`)),
    })
    expect(result.kind).toBe('winner')
    expect(result).not.toHaveProperty('resultAfterDeadline')
    const below = (await restarted.journal.loadTree('root/root:s0')) ?? []
    expect(
      below.filter((event) => event.kind === 'execution-input' && event.id === 'root:s0:s0'),
    ).toHaveLength(1)
    expect(creates).toBe(1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

/** The run's deadline passed while no supervisor ran. A real manager with a harness of its own had
 *  sent one worker: only that worker's turn is read, and nothing new starts (agent-runtime#3311). */
it.each([
  { ended: 'finished', status: 'completed', passes: 'while the run is down' },
  { ended: 'still runs', status: 'running', passes: 'while the run is down' },
  { ended: 'finished', status: 'completed', passes: 'while the journal is read' },
  // Too late for a read window. The root never starts, and its settlement must say what is unread.
  { ended: 'finished', status: 'completed', passes: 'before the root starts' },
])(
  'after its deadline a resumed run reads the turn below a manager that $ended ($passes)',
  async ({ status, passes }) => {
    const directory = await mkdtemp(join(tmpdir(), 'nested-read-window-'))
    const stateFile = join(directory, 'provider.json')
    const provider = durableRetainedProvider(stateFile)
    const creates: string[] = []
    let turns = 0
    let lenses = 0
    let finals = 0
    const leaf = () =>
      providerAsExecutor(
        {
          ...provider,
          create: (input) => {
            creates.push(input.idempotencyKey ?? 'unkeyed')
            return provider.create(input)
          },
        },
        {
          destroyOnSettle: false,
          validator: { validate: async () => ({ valid: true, score: 1 }) },
        },
      )
    const workerProfile = testAgentProfile('worker')
    const managerProfile = testAgentProfile('manager', {
      harness: 'pi',
      tools: runtimeToolDeclarations('spawn_worker'),
    })
    type Context = ReturnType<typeof createFileRunContext>
    const manager = (journal: SpawnJournal, blobs: Context['blobs']): Agent<unknown, unknown> =>
      driverChild(
        managerProfile,
        supervisorAgent(managerProfile, {
          blobs,
          perWorker: { maxIterations: 1, maxTokens: 10 },
          analysts: {
            kinds: [{ id: 'critique', description: 'Read the evidence', area: 'evidence' }],
            run: async () => {
              lenses += 1
              return []
            },
          },
          analyzeOnSettle: ['critique'],
          finalizer: ({ delivered }) => {
            finals += 1
            return delivered[0]?.out
          },
          makeWorkerAgent: () =>
            Object.assign(
              { name: 'worker', act: async () => 'unused' },
              { executorSpec: { profile: workerProfile, harness: null, executorFactory: leaf() } },
            ),
          driveHarness: async ({ coordinationMcpUrl }) => {
            turns += 1
            await jsonRpc(coordinationMcpUrl, 'tools/call', {
              name: 'spawn_worker',
              arguments: { profile: workerProfile, task: 'compute', key: 'worker' },
            })
          },
        }),
        journal,
        undefined,
        undefined,
        leaf(),
      )
    const deadlineMs = 6_000
    const common = {
      runId: 'root',
      budget: { maxIterations: 6, maxTokens: 60, deadlineMs },
      workerSlots: 2,
      teardownConfirmMs: 30,
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
    }
    try {
      const context = createFileRunContext(join(directory, 'run'), { withDriver: true })
      // The process loses its storage right after the worker's turn was sent and recorded.
      const journal: SpawnJournal = {
        beginTree: context.journal.beginTree.bind(context.journal),
        loadTree: context.journal.loadTree.bind(context.journal),
        appendEvent: async (root, event) => {
          await context.journal.appendEvent(root, event)
          if (event.kind === 'execution-admitted' && event.admission.phase === 'dispatched')
            throw new Error('the storage is gone')
        },
      }
      const startedAt = Date.now()
      await expect(
        createSupervisor<string, unknown>().run(
          {
            name: 'root',
            async act(_task, scope) {
              const spawned = scope.spawn(manager(journal, context.blobs), 'manage', {
                key: 'manager',
                budget: { maxIterations: 3, maxTokens: 30 },
              })
              expect(spawned.ok).toBe(true)
              await scope.next()
            },
          },
          'task',
          { ...context, ...common, journal },
        ),
      ).rejects.toThrow('durable state unavailable')
      expect(turns).toBe(1)
      expect(creates).toHaveLength(1)

      // The provider goes on by itself, and the deadline passes.
      const state = JSON.parse(await readFile(stateFile, 'utf8'))
      type Stored = { sessions: Record<string, { status: string; events: unknown[] }> }
      for (const environment of Object.values<Stored>(state.environments))
        for (const session of Object.values(environment.sessions)) {
          session.status = status
          // One tool call gives the worker a trace that a lens could read.
          const input = { command: 'true' }
          session.events.push({
            id: 'event-3',
            type: 'message.part.updated',
            data: {
              sequence: 3,
              occurredAt: '2026-08-02T00:00:03.000Z',
              part: {
                type: 'tool',
                tool: 'bash',
                callID: 'call-1',
                state: { status: 'completed', input, output: 'ok' },
              },
            },
          })
        }
      await writeFile(stateFile, JSON.stringify(state))
      const deadlineAt = startedAt + deadlineMs
      const pastDeadline = () =>
        new Promise((resolve) => setTimeout(resolve, deadlineAt + 500 - Date.now()))
      if (passes === 'while the run is down') await pastDeadline()
      else expect(Date.now(), 'the run is resumed in time').toBeLessThan(deadlineAt)

      const restarted = createFileRunContext(join(directory, 'run'), { withDriver: true })
      let slow = passes !== 'while the run is down'
      const resumedJournal: SpawnJournal = {
        beginTree: restarted.journal.beginTree.bind(restarted.journal),
        loadTree: async (root) => {
          const events = await restarted.journal.loadTree(root)
          if (slow && passes === 'while the journal is read') {
            slow = false
            await pastDeadline()
          }
          return events
        },
        appendEvent: async (root, event) => {
          await restarted.journal.appendEvent(root, event)
          if (slow && passes === 'before the root starts' && event.kind === 'admission-granted') {
            slow = false
            await pastDeadline()
          }
        },
      }
      let refusal: unknown
      finals = 0
      const result = await createSupervisor<string, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            refusal = scope.spawn(manager(restarted.journal, restarted.blobs), 'more work', {
              budget: { maxIterations: 1, maxTokens: 10 },
            })
            const settled = await scope.next()
            return settled?.kind === 'done' ? settled.out : undefined
          },
        },
        'task',
        {
          ...restarted,
          ...common,
          journal: resumedJournal,
          resume: true,
          recoverExecutor: registerRetainedExecutorPreparation(leaf(), ({ spawned }) =>
            spawned.ownedTreeRoot === undefined
              ? undefined
              : {
                  spec: (
                    manager(restarted.journal, restarted.blobs) as Agent<unknown, unknown> & {
                      executorSpec: AgentSpec
                    }
                  ).executorSpec,
                  factory: driverExecutorFactory,
                },
          ),
        },
      )
      const below = (await restarted.journal.loadTree('root/root:s0')) ?? []
      const seen = JSON.stringify({ result, below })
      const read = status === 'completed' && passes !== 'before the root starts'
      expect(slow, 'the deadline passed at the point this case names').toBe(false)
      if (read) {
        expect(result.kind, `the finished turn is read back: ${seen}`).toBe('winner')
        expect(JSON.stringify(result)).toContain('durable result')
        expect(
          below.find((event) => event.kind === 'settled'),
          'the worker has a trace to analyze',
        ).toMatchObject({ trace: { status: 'available' } })
        const reported = result.kind === 'winner' ? result.resultAfterDeadline : undefined
        expect(Date.parse(reported ?? ''), 'the report names the passed deadline').toBeGreaterThan(
          deadlineAt - 1,
        )
        expect(Date.parse(reported ?? '')).toBeLessThan(Date.now())
      } else expect(result, seen).toMatchObject({ kind: 'no-winner', reason: 'deadline' })
      if (passes === 'before the root starts') {
        const said = result.kind === 'no-winner' ? result.finalCheckError?.message : undefined
        expect(said, 'a root that never started names the unread turn').toMatch(
          /may hold a finished result .* the last turn of root:s0:s0/,
        )
        expect(refusal, 'the root never started').toBeUndefined()
      } else
        expect(refusal, 'no new worker').toMatchObject({ ok: false, reason: 'scope-aborted' })
      expect(turns, 'no new manager turn').toBe(1)
      expect(lenses, 'no analyst lens is called').toBe(0)
      if (read) expect(finals, 'the finalizer runs once').toBe(1)
      expect(creates, 'no new environment').toHaveLength(1)
      expect(below.filter((event) => event.kind === 'execution-input')).toHaveLength(1)
      expect(below.filter((event) => event.kind === 'execution-result')).toHaveLength(read ? 1 : 0)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  30_000,
)

/** A manager with a provider turn of its own. The run is resumed before its deadline and goes on
 *  with that turn, which never answers. The deadline then ends it as a plain timeout. */
it('claims no unread result for a manager that was resumed in time and then timed out', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nested-plain-timeout-'))
  // An address for each manager: on the resume both prove theirs at the same time, and one shared
  // address sends the director's check to the root's server, which refuses its credential.
  const proxies = new Map<string, Awaited<ReturnType<typeof coordinationProxy>>>()
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const runId = 'timed-out-manager'
  const deadlineMs = 8_000
  const roles = new Map<string, string>()
  const director = testAgentProfile('director', {
    harness: 'claude-code',
    tools: runtimeToolDeclarations('submit_result'),
  })
  const dispatched: string[] = []
  let resumed = false
  let watchedAt: number | undefined
  const wrap = (
    environment: AgentEnvironment,
    spawnDirector?: () => Promise<unknown>,
  ): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const role = roles.get(environment.id) ?? ''
      dispatched.push(role)
      const session = await environment.dispatch!(turn)
      if (role === 'root' && !resumed) await spawnDirector?.()
      return session
    },
    session(id, options) {
      const session = environment.session!(id, options)
      if (!resumed) return session
      const silent = () => {
        if (roles.get(environment.id) === 'director') watchedAt ??= Date.now()
        return new Promise<never>(() => {})
      }
      return {
        ...session,
        async *events() {
          yield await silent()
        },
        result: silent,
      }
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    capabilities: async () => ({
      ...(await base.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    async create(input) {
      const environment = await base.create(input)
      roles.set(environment.id, typeof input.profile === 'string' ? '' : (input.profile.name ?? ''))
      const attachment = input.runtimeAttachments?.mcp?.['agent-runtime-coordination']
      if (attachment?.transport !== 'http') throw new Error('missing coordination attachment')
      return wrap(environment, () =>
        jsonRpc(
          attachment.url,
          'tools/call',
          { name: 'spawn_worker', arguments: { profile: director, task: 'Find the answer.' } },
          { Authorization: `Bearer ${input.env?.AGENT_RUNTIME_COORDINATION_TOKEN}` },
        ),
      )
    },
    async get(id) {
      const environment = await base.get!(id)
      return environment ? wrap(environment) : null
    },
  }
  const context = createFileRunContext(join(directory, 'run'))
  const run = (journal: SpawnJournal) => {
    const backend = { backend: 'provider' as const, provider }
    return supervise(
      testAgentProfile('root', {
        harness: 'claude-code',
        tools: runtimeToolDeclarations('spawn_worker', 'submit_result'),
      }),
      'Resolve this with one director.',
      {
        runId,
        runDir: join(directory, 'run'),
        journal,
        blobs: context.blobs,
        backend,
        driverBackend: backend,
        budget: { maxIterations: 20, maxTokens: 1_000, deadlineMs },
        perWorker: { maxIterations: 6, maxTokens: 100 },
        maxDepth: 3,
        driverRetry: { enabled: false },
        retainedAtSettlement: 'keep',
        teardownConfirmMs: 0,
        deliverable: { check: () => true },
        resolveDeliverable: () => ({ check: () => true }),
        continuation: testContinuation(),
        coordination: {
          authentication: {
            signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
          },
          publicUrl: async ({ port, actorId }) => {
            const proxy = proxies.get(actorId) ?? (await coordinationProxy())
            proxies.set(actorId, proxy)
            proxy.forwardTo(port)
            return `${proxy.url}/manager`
          },
        },
      },
    )
  }
  try {
    const startedAt = Date.now()
    // The process loses its storage right after the director's own turn was sent and recorded.
    await expect(
      run({
        beginTree: context.journal.beginTree.bind(context.journal),
        loadTree: context.journal.loadTree.bind(context.journal),
        appendEvent: async (root, event) => {
          await context.journal.appendEvent(root, event)
          if (
            root !== runId &&
            event.kind === 'execution-admitted' &&
            event.admission.phase === 'dispatched'
          )
            throw new Error('the storage is gone')
        },
      }),
    ).rejects.toThrow('the storage is gone')

    expect(Date.now(), 'the run is resumed in time').toBeLessThan(startedAt + deadlineMs)
    resumed = true
    const result = await run(createFileRunContext(join(directory, 'run')).journal)
    const events = (await context.journal.loadTree(runId)) ?? []
    const seen = JSON.stringify({ result, events })
    expect(
      watchedAt ?? Number.POSITIVE_INFINITY,
      `the resumed manager went on with its turn: ${seen}`,
    ).toBeLessThan(startedAt + deadlineMs)
    expect(proxies.size, 'each manager keeps an address of its own').toBe(2)
    expect(dispatched.filter((role) => role === 'director')).toHaveLength(1)
    expect(result, seen).toMatchObject({ kind: 'no-winner', reason: 'deadline' })
    const manager = events.find((event) => event.kind === 'spawned' && event.ownedTreeRoot)
    const ends = events.filter(
      (event) =>
        event.id === manager?.id && (event.kind === 'reconciled' || event.kind === 'settled'),
    )
    expect(ends, seen).not.toHaveLength(0)
    expect(JSON.stringify([result, ends]), 'a plain timeout claims no unread result').not.toContain(
      'may hold a finished result',
    )
  } finally {
    await Promise.all([...proxies.values()].map((proxy) => proxy.close()))
    await rm(directory, { recursive: true, force: true })
  }
}, 40_000)
