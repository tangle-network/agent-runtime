/**
 * A retained-pending child keeps its provider environment through the join barrier so that a
 * resumed process can reconcile the paid execution inside it. Measured 2026-09-11 on the Tangle
 * Sandbox fleet: 18 of 23 running sandboxes belonged to four Discovery Lab runs that had settled
 * `no-winner/all-children-down` 19 to 37 hours earlier. Each child's journal ended in a
 * `teardown-unconfirmed` record with no `settled` record, and later runs were refused with
 * `No available hosts with capacity`. Those runs were final (their settle record refuses
 * re-entry), so nothing could ever recover the environments, and nothing released them either.
 *
 * Whether a later process resumes a run is the caller's knowledge, so the rule these tests hold is
 * keyed on `retainedAtSettlement`. A run that will not be resumed — an in-memory run, or one whose
 * caller declares the settlement final — releases every retained environment at root settlement
 * and journals one receipt per environment, naming the provider's id. A durable run keeps them by
 * default, so an interrupted run is still recovered by its resume. A release the provider refuses
 * is receipted as a typed failure, and the node stays named as unconfirmed.
 *
 * A released environment can never be recovered, so the release also CLOSES the node's cursor
 * slot: the settlement the driver received at the reconcile is written as the terminal record,
 * marked `retainedExecution: 'released'`, under the seq the driver saw. Measured 2026-09-15: 0 of
 * 35 reconciled children on one pursuit ever settled, and 185 of 223 lost sandbox children across
 * 385 runs stopped at `reconciled` — read as `never-settled` and charged the ceiling although the
 * pool had committed the floor. A release that is refused or cannot be confirmed is not a release,
 * because the environment may still exist; the settlement is final all the same, so after the
 * retry window the slot closes marked `retainedExecution: 'release-unconfirmed'`, and the node's
 * `teardown-unconfirmed` record names what a sweeper must delete. Measured 2026-09-23/24 on the
 * Discovery fleet: 338 of 1,620 agents never settled while that slot stayed open (#1301).
 */

import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import { FileObserverJournal } from '../../src/durable/observer-journal'
import { projectPursuit } from '../../src/durable/observer-projection'
import { closesCursorSlot } from '../../src/durable/spawn-journal/event-index'
import { replaySpawnTree } from '../../src/durable/spawn-journal/replay'
import { materializeTreeView } from '../../src/durable/spawn-journal/tree-view'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { harnessTranscriptArtifact } from '../../src/runtime/harness-transcript'
import { startRetainedRun } from '../../src/runtime/retained-run-start'
import { driverChild, driverExecutorFactory } from '../../src/runtime/supervise/driver-executor'
import { sumSpendFromEvents } from '../../src/runtime/supervise/recover-executors'
import {
  RetainedExecutionPendingError,
  registerRetainedExecutorPreparation,
} from '../../src/runtime/supervise/retained-executor'
import {
  bindScopeRetainedOwnerProvider,
  noteScopeRetainedOwnerCoordination,
  prepareScopeRetainedOwnerTask,
  registerScopeRetainedOwner,
  releaseScopeRetainedOwnerEnvironment,
  retainedOwnerReleaseRetriable,
  scopeRetainedOwnerCheckpointing,
  scopeRetainedOwnerContext,
} from '../../src/runtime/supervise/retained-scope-owner'
import {
  createFileRunContext,
  createInMemoryRunContext,
} from '../../src/runtime/supervise/run-context'
import { createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import { cancelOutcome, scopeNodeReaders } from '../../src/runtime/supervise/scope-observation'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type {
  Agent,
  AgentSpec,
  Executor,
  ExecutorFactory,
  NodeId,
  Scope,
  Settled,
  SpawnEvent,
  SpawnJournal,
  SupervisedResult,
  SupervisorOpts,
} from '../../src/runtime/supervise/types'
import type { RuntimeHookEvent } from '../../src/runtime-hooks'
import { forbiddenCheckpointForks } from '../helpers/checkpoint-capture'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from './test-agent-profile'

const HOUR = 3_600_000

/**
 * The durable test provider, with the one seam a retained failure needs: the provider admits and
 * dispatches the execution durably, then the result read is lost — the shape of every child in
 * the measured runs — until the test says the result is deliverable again.
 */
function retainedProvider(directory: string) {
  const stateFile = join(directory, 'provider.json')
  const state = {
    resultLost: true,
    /** What the lost read throws: a plain Error is exhibit 4's shape, unobservable by design. */
    resultError: () => new Error('provider result read lost'),
    /** What a refused dispatch throws, or undefined to dispatch normally. */
    dispatchError: undefined as (() => Error) | undefined,
    foreignEvent: false,
    observe: undefined as ((signal: AbortSignal | undefined) => Promise<void>) | undefined,
    destroyFailure: undefined as Error | undefined,
    /** What a delete of this environment waits for before it answers. */
    beforeDestroy: undefined as ((environmentId: string) => Promise<void>) | undefined,
    /** What the exact stop of a run waits for before it answers. */
    beforeCancel: undefined as (() => Promise<void>) | undefined,
    destroys: 0,
    /** A harness session file inside the box, readable only while `reachable`; absent = the box
     *  exposes no read, as the durable test provider itself does not. */
    session: undefined as { path: string; content: string; reachable: boolean } | undefined,
  }
  const provider = (): AgentEnvironmentProvider => {
    const base = durableRetainedProvider(stateFile)
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      dispatch: async (...args: Parameters<NonNullable<AgentEnvironment['dispatch']>>) => {
        if (state.dispatchError) throw state.dispatchError()
        return environment.dispatch!(...args)
      },
      session: (id, options) => {
        const session = environment.session!(id, options)
        return {
          ...session,
          cancelRun: async (...args) => {
            await state.beforeCancel?.()
            return await session.cancelRun!(...args)
          },
          async *events(eventOptions) {
            if (state.observe) await state.observe(eventOptions?.signal)
            if (state.foreignEvent) {
              // An event bound to another run: the runtime's own identity check must refuse it
              // as a contract violation, not as an unobservable execution (#1204).
              yield { type: 'message.part.updated', data: { delta: 'x', runId: 'another-run' } }
            }
            yield* session.events(eventOptions)
          },
          result: async () => {
            if (state.resultLost) throw state.resultError()
            return {
              ...(await session.result()),
              usage: { inputTokens: 3, outputTokens: 2 },
            }
          },
        }
      },
      destroy: async () => {
        state.destroys += 1
        await state.beforeDestroy?.(environment.id)
        if (state.destroyFailure) throw state.destroyFailure
        await environment.destroy!()
      },
      ...(state.session === undefined
        ? {}
        : {
            exec: async () => {
              if (!state.session?.reachable) throw new Error('box unreachable')
              return {
                stdout: `${state.session.content.length}\t${state.session.path}\n`,
                exitCode: 0,
              }
            },
            read: async () => {
              if (!state.session?.reachable) throw new Error('box unreachable')
              return state.session.content
            },
          }),
    })
    return {
      ...base,
      create: async (input) => wrap(await base.create(input)),
      get: async (id) => {
        const environment = await base.get!(id)
        return environment ? wrap(environment) : null
      },
    }
  }
  /** The environment ids the provider still holds — the fleet listing, in miniature. */
  const environments = (): string[] =>
    existsSync(stateFile)
      ? Object.keys(
          (JSON.parse(readFileSync(stateFile, 'utf8')) as { environments: object }).environments,
        )
      : []
  return { state, provider, environments }
}

function retainedWorker(factory: ExecutorFactory<unknown>): Agent<unknown, unknown> {
  return Object.assign(
    { name: 'retained-child', act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile('retained-child'),
        harness: null,
        executorFactory: factory,
      },
    },
  )
}

async function spawnAndAwait(scope: Scope<unknown>, worker: Agent<unknown, unknown>) {
  expect(
    scope.spawn(worker, 'child task', { key: 'child', budget: { maxIterations: 1, maxTokens: 10 } })
      .ok,
  ).toBe(true)
  return await scope.next()
}

const releaseReceipts = (events: ReadonlyArray<SpawnEvent>) =>
  events.flatMap((event) => (event.kind === 'environment-teardown' ? [event] : []))

/** The records that close a node's cursor slot — exactly one for a released node, none while open. */
const terminalRecords = (events: ReadonlyArray<SpawnEvent>, id: string) =>
  events.filter((event) => event.id === id && closesCursorSlot(event))

const childPayloads = (hookEvents: ReadonlyArray<RuntimeHookEvent>, childId: string) =>
  hookEvents.flatMap((event) =>
    event.target === 'agent.child' &&
    (event.payload as { childId?: string } | undefined)?.childId === childId
      ? [{ stepIndex: event.stepIndex, payload: event.payload as Record<string, unknown> }]
      : [],
  )

const admittedEnvironmentId = (events: ReadonlyArray<SpawnEvent>, id: string) =>
  events.flatMap((event) =>
    event.kind === 'execution-admitted' &&
    event.id === id &&
    event.admission.phase === 'environment'
      ? [event.admission.environmentId]
      : [],
  )[0]

describe('retained environments at root settlement', () => {
  let directory: string
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'retained-release-'))
  })
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it('releases a retained-pending child environment when a run that cannot resume settles', async () => {
    const fleet = retainedProvider(directory)
    const context = createInMemoryRunContext()
    const hookEvents: RuntimeHookEvent[] = []
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const settled = await spawnAndAwait(
            scope,
            retainedWorker(providerAsExecutor(fleet.provider())),
          )
          expect(settled?.kind).toBe('down')
          live = settled
          // The retained execution was admitted and its result read lost: the environment is
          // alive at this point, exactly as the barrier used to leave it.
          expect(fleet.environments()).toHaveLength(1)
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'release',
        budget: { maxIterations: 2, maxTokens: 20 },
        hooks: {
          onEvent: (event) => {
            hookEvents.push(event)
          },
        },
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    // The provider no longer holds the environment, and the run no longer names a leak.
    expect(fleet.environments()).toEqual([])
    expect(result.teardownUnconfirmed).toBeUndefined()

    const events = (await context.journal.loadTree('release')) ?? []
    const environmentId = admittedEnvironmentId(events, 'release:s0')
    expect(environmentId).toMatch(/^environment-runtime:release:s0$/)
    // One receipt per environment, carrying the provider's own id — the id a fleet listing shows.
    expect(releaseReceipts(events)).toEqual([
      {
        kind: 'environment-teardown',
        id: 'release:s0',
        provider: 'durable-test',
        environmentId,
        destroyed: true,
        detail: expect.stringMatching(
          /^native execution retained-execution-[a-f0-9]+ stopped at (\S+); usage unknown: killed at \1$/,
        ),
        seq: 0,
        at: expect.any(String),
      },
    ])
    expect(events.some((event) => event.kind === 'teardown-unconfirmed')).toBe(false)

    // The driver's settlement said the slot was open and recoverable, and it carried the
    // transcript receipt the failure path read out of the live box.
    expect(live?.kind).toBe('down')
    if (live?.kind !== 'down') return
    expect(live.retainedExecution).toBe('pending')
    // A lost read on a plain Error is exhibit 4 of #1204: the execution may have run and nothing
    // local can say, so the refusal keeps its name — as a VALUE, not only in the reason text.
    expect(live.retainedPendingCause).toBe('unobservable')
    expect(live.harnessTranscript).toBeDefined()
    expect(live.reason).toContain('reconciliation')
    // The terminal record follows the teardown receipt; the reconciled floor remains superseded.
    const terminal = terminalRecords(events, 'release:s0')
    expect(events.indexOf(terminal[0]!)).toBeGreaterThan(
      events.indexOf(releaseReceipts(events)[0]!),
    )
    expect(events.some((event) => event.kind === 'reconciled' && event.id === 'release:s0')).toBe(
      true,
    )
    // Every reader now agrees: the gap is a floor, not a ceiling; the total is still not a
    // measurement; the yield counts the node as down and released.
    expect(result.spendGaps).toEqual([
      expect.objectContaining({
        id: 'release:s0',
        kind: 'unreported',
        channels: expect.arrayContaining(['tokens', 'usd']),
      }),
    ])
    expect(result.spentTotal.tokensKnown).toBe(false)
    expect(result.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 1,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 1,
      releaseUnconfirmed: 0,
    })
    expect(result.tree.nodes.find((node) => node.id === 'release:s0')).toMatchObject({
      status: 'failed',
      retainedExecution: 'released',
      retainedPendingCause: 'unobservable',
    })
    expect(await replaySpawnTree(context.journal, context.blobs, 'release')).toMatchObject([
      {
        kind: 'down',
        retainedExecution: 'released',
        retainedPendingCause: 'unobservable',
        settledAt: live.settledAt,
        seq: 0,
        harnessTranscript: live.harnessTranscript,
      },
    ])
    expect(
      materializeTreeView(events).nodes.find((node) => node.id === 'release:s0'),
    ).toMatchObject({ retainedExecution: 'released', retainedPendingCause: 'unobservable' })
    // Two `agent.child` events for one node: the settlement (pending, with the driver's metering
    // if any) and the release (released, no metering, the release instant beside the settlement).
    const payloads = childPayloads(hookEvents, 'release:s0')
    expect(payloads.map((entry) => entry.stepIndex)).toEqual([0, 0])
    expect(payloads.map((entry) => entry.payload)).toMatchObject([
      {
        status: 'down',
        retainedExecution: 'pending',
        retainedPendingCause: 'unobservable',
        settledAt: live.settledAt,
      },
      {
        status: 'down',
        retainedExecution: 'released',
        retainedPendingCause: 'unobservable',
        releasedAt: expect.any(Number),
        settledAt: live.settledAt,
      },
    ])
    expect(payloads[1]?.payload).not.toHaveProperty('metered')
  })

  it('names an event bound to another run a provider contract violation, on the live stream', async () => {
    const fleet = retainedProvider(directory)
    fleet.state.foreignEvent = true
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'foreign', budget: { maxIterations: 4, maxTokens: 4000 } },
    )
    expect(result.kind).toBe('winner')
    expect(live?.kind).toBe('down')
    if (live?.kind !== 'down') return
    expect(live.retainedExecution).toBe('pending')
    expect(live.retainedPendingCause).toBe('provider-contract')
    expect(live.reason).toMatch(
      /response violated its contract; original execution remains unresolved/u,
    )
    expect(live.reason).toContain('provider returned an event for another retained run')
    const events = (await context.journal.loadTree('foreign')) ?? []
    expect(terminalRecords(events, 'foreign:s0')).toMatchObject([
      { retainedExecution: 'released', retainedPendingCause: 'provider-contract' },
    ])
  })

  it('names a lost transport as such on every surface, never as the safety refusal', async () => {
    // Exhibit 2 of #1204: the gateway answered the result read with an HTML 502. The Sandbox
    // SDK throws ServerError{status: 502}; the runtime wraps the failed read; the classifier
    // looks through the wrapper. Nothing needs reconciling; the transport failed. The
    // executor allows no wait: by default a run without a deadline would read on for a day.
    const fleet = retainedProvider(directory)
    fleet.state.resultError = () =>
      Object.assign(new Error('<!DOCTYPE html> tangle.tools | 502: Bad gateway'), {
        name: 'ServerError',
        code: 'SERVER_ERROR',
        status: 502,
      })
    const context = createInMemoryRunContext()
    const hookEvents: RuntimeHookEvent[] = []
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(
            scope,
            retainedWorker(providerAsExecutor(fleet.provider(), { capacityRetryWindowMs: 0 })),
          )
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'contract',
        budget: { maxIterations: 4, maxTokens: 4000 },
        retainedAtSettlement: 'release',
        hooks: { onEvent: (event) => void hookEvents.push(event) },
      },
    )
    expect(result.kind).toBe('winner')
    expect(live?.kind).toBe('down')
    if (live?.kind !== 'down') return
    expect(live.retainedExecution).toBe('pending')
    expect(live.retainedPendingCause).toBe('transport')
    expect(live.reason).toMatch(/lost its transport; status in doubt/u)
    expect(live.reason).not.toMatch(/requires reconciliation/u)
    const events = (await context.journal.loadTree('contract')) ?? []
    expect(events.find((event) => event.kind === 'reconciled')).toMatchObject({
      retainedPendingCause: 'transport',
    })
    expect(terminalRecords(events, 'contract:s0')).toMatchObject([
      { retainedExecution: 'released', retainedPendingCause: 'transport' },
    ])
    expect(result.tree.nodes.find((node) => node.id === 'contract:s0')).toMatchObject({
      retainedPendingCause: 'transport',
    })
    expect(await replaySpawnTree(context.journal, context.blobs, 'contract')).toMatchObject([
      { retainedExecution: 'released', retainedPendingCause: 'transport' },
    ])
    expect(childPayloads(hookEvents, 'contract:s0').map((entry) => entry.payload)).toMatchObject([
      { retainedExecution: 'pending', retainedPendingCause: 'transport' },
      { retainedExecution: 'released', retainedPendingCause: 'transport' },
    ])
    // The released bucket counts it the same either way: the cause says what to do, not whether
    // the fleet lost the child.
    expect(result.fleetYield.releasedUnrecovered).toBe(1)
  })

  it('rides a planned host-agent restart: the same execution resumes and settles once', async () => {
    // Canary o, 2026-11-09T06:22:33Z: a release roll restarted eu1's host agent for ~18 s, Sandbox
    // answered 503 HOST_AGENT_RESTARTING, and the root died "lost its transport; status in doubt".
    const fleet = retainedProvider(directory)
    const restarting = () =>
      Object.assign(new Error('The sandbox host is restarting its agent; retry shortly.'), {
        name: 'ServerError',
        code: 'HOST_AGENT_RESTARTING',
        status: 503,
        retryAfterMs: 1_000,
      })
    fleet.state.dispatchError = () => {
      fleet.state.dispatchError = undefined
      return restarting()
    }
    fleet.state.resultError = () => {
      fleet.state.resultLost = false
      return restarting()
    }
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'restart', budget: { maxIterations: 4, maxTokens: 4000 } },
    )
    expect(result.kind).toBe('winner')
    expect(live?.kind, JSON.stringify(live)).toBe('done')
    // The refused dispatch was resent under the intent's execution id, and admitted once.
    const admissions = ((await context.journal.loadTree('restart')) ?? []).flatMap((event) =>
      event.kind === 'execution-admitted' && event.id === 'restart:s0' ? [event.admission] : [],
    )
    expect(admissions.filter((admission) => admission.phase === 'dispatched')).toHaveLength(1)
    const ids = admissions.flatMap((a) =>
      'controlRef' in a ? [a.controlRef.executionId] : 'executionId' in a ? [a.executionId] : [],
    )
    expect(new Set(ids).size).toBe(1)
  }, 30_000)

  it('waits out a retained 429 rate limit and settles the same execution (#2787)', async () => {
    // Factory GLM runs 2026-11-24: observation failed with Rate limit reached / 429 and settled
    // RETAINED_RESULT_READ_FAILED instead of pausing. A non-rate-limit lost read still settles down.
    const fleet = retainedProvider(directory)
    let rateLimitedReads = 0
    const rateLimited = () =>
      Object.assign(new Error('cli-bridge: opencode: Rate limit reached for requests'), {
        name: 'ServerError',
        code: 'provider_rate_limit',
        status: 429,
        retryAfterMs: 50,
      })
    fleet.state.resultError = () => {
      rateLimitedReads += 1
      if (rateLimitedReads >= 2) fleet.state.resultLost = false
      return rateLimited()
    }
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(
            scope,
            retainedWorker(providerAsExecutor(fleet.provider(), { capacityRetryWindowMs: 30_000 })),
          )
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'rate-limit', budget: { maxIterations: 4, maxTokens: 4000 } },
    )
    expect(result.kind).toBe('winner')
    expect(live?.kind, JSON.stringify(live)).toBe('done')
    expect(rateLimitedReads).toBeGreaterThanOrEqual(2)
    expect(live).not.toMatchObject({ kind: 'down' })
  }, 30_000)

  it('still settles a non-rate-limit retained result loss as unobservable (#2787)', async () => {
    const fleet = retainedProvider(directory)
    fleet.state.resultError = () =>
      Object.assign(new Error('exact result disappeared'), {
        name: 'NotFoundError',
        code: 'NOT_FOUND',
        status: 404,
      })
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'lost-result', budget: { maxIterations: 4, maxTokens: 4000 } },
    )
    // The root's act returns 'finished' whatever the child did, so the root wins; the contract is
    // the child's settlement, as in the barrier test above.
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(live?.kind).toBe('down')
    // The provider answered that the result is gone, so there is no outage to wait out.
    expect(live && 'retainedPendingCause' in live ? live.retainedPendingCause : undefined).toBe(
      'unobservable',
    )
  }, 30_000)

  it.each([
    {
      name: 'a named platform refusal settles refused before it ran, owned by the platform',
      code: 'HUB_CREDENTIAL_REFRESH_FAILED',
      traceId: '1ab213af4c4a4011ae255e6f60bd4830',
      cause: 'request-rejected',
      failure: { code: 'request-rejected', owner: 'platform' },
    },
    {
      name: 'any other 503 stays a lost transport, in doubt',
      code: 'SERVER_ERROR',
      traceId: '0'.repeat(32),
      cause: 'transport',
      failure: { code: 'transport', owner: 'platform' },
    },
  ] as const)('$name, keeping the provider code, status and retry-after', async (scenario) => {
    // Run 002f69d5: the orchestrator refused the dispatch before forwarding it (HTTP 503,
    // HUB_CREDENTIAL_REFRESH_FAILED). The Sandbox SDK and the provider keep code, status and
    // retry-after as typed fields; the settled child and the result tree must keep them too.
    const fleet = retainedProvider(directory)
    fleet.state.dispatchError = () =>
      Object.assign(new Error('HTTP 503: Sandbox Hub credential is temporarily unavailable.'), {
        name: 'ServerError',
        code: scenario.code,
        traceId: scenario.traceId,
        status: 503,
        retryAfterMs: 5_000,
      })
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'refused',
        budget: { maxIterations: 4, maxTokens: 4000 },
        retainedAtSettlement: 'release',
      },
    )
    expect(live?.kind).toBe('down')
    if (live?.kind !== 'down') return
    expect(live.retainedPendingCause).toBe(scenario.cause)
    // Refused before it ran: nothing was dispatched, so the run's tokens are a known zero, not an
    // unknown attempt (Discovery canary-continuity-20261121a: HTTP 402 at admission, settled
    // `tokens.status: unknown, unknownAttempts: 1`). A lost transport stays in doubt.
    if (scenario.cause === 'request-rejected') {
      expect(result.spentTotal.tokensKnown).not.toBe(false)
      expect(result.spentTotal.tokens).toMatchObject({ input: 0, output: 0 })
    }
    const expected = {
      ...scenario.failure,
      providerCode: scenario.code,
      providerStatus: 503,
      retryAfterMs: 5_000,
    }
    const treeFailure = result.tree.nodes.find((node) => node.id === 'refused:s0')?.failure
    for (const failure of [live.failure, treeFailure]) {
      expect(failure).toMatchObject(expected)
      if (scenario.code === 'SERVER_ERROR') expect(failure).not.toHaveProperty('providerTraceId')
      else expect(failure?.providerTraceId).toBe(scenario.traceId)
    }
  })

  it('does not trip an armed intensity breaker with the released record', async () => {
    // The released record is the driver's earlier down re-stated after the join barrier. Counting
    // it would abort a run that has already settled and reclassify a delivered winner.
    const fleet = retainedProvider(directory)
    const context = createInMemoryRunContext()
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'breaker',
        budget: { maxIterations: 2, maxTokens: 20 },
        maxRestarts: 0,
        withinMs: 60_000,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    const events = (await context.journal.loadTree('breaker')) ?? []
    expect(terminalRecords(events, 'breaker:s0')).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'released' },
    ])
    expect(result.fleetYield.releasedUnrecovered).toBe(1)
  })

  it('carries the overspend the pool committed onto the released record', async () => {
    // The retained reconcile returned a violation the pool committed (free tokens went negative).
    // The open-slot surfaces withhold it because the floor is not the execution's final spend —
    // but when the run releases the node, the floor IS its final charge, and a terminal record
    // that said 'within reservation' would disagree with the ledger.
    let released = false
    const executor: Executor<unknown> = {
      runtime: 'router',
      execute(): AsyncIterable<{ kind: 'tokens'; input: number; output: number }> {
        return (async function* () {
          yield { kind: 'tokens' as const, input: 900_000, output: 0 }
          throw new RetainedExecutionPendingError(new Error('provider still running'))
        })()
      },
      teardown: async () =>
        released ? { destroyed: true } : { destroyed: false, detail: 'retained' },
      releaseRetained: async () => {
        released = true
        return [{ provider: 'test', environmentId: 'environment-1', destroyed: true }]
      },
      resultArtifact: () => {
        throw new Error('retained executor has no result')
      },
    }
    const overspending: Agent<unknown, unknown> = Object.assign(
      { name: 'overspending', act: async () => 'unused' },
      { executorSpec: { profile: testAgentProfile('overspending'), harness: null, executor } },
    )
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect(
            scope.spawn(overspending, 'task', {
              label: 'overspending',
              budget: { maxIterations: 4, maxTokens: 800_000 },
            }).ok,
          ).toBe(true)
          live = await scope.next()
          // Withheld while the slot is open, exactly as before.
          expect(live).toMatchObject({ kind: 'down', retainedExecution: 'pending' })
          expect(live).not.toHaveProperty('budgetViolation')
          expect(scope.view.nodes[0]).not.toHaveProperty('budgetViolation')
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'overspent', budget: { maxIterations: 100, maxTokens: 2_000_000 } },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    const violation = { overspent: [{ channel: 'tokens', reserved: 800_000, spent: 900_000 }] }
    const events = (await context.journal.loadTree('overspent')) ?? []
    expect(terminalRecords(events, 'overspent:s0')).toMatchObject([
      {
        kind: 'settled',
        status: 'down',
        retainedExecution: 'released',
        spent: { tokens: { input: 900_000, output: 0 }, tokensKnown: false },
        budgetViolation: violation,
      },
    ])
    expect(result.tree.nodes.find((node) => node.id === 'overspent:s0')).toMatchObject({
      retainedExecution: 'released',
      budgetViolation: violation,
    })
    expect(await replaySpawnTree(context.journal, context.blobs, 'overspent')).toMatchObject([
      { kind: 'down', retainedExecution: 'released', budgetViolation: violation },
    ])
  })

  it('closes the slot unconfirmed when the executor cannot confirm teardown after a destroyed receipt', async () => {
    // A refused release in its second form: the provider destroyed the environment, but the
    // executor's own teardown probe fails afterwards. The run cannot prove the environment is gone
    // from the executor's side, so this is not a release; the settlement is final all the same, so
    // the slot closes marked `release-unconfirmed` and the node stays named as unconfirmed.
    const fleet = retainedProvider(directory)
    const context = createInMemoryRunContext()
    const factory = providerAsExecutor(fleet.provider())
    const probeFailsAfterRelease: ExecutorFactory<unknown> = (spec, ctx) => {
      const executor = factory(spec, ctx)
      let releasedOnce = false
      return {
        ...executor,
        teardown: async (grace) => {
          if (releasedOnce) throw new Error('teardown probe failed after release')
          return executor.teardown(grace)
        },
        releaseRetained: async (signal) => {
          const receipts = await executor.releaseRetained!(signal)
          releasedOnce = true
          return receipts
        },
      }
    }
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          await spawnAndAwait(scope, retainedWorker(probeFailsAfterRelease))
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'unconfirmed',
        budget: { maxIterations: 2, maxTokens: 20 },
        // One release, as the assertions below read it.
        teardownConfirmMs: 0,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(fleet.environments()).toEqual([])
    expect(result.teardownUnconfirmed?.map((node) => node.id)).toEqual(['unconfirmed:s0'])
    const events = (await context.journal.loadTree('unconfirmed')) ?? []
    expect(releaseReceipts(events)).toMatchObject([{ id: 'unconfirmed:s0', destroyed: true }])
    expect(terminalRecords(events, 'unconfirmed:s0')).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'release-unconfirmed', seq: 0 },
    ])
    // The record comes after the leak is named, so a reader of either order sees both facts.
    expect(events.findIndex((event) => event.kind === 'teardown-unconfirmed')).toBeLessThan(
      events.indexOf(terminalRecords(events, 'unconfirmed:s0')[0]!),
    )
    expect(result.tree.nodes.find((node) => node.id === 'unconfirmed:s0')).toMatchObject({
      retainedExecution: 'release-unconfirmed',
    })
    expect(
      materializeTreeView(events).nodes.find((node) => node.id === 'unconfirmed:s0'),
    ).toMatchObject({ retainedExecution: 'release-unconfirmed' })
    // A floor, as for a released node, never the reservation ceiling of a never-settled one.
    expect(result.spendGaps).toEqual([expect.objectContaining({ kind: 'unreported' })])
    expect(result.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 1,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 0,
      releaseUnconfirmed: 1,
    })
  })

  it('closes the slot on an aborted run that declares release, so a later resume recovers nothing', async () => {
    // The sweep has no abort guard: under an explicit `'release'` a cancelled run still releases
    // and closes the slot. A resume that then arrives finds the node terminal and never attempts
    // recovery against an environment that no longer exists.
    const fleet = retainedProvider(directory)
    const runDirectory = join(directory, 'run')
    const common = {
      runId: 'abort-release',
      budget: { maxIterations: 2, maxTokens: 20 },
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
    } satisfies Partial<SupervisorOpts>
    const root: Agent<unknown, unknown> = {
      name: 'root',
      async act(_task, scope) {
        if (scope.resume === undefined) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        }
        expect(scope.view.inFlight).toBe(0)
        return 'resumed'
      },
    }
    const abort = new AbortController()
    fleet.state.observe = async (signal) => {
      abort.abort(new Error('operator stopped the run'))
      await new Promise<never>((_resolve, reject) => {
        const fail = () => reject(signal?.reason ?? new Error('observation aborted'))
        if (signal === undefined || signal.aborted) fail()
        else signal.addEventListener('abort', fail, { once: true })
      })
    }
    const aborted = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...createFileRunContext(runDirectory),
      ...common,
      signal: abort.signal,
      retainedAtSettlement: 'release',
    })
    expect(aborted.kind).toBe('no-winner')
    expect(fleet.environments()).toEqual([])
    expect(fleet.state.destroys).toBe(1)
    const abortedEvents =
      (await createFileRunContext(runDirectory).journal.loadTree('abort-release')) ?? []
    expect(releaseReceipts(abortedEvents)).toMatchObject([
      { id: 'abort-release:s0', destroyed: true },
    ])
    // The caller's abort is a cancellation, so the child settled `cancelled` — and the released
    // record keeps that kind and its source, exactly as the driver's settlement had them.
    expect(terminalRecords(abortedEvents, 'abort-release:s0')).toMatchObject([
      { kind: 'cancelled', source: 'signal', retainedExecution: 'released' },
    ])
    expect(aborted.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 0,
      cancelled: 1,
      neverSettled: 0,
      releasedUnrecovered: 1,
      releaseUnconfirmed: 0,
    })

    fleet.state.observe = undefined
    fleet.state.resultLost = false
    const restarted = createFileRunContext(runDirectory)
    const resumed = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...restarted,
      ...common,
      resume: true,
      recoverExecutor: providerAsExecutor(fleet.provider()),
    })
    expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
    if (resumed.kind !== 'winner') return
    expect(resumed.out).toBe('resumed')
    expect(fleet.state.destroys).toBe(1)
    expect(
      await replaySpawnTree(restarted.journal, restarted.blobs, 'abort-release'),
    ).toMatchObject([{ kind: 'down', retainedExecution: 'released' }])
    expect(resumed.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 0,
      cancelled: 1,
      neverSettled: 0,
      releasedUnrecovered: 1,
      releaseUnconfirmed: 0,
    })
  })

  it('keeps the environment of a durable run its caller interrupts, and the resume recovers it', async () => {
    const fleet = retainedProvider(directory)
    const runDirectory = join(directory, 'run')
    const common = {
      runId: 'interrupt',
      budget: { maxIterations: 2, maxTokens: 20 },
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
    } satisfies Partial<SupervisorOpts>
    const root: Agent<unknown, unknown> = {
      name: 'root',
      async act(_task, scope) {
        if (scope.resume === undefined) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        }
        // The resumed process adopts the retained child before the root acts.
        expect(scope.view.inFlight).toBe(1)
        const settled = await scope.next()
        return settled?.kind === 'done' ? 'recovered' : 'lost'
      },
    }

    // The operator stops the run while the child is observing its retained execution.
    const abort = new AbortController()
    fleet.state.observe = async (signal) => {
      abort.abort(new Error('operator stopped the run'))
      await new Promise<never>((_resolve, reject) => {
        const fail = () => reject(signal?.reason ?? new Error('observation aborted'))
        if (signal === undefined || signal.aborted) fail()
        else signal.addEventListener('abort', fail, { once: true })
      })
    }
    const interrupted = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...createFileRunContext(runDirectory),
      ...common,
      signal: abort.signal,
    })
    expect(interrupted.kind).toBe('no-winner')
    if (interrupted.kind !== 'no-winner') return
    expect(interrupted.reason).toBe('cancelled')
    // Nothing was released: the run is durable (`resume: true`), so the default policy keeps the
    // environment for the resume below, and the barrier names the node as unconfirmed.
    expect(fleet.environments()).toHaveLength(1)
    expect(interrupted.teardownUnconfirmed?.map((node) => node.id)).toEqual(['interrupt:s0'])
    // The environment is kept for the resume below: named as kept, never as one a sweeper deletes.
    const [keptNode] = interrupted.teardownUnconfirmed ?? []
    expect(keptNode).not.toHaveProperty('environments')
    expect(keptNode?.kept).toMatchObject([
      { environmentId: fleet.environments()[0], keptFor: 'resume' },
    ])
    const interruptedEvents =
      (await createFileRunContext(runDirectory).journal.loadTree('interrupt')) ?? []
    expect(releaseReceipts(interruptedEvents)).toEqual([])
    const keptRecord = interruptedEvents.find((event) => event.kind === 'teardown-unconfirmed')
    expect(keptRecord).not.toHaveProperty('environments')
    expect(keptRecord).toMatchObject({ kept: [{ keptFor: 'resume' }] })
    // `resume: true` defaults to `keep`, so the sweep never runs: the slot is still open, and
    // the yield names the node never-settled, not released.
    expect(terminalRecords(interruptedEvents, 'interrupt:s0')).toEqual([])
    expect(interrupted.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 0,
      cancelled: 0,
      neverSettled: 1,
      releasedUnrecovered: 0,
      releaseUnconfirmed: 0,
    })

    // A later process resumes the run and the provider delivers the retained result.
    fleet.state.observe = undefined
    fleet.state.resultLost = false
    const restarted = createFileRunContext(runDirectory)
    const resumed = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...restarted,
      ...common,
      resume: true,
      recoverExecutor: providerAsExecutor(fleet.provider()),
    })
    expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
    if (resumed.kind !== 'winner') return
    expect(resumed.out).toBe('recovered')
    // The recovered execution settled on the ordinary path, which destroys its environment
    // itself; the settlement sweep found nothing left to release.
    expect(fleet.environments()).toEqual([])
    expect(resumed.teardownUnconfirmed).toBeUndefined()
    const resumedEvents = (await restarted.journal.loadTree('interrupt')) ?? []
    expect(releaseReceipts(resumedEvents)).toEqual([])
    const recovered = resumedEvents.find(
      (event) => event.kind === 'settled' && event.id === 'interrupt:s0' && event.status === 'done',
    )
    expect(recovered).toBeDefined()
    // A recovered settlement is an ordinary one: no marker, and the yield counts it as done.
    expect(recovered).not.toHaveProperty('retainedExecution')
    expect(resumed.fleetYield).toEqual({
      spawned: 1,
      done: 1,
      down: 0,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 0,
      releaseUnconfirmed: 0,
    })
  })

  it('releases on a durable run whose caller declares the settlement final', async () => {
    // The kernel half of `supervisePursuit`: a durable run directory whose settle record refuses
    // re-entry, so the caller declares the settlement final and the default `keep` does not apply.
    const fleet = retainedProvider(directory)
    const context = createFileRunContext(join(directory, 'run'))
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'final',
        budget: { maxIterations: 2, maxTokens: 20 },
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'root' }),
          taskDigest: canonicalCandidateDigest('task'),
        },
        retainedAtSettlement: 'release',
      },
    )
    expect(context.resume).toBe(true)
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(fleet.environments()).toEqual([])
    expect(result.teardownUnconfirmed).toBeUndefined()
    const events = (await context.journal.loadTree('final')) ?? []
    expect(releaseReceipts(events)).toMatchObject([
      {
        id: 'final:s0',
        environmentId: admittedEnvironmentId(events, 'final:s0'),
        destroyed: true,
      },
    ])
    expect(terminalRecords(events, 'final:s0')).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'released', seq: 0 },
    ])
    expect(result.fleetYield.releasedUnrecovered).toBe(1)
    expect(result.fleetYield.neverSettled).toBe(0)
  })

  it('receipts a release the provider refuses as a typed failure and keeps naming the node', async () => {
    const fleet = retainedProvider(directory)
    fleet.state.destroyFailure = new Error('409 Conflict: environment is still stopping')
    const context = createInMemoryRunContext()
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'refused',
        budget: { maxIterations: 2, maxTokens: 20 },
        // One release, as the assertions below read it; the retry has its own test.
        teardownConfirmMs: 0,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    // The attempt was made once, refused, and the environment is still held.
    expect(fleet.state.destroys).toBe(1)
    expect(fleet.environments()).toHaveLength(1)
    expect(result.teardownUnconfirmed?.map((node) => node.id)).toEqual(['refused:s0'])

    const events = (await context.journal.loadTree('refused')) ?? []
    expect(releaseReceipts(events)).toMatchObject([
      {
        id: 'refused:s0',
        provider: 'durable-test',
        environmentId: admittedEnvironmentId(events, 'refused:s0'),
        destroyed: false,
        detail: expect.stringContaining('409 Conflict: environment is still stopping'),
      },
    ])
    // Both records name the leak: the receipt says which environment and why, the barrier's
    // record says which node.
    expect(
      events.some((event) => event.kind === 'teardown-unconfirmed' && event.id === 'refused:s0'),
    ).toBe(true)
    // The environment may still exist, and the receipt and the barrier's record say so. The run
    // is final all the same, so the slot closes with the settlement the driver received, marked
    // `release-unconfirmed` rather than `released`: the gap is the floor the pool committed.
    expect(terminalRecords(events, 'refused:s0')).toMatchObject([
      {
        kind: 'settled',
        status: 'down',
        retainedExecution: 'release-unconfirmed',
        retainedPendingCause: 'unobservable',
        seq: 0,
      },
    ])
    expect(events.some((event) => event.kind === 'reconciled' && event.id === 'refused:s0')).toBe(
      true,
    )
    expect(result.spendGaps).toEqual([
      expect.objectContaining({ id: 'refused:s0', kind: 'unreported' }),
    ])
    expect(result.tree.nodes.find((node) => node.id === 'refused:s0')).toMatchObject({
      status: 'failed',
      retainedExecution: 'release-unconfirmed',
    })
    expect(result.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 1,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 0,
      releaseUnconfirmed: 1,
    })
  })

  it('counts a close answer that comes after the release stopped waiting for it', async () => {
    // The provider still works on the close when the release runs out of time, then says that an
    // agent may still be running. The environment is no longer found after that, which proves
    // nothing about the agent.
    const fleet = retainedProvider(directory)
    let answerLate!: () => void
    const late = new Promise<void>((resolve) => {
      answerLate = resolve
    })
    let closes = 0
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      destroy: async () => {
        closes += 1
        if (closes > 1) throw new Error('HTTP 404: environment not found')
        await late
        await environment.destroy!()
        return { agentMayStillBeRunning: [{ runId: 'run-7' }] } as never
      },
    })
    const base = fleet.provider()
    const factory = providerAsExecutor({
      ...base,
      create: async (input) => wrap(await base.create(input)),
      get: async (id) => {
        const environment = await base.get!(id)
        return environment ? wrap(environment) : null
      },
    })
    let executor: Executor<unknown> | undefined
    let first: unknown
    let second: unknown
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const worker = retainedWorker((spec, ctx) => {
            executor = factory(spec, ctx)
            return executor
          })
          await spawnAndAwait(scope, worker)
          const wait = new AbortController()
          const cut = executor!.releaseRetained!(wait.signal)
          await vi.waitFor(() => expect(closes).toBe(1))
          wait.abort(new Error('the release ran out of time'))
          first = await cut
          answerLate()
          await vi.waitFor(() => expect(fleet.environments()).toEqual([]))
          await new Promise((resolve) => setImmediate(resolve))
          second = await executor!.releaseRetained!(new AbortController().signal)
          return 'finished'
        },
      },
      'task',
      {
        ...createInMemoryRunContext(),
        runId: 'late-answer',
        budget: { maxIterations: 2, maxTokens: 20 },
        teardownConfirmMs: 0,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(first).toMatchObject([{ destroyed: false }])
    expect(second).toMatchObject([
      { destroyed: false, detail: expect.stringMatching(/run-7.*it may still be running/) },
    ])
    expect(result.teardownUnconfirmed?.map((node) => node.id)).toEqual(['late-answer:s0'])
  })

  it('closes the slot of a retained child whose create never answered, naming no environment', async () => {
    // The commonest never-settled child on the Discovery fleet of 2026-09-23/24: the platform
    // took the create, the answer was lost to a timeout, and the admission never named an
    // environment. The release has nothing to name, so it can never confirm anything, and the
    // slot used to stay open for the life of every reader (#1301). The settlement is final, so it
    // closes marked `release-unconfirmed`; the environment the platform made is a sweeper's.
    const fleet = retainedProvider(directory)
    const base = fleet.provider()
    const answerLost: AgentEnvironmentProvider = {
      ...base,
      create: async (input) => {
        await base.create(input)
        throw Object.assign(new Error('HTTP 504: Sandbox create deadline exceeded'), {
          name: 'TimeoutError',
        })
      },
    }
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | null = null
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(scope, retainedWorker(providerAsExecutor(answerLost)))
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'create-lost',
        budget: { maxIterations: 2, maxTokens: 20 },
        teardownConfirmMs: 0,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(live).toMatchObject({ kind: 'down', retainedExecution: 'pending' })
    // The platform holds an environment Runtime never learned the id of.
    expect(fleet.environments()).toHaveLength(1)
    const events = (await context.journal.loadTree('create-lost')) ?? []
    expect(releaseReceipts(events)).toEqual([])
    expect(
      events.find(
        (event) => event.kind === 'teardown-unconfirmed' && event.id === 'create-lost:s0',
      ),
    ).toBeDefined()
    expect(terminalRecords(events, 'create-lost:s0')).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'release-unconfirmed', seq: 0 },
    ])
    expect(result.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 1,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 0,
      releaseUnconfirmed: 1,
    })
  })

  it('reads at release a session the failure path could not reach, and records it', async () => {
    // Measured on the Discovery fleet of 2026-09-23/24: 105 of the 150 dispatched children whose
    // slot never closed carry `enumeration-failed`, a session read while the box was out of reach.
    // The release is the last moment the box exists, so it reads the session once more.
    const fleet = retainedProvider(directory)
    fleet.state.session = {
      path: '/home/agent/.local/share/opencode/storage/session/ses_child.json',
      content: '{"id":"ses_child","parts":["re-scored the arms from raw generations"]}',
      reachable: false,
    }
    const context = createInMemoryRunContext()
    let live: Settled<unknown> | null = null
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          live = await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          // The transport comes back before the run settles.
          fleet.state.session!.reachable = true
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'late-read', budget: { maxIterations: 2, maxTokens: 20 } },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(live).toMatchObject({
      kind: 'down',
      retainedExecution: 'pending',
      harnessTranscript: { status: 'unavailable', reason: 'enumeration-failed' },
    })
    expect(fleet.environments()).toEqual([])
    const events = (await context.journal.loadTree('late-read')) ?? []
    const [closed] = terminalRecords(events, 'late-read:s0')
    expect(closed).toMatchObject({
      retainedExecution: 'released',
      harnessTranscript: { status: 'available', harness: 'opencode', fileCount: 1 },
    })
    const artifact = await harnessTranscriptArtifact(closed!.harnessTranscript!, context.blobs)
    expect(artifact?.files).toMatchObject([
      { path: fleet.state.session!.path, content: fleet.state.session!.content },
    ])
    // The floor still stands in for the settlement a resume would read: only the closing record
    // carries the later session.
    expect(
      events.find((event) => event.kind === 'reconciled' && event.id === 'late-read:s0'),
    ).toMatchObject({ harnessTranscript: { status: 'unavailable', reason: 'enumeration-failed' } })
  })

  it('releases a refused environment again until the provider destroys it', async () => {
    // A refusal like the one above is usually transient: the environment was still stopping.
    // Settlement asks again with backoff, so the provider's third answer is the one that counts.
    const fleet = retainedProvider(directory)
    const refusal = new Error('409 Conflict: environment is still stopping')
    Object.defineProperty(fleet.state, 'destroyFailure', {
      get: () => (fleet.state.destroys <= 2 ? refusal : undefined),
    })
    const context = createInMemoryRunContext()
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'retried',
        budget: { maxIterations: 2, maxTokens: 20 },
        teardownConfirmMs: 3_000,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(fleet.state.destroys).toBe(3)
    expect(fleet.environments()).toEqual([])
    expect(result.teardownUnconfirmed).toBeUndefined()

    const events = (await context.journal.loadTree('retried')) ?? []
    // Every release is receipted; the last receipt names the environment the provider destroyed.
    expect(releaseReceipts(events).map((receipt) => receipt.destroyed)).toEqual([
      false,
      false,
      true,
    ])
    // The released environment closes the slot once, and nothing is named as a leak.
    expect(terminalRecords(events, 'retried:s0')).toHaveLength(1)
    expect(events.some((event) => event.kind === 'teardown-unconfirmed')).toBe(false)
    expect(result.fleetYield).toMatchObject({ neverSettled: 0, releasedUnrecovered: 1 })
  })

  it("releases a nested manager's retained children when the manager finishes, before the run settles", async () => {
    const fleet = retainedProvider(directory)
    const context = createInMemoryRunContext({ withDriver: true })
    const manager = driverChild(
      testAgentProfile('manager'),
      {
        name: 'manager',
        async act(_task, scope) {
          const settled = await spawnAndAwait(
            scope,
            retainedWorker(providerAsExecutor(fleet.provider())),
          )
          expect(settled?.kind).toBe('down')
          return 'finalized manager'
        },
      },
      context.journal,
    )
    let releasedWhileRootLive: string[] | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect(
            scope.spawn(manager, 'manage', { budget: { maxIterations: 2, maxTokens: 20 } }).ok,
          ).toBe(true)
          const settled = await scope.next()
          expect(settled?.kind === 'done' || settled?.kind === 'down').toBe(true)
          // The grandchild's retained execution releases now, while the root still acts — not at
          // settlement (Discovery magnetar-rust-sandbox-20261031b, Runtime 3.0.5: released workers kept sandboxes until the host hit capacity).
          await expect.poll(() => fleet.environments(), { interval: 20 }).toEqual([])
          releasedWhileRootLive = releaseReceipts(
            (await context.journal.loadTree('root/root:s0')) ?? [],
          ).map((event) => event.id)
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'root', budget: { maxIterations: 4, maxTokens: 100 } },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(releasedWhileRootLive).toEqual(['root:s0:s0'])
    expect(fleet.environments()).toEqual([])
    // The manager's own teardown now answers destroyed, so the root names no leak at all.
    expect(result.teardownUnconfirmed).toBeUndefined()
    const nested = (await context.journal.loadTree('root/root:s0')) ?? []
    expect(releaseReceipts(nested)).toMatchObject([
      {
        id: 'root:s0:s0',
        provider: 'durable-test',
        environmentId: admittedEnvironmentId(nested, 'root:s0:s0'),
        destroyed: true,
      },
    ])
    // The grandchild's terminal record lands in the nested tree after its receipt; the manager
    // settled normally and keeps its one unmarked record in the root tree.
    const nestedTerminal = terminalRecords(nested, 'root:s0:s0')
    expect(nestedTerminal).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'released' },
    ])
    expect(nested.indexOf(nestedTerminal[0]!)).toBeGreaterThan(
      nested.indexOf(releaseReceipts(nested)[0]!),
    )
    const rootEvents = (await context.journal.loadTree('root')) ?? []
    expect(releaseReceipts(rootEvents)).toEqual([])
    expect(rootEvents.some((event) => event.kind === 'teardown-unconfirmed')).toBe(false)
    const managerTerminal = terminalRecords(rootEvents, 'root:s0')
    expect(managerTerminal).toHaveLength(1)
    expect(managerTerminal[0]).not.toHaveProperty('retainedExecution')
    // Forest scope: the manager and its grandchild both count, the grandchild as released. The
    // manager is `done` when the release confirmed before its teardown answered, `down` otherwise.
    expect(result.fleetYield).toMatchObject({
      spawned: 2,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 1,
      releaseUnconfirmed: 0,
    })
    expect(result.fleetYield.done + result.fleetYield.down).toBe(2)
    // The settled record names the nested grandchild too: tree and spendGaps read the forest (#1189).
    expect(result.tree.nodes.map((node) => node.id).sort()).toEqual(['root:s0', 'root:s0:s0'])
    // The manager settled with its grandchild's floor, so its own total is one too.
    expect(result.spendGaps?.map((gap) => gap.id)).toEqual(['root:s0', 'root:s0:s0'])
  })

  // The provider refuses the first delete. No resume goes back into a manager that finished.
  it.each([
    ['asks again at its end for what a finished manager holds', true, false],
    ['asks again for a finished manager below one that broke off', true, true],
    ['keeps the worker of a manager that broke off', false, false],
  ])('a run that keeps for a resume %s', async (_name, finishes, below) => {
    const fleet = retainedProvider(directory)
    const refusal = new Error('409 Conflict: environment is still stopping')
    Object.defineProperty(fleet.state, 'destroyFailure', {
      get: () => (fleet.state.destroys <= 1 ? refusal : undefined),
    })
    const context = createInMemoryRunContext({ withDriver: true })
    const manager = driverChild(
      testAgentProfile('manager'),
      {
        name: 'manager',
        async act(_task, scope) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          if (!finishes) throw new RetainedExecutionPendingError(new Error('connection lost'))
          return 'led'
        },
      },
      context.journal,
    )
    const managerId = below ? 'root:s0:s0' : 'root:s0'
    const managerTree = below ? `root/root:s0/${managerId}` : `root/${managerId}`
    const receipts = async () =>
      releaseReceipts((await context.journal.loadTree(managerTree)) ?? []).map(
        ({ destroyed }) => destroyed,
      )
    const brokeOff = driverChild(
      testAgentProfile('broke-off'),
      {
        name: 'broke-off',
        async act(_task, scope) {
          const budget = { maxIterations: 2, maxTokens: 20 }
          expect(scope.spawn(manager, 'manage', { budget }).ok).toBe(true)
          expect((await scope.next())?.kind).toBe('done')
          throw new RetainedExecutionPendingError(new Error('connection lost'))
        },
      },
      context.journal,
    )
    const named = (rows: SupervisedResult<unknown>['teardownUnconfirmed']) =>
      rows?.map(({ id, environments, kept }) => ({ id, environments, kept }))
    let whileRootActs: unknown
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const budget = { maxIterations: 3, maxTokens: 40 }
          expect(scope.spawn(below ? brokeOff : manager, 'manage', { budget }).ok).toBe(true)
          expect((await scope.next())?.kind).toBe(finishes && !below ? 'done' : 'down')
          if (finishes) await expect.poll(receipts, { interval: 20 }).toEqual([false])
          if (!below) whileRootActs = named(scope.workerCapacity.unconfirmed)
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'root',
        budget: { maxIterations: 4, maxTokens: 100 },
        retainedAtSettlement: 'keep',
        teardownConfirmMs: 3_000,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    const nested = (await context.journal.loadTree(managerTree)) ?? []
    const environmentId = admittedEnvironmentId(nested, `${managerId}:s0`)
    const machine = { provider: 'durable-test', environmentId }
    const kept = { environments: undefined, kept: [{ ...machine, keptFor: 'resume' }] }
    expect({
      whileRootActs,
      atTheEnd: named(result.teardownUnconfirmed),
      asked: await receipts(),
      machines: fleet.environments(),
    }).toEqual(
      finishes
        ? {
            whileRootActs: below
              ? undefined
              : [{ id: 'root:s0', environments: [machine], kept: undefined }],
            atTheEnd: undefined,
            asked: [false, true],
            machines: [],
          }
        : {
            whileRootActs: [{ id: 'root:s0', ...kept }],
            atTheEnd: [
              { id: 'root:s0', ...kept },
              { id: 'root:s0:s0', ...kept },
            ],
            asked: [],
            machines: [environmentId],
          },
    )
    expect(fleet.state.destroys).toBe(finishes ? 2 : 0)
  })

  // The provider refuses each first delete. The last pass has no time left for another stop.
  it.each([
    ['hangs', true],
    ['is refused', false],
  ])('a run that asks again under keep ends with its window when a delete %s', async (_, hangs) => {
    const fleet = retainedProvider(directory)
    fleet.state.beforeCancel = () => new Promise((resolve) => setTimeout(resolve, 50))
    let letGo!: () => void
    const hanging = new Promise<void>((resolve) => {
      letGo = resolve
    })
    const asked = new Set<string>()
    fleet.state.beforeDestroy = async (environmentId) => {
      if (hangs && asked.has(environmentId)) return await hanging
      asked.add(environmentId)
      throw new Error('409 Conflict: environment is still stopping')
    }
    const context = createInMemoryRunContext({ withDriver: true })
    const profile = testAgentProfile('manager')
    const manager = driverChild(
      profile,
      {
        name: 'manager',
        async act(task, scope) {
          const provider = fleet.provider()
          bindScopeRetainedOwnerProvider(scope, provider)
          await prepareScopeRetainedOwnerTask(scope, task)
          const owner = scopeRetainedOwnerContext(scope)!
          await startRetainedRun({
            provider,
            environment: { profile, idempotencyKey: owner.executionId },
            turn: { prompt: 'manage', turnId: 'manager-turn' },
            identity: { executionId: owner.executionId, sessionId: 'manager-session' },
            journalRoot: directory,
            onAdmission: owner.onAdmission,
          })
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'led'
        },
      },
      context.journal,
    )
    const run = createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const budget = { maxIterations: 2, maxTokens: 20 }
          expect(scope.spawn(manager, 'manage', { budget }).ok).toBe(true)
          expect((await scope.next())?.kind).toBe('done')
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'root',
        budget: { maxIterations: 4, maxTokens: 100 },
        retainedAtSettlement: 'keep',
        teardownConfirmMs: 2_000,
      },
    )
    let timer: NodeJS.Timeout | undefined
    try {
      const ended = await Promise.race([
        run,
        new Promise<'still waiting for a delete'>((resolve) => {
          timer = setTimeout(() => resolve('still waiting for a delete'), 15_000)
        }),
      ])
      if (typeof ended === 'string') throw new Error(ended)
      expect(ended.kind, JSON.stringify(ended)).toBe('winner')
      const rows = ended.teardownUnconfirmed ?? []
      const named = rows.flatMap(({ environments }) => environments ?? [])
      expect(fleet.environments()).toHaveLength(2)
      expect([...new Set(named.map(({ environmentId }) => environmentId))].sort()).toEqual(
        fleet.environments().sort(),
      )
      expect(rows.flatMap(({ kept }) => kept ?? [])).toEqual([])
    } finally {
      clearTimeout(timer)
      letGo()
      await run
    }
  })

  it('closes a local retained-pending manager after confirming its owned descendants', async () => {
    const context = createInMemoryRunContext({ withDriver: true })
    const manager = driverChild(
      testAgentProfile('manager'),
      {
        name: 'manager',
        async act() {
          throw new RetainedExecutionPendingError(
            new Error('manager observation interrupted'),
            'nested-recovery',
          )
        },
      },
      context.journal,
    )
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect(
            scope.spawn(manager, 'manage', { budget: { maxIterations: 2, maxTokens: 20 } }).ok,
          ).toBe(true)
          expect(await scope.next()).toMatchObject({ kind: 'down', retainedExecution: 'pending' })
          return 'finished'
        },
      },
      'task',
      { ...context, runId: 'root', budget: { maxIterations: 4, maxTokens: 100 } },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    const events = (await context.journal.loadTree('root')) ?? []
    const floor = events.find(
      (event): event is Extract<SpawnEvent, { kind: 'reconciled' }> =>
        event.kind === 'reconciled' && event.id === 'root:s0' && event.settledSeq !== undefined,
    )
    expect(floor?.retainedPendingCause).toBe('nested-recovery')
    expect(events.filter((event) => event.kind === 'environment-teardown')).toEqual([])
    expect(terminalRecords(events, 'root:s0')).toMatchObject([
      {
        kind: 'settled',
        status: 'down',
        retainedExecution: 'released',
        retainedPendingCause: 'nested-recovery',
        seq: floor?.settledSeq,
      },
    ])
    expect(result.fleetYield).toMatchObject({
      spawned: 1,
      neverSettled: 0,
      releaseUnconfirmed: 0,
      releasedUnrecovered: 1,
    })
    expect(await replaySpawnTree(context.journal, context.blobs, 'root')).toMatchObject([
      { kind: 'down', retainedExecution: 'released' },
    ])
  })

  it("closes a nested manager's refused grandchild unconfirmed, in the nested tree", async () => {
    const fleet = retainedProvider(directory)
    fleet.state.destroyFailure = new Error('409 Conflict: environment is still stopping')
    const context = createInMemoryRunContext({ withDriver: true })
    const manager = driverChild(
      testAgentProfile('manager'),
      {
        name: 'manager',
        async act(_task, scope) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finalized manager'
        },
      },
      context.journal,
    )
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect(
            scope.spawn(manager, 'manage', { budget: { maxIterations: 2, maxTokens: 20 } }).ok,
          ).toBe(true)
          await scope.next()
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'root',
        budget: { maxIterations: 4, maxTokens: 100 },
        teardownConfirmMs: 0,
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(fleet.environments()).toHaveLength(1)
    const nested = (await context.journal.loadTree('root/root:s0')) ?? []
    // Released when its manager finished, and asked again when the run settled unless that release
    // was still running and the run's joined it; refused every time.
    const receipts = releaseReceipts(nested)
    expect(receipts.length).toBeGreaterThanOrEqual(1)
    expect(receipts.length).toBeLessThanOrEqual(2)
    for (const receipt of receipts)
      expect(receipt).toMatchObject({ id: 'root:s0:s0', destroyed: false })
    // The grandchild closes where its manager's scope journals it, never in the root tree.
    expect(terminalRecords(nested, 'root:s0:s0')).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'release-unconfirmed' },
    ])
    const rootEvents = (await context.journal.loadTree('root')) ?? []
    expect(terminalRecords(rootEvents, 'root:s0:s0')).toEqual([])
    expect(result.fleetYield).toMatchObject({
      spawned: 2,
      neverSettled: 0,
      releasedUnrecovered: 0,
      releaseUnconfirmed: 1,
    })
  })
  it.each([{ recovery: 'in time' }, { recovery: 'past its deadline' }])(
    "releases a cancelled manager's machines after a restart, $recovery",
    async ({ recovery }) => {
      const late = recovery !== 'in time'
      const fleet = retainedProvider(directory)
      const context = createInMemoryRunContext({ withDriver: true })
      // The first process loses the connection to both managers. The second one takes them back, and
      // an operator cancels one there: that manager stays pending. The third one releases it. A
      // manager that is cancelled in the process that started it settles and gives up its machines.
      let start = 1
      const signal = () => {
        let open!: () => void
        const opened = new Promise<void>((resolve) => {
          open = resolve
        })
        return { open, opened }
      }
      const recovered = signal()
      const holderMayEnd = signal()
      const manager = (name: string): Agent<unknown, unknown> =>
        driverChild(
          testAgentProfile(name),
          {
            name,
            async act(_task, scope) {
              if (name === 'holder') {
                if (start < 3) throw new RetainedExecutionPendingError(new Error('connection lost'))
                await holderMayEnd.opened
                return 'held'
              }
              if (start === 1) {
                const worker = retainedWorker(providerAsExecutor(fleet.provider()))
                // This one finishes. Its journal says only that its teardown was confirmed.
                fleet.state.resultLost = false
                const finished = { budget: { maxIterations: 1, maxTokens: 6 } }
                expect(scope.spawn(worker, 'finished task', finished).ok).toBe(true)
                expect((await scope.next())?.kind).toBe('done')
                fleet.state.resultLost = true
                const budget = { maxIterations: 1, maxTokens: 1 }
                expect(scope.spawn(worker, 'child task', { key: 'child', budget }).ok).toBe(true)
                expect((await scope.next())?.kind).toBe('down')
                throw new RetainedExecutionPendingError(new Error('connection lost'))
              }
              let next = await scope.next()
              while (next !== null) next = await scope.next()
              recovered.open()
              return await new Promise<never>(() => {})
            },
          },
          context.journal,
          undefined,
          undefined,
          providerAsExecutor(fleet.provider()),
        )
      const options = {
        ...context,
        runId: 'root',
        budget: { maxIterations: 20, maxTokens: 100 },
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'root' }),
          taskDigest: canonicalCandidateDigest('task'),
        },
      }
      const recoverExecutor = registerRetainedExecutorPreparation(
        () => {
          throw new Error('the root has no workers of its own')
        },
        ({ profile }) => ({
          spec: (manager(profile.name!) as Agent<unknown, unknown> & { executorSpec: AgentSpec })
            .executorSpec,
          factory: driverExecutorFactory,
        }),
      )
      const ends: Array<Settled<unknown> | null> = []
      await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            for (const name of ['holder', 'cancelled']) {
              const spawned = scope.spawn(manager(name), 'manage', {
                key: name,
                budget: {
                  maxIterations: 4,
                  maxTokens: 12,
                  ...(name === 'cancelled' && { deadlineMs: HOUR }),
                },
              })
              if (!spawned.ok) throw new Error(spawned.reason)
              ends.push(await scope.next())
            }
          },
        },
        'task',
        { ...options, retainedAtSettlement: 'keep' },
      )
      start = 2
      await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            await recovered.opened
            scopeNodeReaders.get(scope)?.abort('root:s1', 'cancelled by an operator')
            ends.push(await scope.next(), await scope.next())
          },
        },
        'task',
        { ...options, resume: true, recoverExecutor, retainedAtSettlement: 'keep' },
      )
      // `next()` tells of each manager as it settles, and a restart promises no order for that.
      ends.sort((one, other) => (one?.handle.id ?? '').localeCompare(other?.handle.id ?? ''))
      const pending = ['root:s0', 'root:s0', 'root:s1', 'root:s1'].map((id) => ({
        kind: 'down',
        handle: { id },
        retainedExecution: 'pending',
      }))
      expect(ends, JSON.stringify(ends)).toMatchObject(pending)
      expect(fleet.environments()).toHaveLength(1)
      const [machine] = fleet.environments()

      start = 3
      let ended: () => ReturnType<typeof cancelOutcome> = () => undefined
      const result = await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            ended = () => cancelOutcome(scopeNodeReaders.get(scope)?.ended('root:s1'))
            expect((await scope.next())?.handle.id).toBe('root:s1')
            holderMayEnd.open()
            await scope.next()
            return 'finished'
          },
        },
        'task',
        {
          ...options,
          resume: true,
          recoverExecutor,
          retainedAtSettlement: 'release',
          ...(late && { now: () => Date.now() + 2 * HOUR }),
        },
      )
      expect(result.kind, JSON.stringify(result)).toBe('winner')
      const events = (await context.journal.loadTree('root')) ?? []
      // A manager that never took its workers back knows of no machine. That is no release: the
      // operator's receipt must stay open, and the machine must be named for whoever removes it.
      expect({
        ended: ended(),
        record: terminalRecords(events, 'root:s1').map((event) =>
          'retainedExecution' in event ? event.retainedExecution : undefined,
        ),
        machines: fleet.environments(),
        unconfirmed: result.teardownUnconfirmed?.map(({ id, environments, kept }) => ({
          id,
          environments,
          kept,
        })),
      }).toEqual({
        ended: late ? 'stopping' : 'cancelled',
        record: [late ? 'release-unconfirmed' : 'released'],
        machines: late ? [machine] : [],
        unconfirmed: late
          ? [
              {
                id: 'root:s1',
                // Its files may never have been captured, so no sweeper may delete it.
                environments: undefined,
                kept: [{ provider: 'durable-test', environmentId: machine, keptFor: 'evidence' }],
              },
            ]
          : undefined,
      })
      // An outer manager reads this text: without it, a machine kept as evidence counts as clean.
      if (late) expect(result.teardownUnconfirmed?.[0]?.detail).toContain('may still be running')
    },
  )

  it('tells a worker that waits why the place of a manager that never took its workers back is kept', async () => {
    const fleet = retainedProvider(directory)
    const context = createInMemoryRunContext({ withDriver: true })
    // The second process takes both managers back, and an operator cancels one there. The third one
    // comes after that manager's deadline, so it ends before it takes its machine back.
    let start = 1
    let takenBack!: () => void
    const recovered = new Promise<void>((resolve) => {
      takenBack = resolve
    })
    let release!: () => void
    const holderMayEnd = new Promise<void>((resolve) => {
      release = resolve
    })
    const manager = (name: string): Agent<unknown, unknown> =>
      driverChild(
        testAgentProfile(name),
        {
          name,
          async act(task, scope) {
            if (name === 'holder') {
              if (start < 3) throw new RetainedExecutionPendingError(new Error('connection lost'))
              await holderMayEnd
              return 'held'
            }
            if (start > 1) {
              takenBack()
              return await new Promise<never>(() => {})
            }
            const provider = fleet.provider()
            bindScopeRetainedOwnerProvider(scope, provider)
            await prepareScopeRetainedOwnerTask(scope, task)
            const owner = scopeRetainedOwnerContext(scope)!
            await startRetainedRun({
              provider,
              environment: { profile: testAgentProfile(name), idempotencyKey: owner.executionId },
              turn: { prompt: 'work until stopped', turnId: 'manager-turn' },
              identity: { executionId: owner.executionId, sessionId: 'manager-session' },
              journalRoot: directory,
              onAdmission: owner.onAdmission,
            })
            throw new RetainedExecutionPendingError(new Error('connection lost'))
          },
        },
        context.journal,
        undefined,
        undefined,
        providerAsExecutor(fleet.provider()),
      )
    const options = {
      ...context,
      runId: 'root',
      budget: { maxIterations: 20, maxTokens: 100 },
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
    }
    const recoverExecutor = registerRetainedExecutorPreparation(
      () => {
        throw new Error('the root has no workers of its own')
      },
      ({ profile }) => ({
        spec: (manager(profile.name!) as Agent<unknown, unknown> & { executorSpec: AgentSpec })
          .executorSpec,
        factory: driverExecutorFactory,
      }),
    )
    const ends: Array<Settled<unknown> | null> = []
    await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          for (const name of ['holder', 'cancelled']) {
            const spawned = scope.spawn(manager(name), 'manage', {
              key: name,
              budget: {
                maxIterations: 4,
                maxTokens: 12,
                ...(name === 'cancelled' && { deadlineMs: HOUR }),
              },
            })
            if (!spawned.ok) throw new Error(spawned.reason)
            ends.push(await scope.next())
          }
        },
      },
      'task',
      { ...options, retainedAtSettlement: 'keep' },
    )
    start = 2
    await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          await recovered
          scopeNodeReaders.get(scope)?.abort('root:s1', 'cancelled by an operator')
          ends.push(await scope.next(), await scope.next())
        },
      },
      'task',
      { ...options, resume: true, recoverExecutor, retainedAtSettlement: 'keep' },
    )
    // `next()` tells of each manager as it settles, and a restart promises no order for that.
    ends.sort((one, other) => (one?.handle.id ?? '').localeCompare(other?.handle.id ?? ''))
    const pending = ['root:s0', 'root:s0', 'root:s1', 'root:s1'].map((id) => ({
      kind: 'down',
      handle: { id },
      retainedExecution: 'pending',
    }))
    expect(ends, JSON.stringify(ends)).toMatchObject(pending)
    const [machine] = fleet.environments()
    expect(machine).toBeDefined()

    start = 3
    let waiting: Settled<unknown> | null | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect((await scope.next())?.handle.id).toBe('root:s1')
          release()
          await scope.next()
          waiting = await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        },
      },
      'task',
      {
        ...options,
        resume: true,
        recoverExecutor,
        retainedAtSettlement: 'release',
        environmentPlaces: 1,
        now: () => Date.now() + 2 * HOUR,
        // Asking again until the tries are spent takes over a minute.
        signal: AbortSignal.timeout(15_000),
      },
    )
    const story = JSON.stringify([waiting, result])
    expect(waiting?.kind, story).toBe('down')
    expect(story).toContain(
      `root:s1 environment ${machine}: the manager ended before it took its workers back`,
    )
    expect(fleet.environments(), story).toEqual([machine])
  })

  // The worker's machine refuses its first close, so the manager settles with a doubt below it.
  it.each([
    ['releases the machine of a recovered manager that finishes', true],
    ['keeps the machine of a recovered manager that breaks off again', false],
  ])('%s, in a run that keeps for a resume', async (_name, finishes) => {
    const fleet = retainedProvider(directory)
    const context = createInMemoryRunContext({ withDriver: true })
    let restarted = false
    let refusing = true
    const artifact = {
      outRef: 'internal:worker',
      out: 'worked',
      spent: { iterations: 0, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
    }
    const worker: Agent<unknown, unknown> = Object.assign(
      { name: 'worker', act: async () => 'unused' },
      {
        executorSpec: {
          profile: testAgentProfile('worker'),
          harness: null,
          executor: {
            runtime: 'router',
            execute: async () => artifact,
            teardown: async () =>
              refusing ? { destroyed: false, detail: 'HTTP 503' } : { destroyed: true },
            resultArtifact: () => artifact,
          } satisfies Executor<unknown>,
        },
      },
    )
    const manager = () =>
      driverChild(
        testAgentProfile('manager'),
        {
          name: 'manager',
          async act(task, scope) {
            const provider = fleet.provider()
            bindScopeRetainedOwnerProvider(scope, provider)
            if (!restarted) {
              await prepareScopeRetainedOwnerTask(scope, task)
              const { onAdmission } = scopeRetainedOwnerContext(scope)!
              const environment = await provider.create({
                profile: testAgentProfile('manager'),
                idempotencyKey: 'manager-key',
              })
              const admitted = {
                provider: provider.name,
                idempotencyKey: 'manager-key',
                turnId: 'manager-turn',
                sessionId: 'manager-session',
                executionId: 'manager-execution',
              }
              const requestDigest = canonicalCandidateDigest('request')
              await onAdmission({
                ...admitted,
                phase: 'intent',
                runId: 'root',
                requestedProfileDigest: requestDigest,
                requestDigest,
              })
              const environmentId = environment.id
              await onAdmission({ ...admitted, phase: 'environment', environmentId })
            }
            if (!restarted || !finishes)
              throw new RetainedExecutionPendingError(new Error('connection lost'))
            const budget = { maxIterations: 1, maxTokens: 10 }
            expect(scope.spawn(worker, 'work', { budget }).ok).toBe(true)
            expect((await scope.next())?.kind).toBe('done')
            return 'led'
          },
        },
        context.journal,
        undefined,
        undefined,
        providerAsExecutor(fleet.provider()),
      )
    const request = { key: 'manager', budget: { maxIterations: 4, maxTokens: 40 } }
    const options = {
      ...context,
      runId: 'root',
      budget: { maxIterations: 20, maxTokens: 100 },
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
      retainedAtSettlement: 'keep' as const,
    }
    await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          expect(scope.spawn(manager(), 'manage', request).ok).toBe(true)
          expect(await scope.next()).toMatchObject({ kind: 'down', retainedExecution: 'pending' })
        },
      },
      'task',
      options,
    )
    expect(fleet.environments()).toHaveLength(1)

    restarted = true
    const hookEvents: RuntimeHookEvent[] = []
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const settled = await scope.next()
          refusing = false
          const again = scope.spawn(manager(), 'manage', request)
          return { kind: settled?.kind, key: again.ok ? again.prior?.state : again.reason }
        },
      },
      'task',
      {
        ...options,
        resume: true,
        recoverExecutor: registerRetainedExecutorPreparation(
          () => {
            throw new Error('the root has no workers of its own')
          },
          () => ({
            spec: (manager() as Agent<unknown, unknown> & { executorSpec: AgentSpec }).executorSpec,
            factory: driverExecutorFactory,
          }),
        ),
        teardownConfirmMs: 5_000,
        hooks: { onEvent: (event) => void hookEvents.push(event) },
      },
    )
    expect(result).toMatchObject({
      kind: 'winner',
      out: finishes ? { kind: 'done', key: 'completed' } : { kind: 'down', key: 'in-doubt' },
    })
    expect(fleet.environments()).toHaveLength(finishes ? 0 : 1)
    if (!finishes) return
    // Runtime asked again for the worker's machine, below a manager that had been recovered.
    expect(result.teardownUnconfirmed).toBeUndefined()
    // An observer reads the doubt that the settlement had.
    expect(childPayloads(hookEvents, 'root:s0').at(-1)?.payload).toMatchObject({
      status: 'done',
      unprovenStop: expect.stringContaining('HTTP 503'),
    })
  })

  it.each(['finishes', 'is cancelled'])(
    'releases the machine of a checked worker that %s',
    async (end) => {
      const cancelled = end === 'is cancelled'
      const fleet = retainedProvider(directory)
      const context = createInMemoryRunContext({ withDriver: true })
      const profile = testAgentProfile('checked-worker')
      let started!: () => void
      const atWork = new Promise<void>((resolve) => {
        started = resolve
      })
      // A worker with a seat of its own runs as a driver, and its check wraps that driver.
      const worker = driverChild(
        profile,
        {
          name: 'checked-worker',
          async act(task, scope) {
            const provider = fleet.provider()
            bindScopeRetainedOwnerProvider(scope, provider)
            await prepareScopeRetainedOwnerTask(scope, task)
            const owner = scopeRetainedOwnerContext(scope)!
            await startRetainedRun({
              provider,
              environment: { profile, idempotencyKey: owner.executionId },
              turn: { prompt: 'work until stopped', turnId: 'worker-turn' },
              identity: { executionId: owner.executionId, sessionId: 'worker-session' },
              journalRoot: directory,
              onAdmission: owner.onAdmission,
            })
            started()
            return cancelled ? await new Promise<never>(() => {}) : 'answer'
          },
        },
        context.journal,
        undefined,
        undefined,
        undefined,
        undefined,
        { deliverable: { check: () => true }, verdict: () => undefined },
      )
      let status: string | undefined
      const result = await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            const spawned = scope.spawn(worker, 'work', {
              budget: { maxIterations: 2, maxTokens: 20 },
            })
            if (!spawned.ok) throw new Error(spawned.reason)
            await atWork
            expect(fleet.environments()).toHaveLength(1)
            if (cancelled) spawned.handle.abort('cancelled by an operator')
            await scope.next()
            status = scope.view.nodes.find(({ id }) => id === 'root:s0')?.status
            return 'finished'
          },
        },
        'task',
        { ...context, runId: 'root', budget: { maxIterations: 4, maxTokens: 100 } },
      )
      expect(result.kind, JSON.stringify(result)).toBe('winner')
      const events = (await context.journal.loadTree('root')) ?? []
      expect({
        status,
        machines: fleet.environments(),
        record: terminalRecords(events, 'root:s0').map((event) =>
          'retainedExecution' in event ? event.retainedExecution : undefined,
        ),
        unconfirmed: result.teardownUnconfirmed,
      }).toEqual({
        status: cancelled ? 'cancelled' : 'done',
        machines: [],
        // Cancelled in the process that started it, it leaves nothing open for a later one.
        record: [undefined],
        unconfirmed: undefined,
      })
    },
  )

  // The provider takes its time over the stop and over the first delete, which it then refuses.
  it('says that a cancelled manager stopped once it has, while its machine remains', async () => {
    const fleet = retainedProvider(directory)
    let stop!: () => void
    const stopAnswer = new Promise<void>((resolve) => {
      stop = resolve
    })
    let stopsAsked = 0
    fleet.state.beforeCancel = async () => {
      stopsAsked += 1
      await stopAnswer
    }
    let answer!: () => void
    const firstAnswer = new Promise<void>((resolve) => {
      answer = resolve
    })
    fleet.state.beforeDestroy = async () => {
      if (fleet.state.destroys > 1) return
      await firstAnswer
      throw new Error('409 Conflict: environment is still stopping')
    }
    const context = createInMemoryRunContext({ withDriver: true })
    const profile = testAgentProfile('manager')
    let started!: () => void
    const atWork = new Promise<void>((resolve) => {
      started = resolve
    })
    const manager = driverChild(
      profile,
      {
        name: 'manager',
        async act(task, scope) {
          const provider = fleet.provider()
          bindScopeRetainedOwnerProvider(scope, provider)
          await prepareScopeRetainedOwnerTask(scope, task)
          const owner = scopeRetainedOwnerContext(scope)!
          await startRetainedRun({
            provider,
            environment: { profile, idempotencyKey: owner.executionId },
            turn: { prompt: 'manage until stopped', turnId: 'manager-turn' },
            identity: { executionId: owner.executionId, sessionId: 'manager-session' },
            journalRoot: directory,
            onAdmission: owner.onAdmission,
          })
          started()
          return await new Promise<never>(() => {})
        },
      },
      context.journal,
    )
    const receipts = async () =>
      releaseReceipts((await context.journal.loadTree('root/root:s0')) ?? []).map(
        ({ destroyed }) => destroyed,
      )
    let read: () => unknown = () => undefined
    const seen: unknown[] = []
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          read = () => {
            const ended = scopeNodeReaders.get(scope)?.ended('root:s0')
            return { cancel: cancelOutcome(ended), released: ended?.released }
          }
          const budget = { maxIterations: 2, maxTokens: 20 }
          const spawned = scope.spawn(manager, 'manage', { budget })
          if (!spawned.ok) throw new Error(spawned.reason)
          await atWork
          spawned.handle.abort('cancelled by an operator')
          expect((await scope.next())?.kind).toBe('down')
          await expect.poll(() => stopsAsked, { interval: 20 }).toBe(1)
          seen.push(read())
          stop()
          await expect.poll(() => fleet.state.destroys, { interval: 20 }).toBe(1)
          seen.push(read())
          answer()
          await expect.poll(receipts, { interval: 20 }).toEqual([false])
          seen.push(read())
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        runId: 'root',
        budget: { maxIterations: 4, maxTokens: 100 },
        retainedAtSettlement: 'keep',
        teardownConfirmMs: 3_000,
      },
    )
    seen.push(read())
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect({ seen, stopsAsked, machines: fleet.environments() }).toEqual({
      seen: [
        { cancel: 'stopping', released: false },
        { cancel: 'cancelled', released: false },
        { cancel: 'cancelled', released: false },
        { cancel: 'cancelled', released: true },
      ],
      stopsAsked: 1,
      machines: [],
    })
  })

  // agent-runtime 9.0.1 on tangle-sandbox: every nested worker's box was destroyed, yet each kept
  // its restore-point checkpoints "uncaptured" (no capture writer exists) and a destroy that failed
  // once was never asked again, so 9 of 9 research managers with workers ended teardown-unconfirmed.
  it.each(['an uncaptured restore-point checkpoint', 'a box destroy that failed once'] as const)(
    "confirms a nested manager whose worker's box held %s",
    async (shape) => {
      const base = durableRetainedProvider(join(directory, 'worker-provider.json'))
      const box = { live: true, destroys: 0, checkpoints: new Set<string>() }
      const statesAtDestroy: Array<string | null> = []
      let run: Awaited<ReturnType<typeof startRetainedRun>>
      const withCheckpoints = (environment: AgentEnvironment): AgentEnvironment => ({
        ...environment,
        write: async () => {},
        destroy: async () => {
          statesAtDestroy.push((await run.status()).status)
          box.destroys += 1
          if (shape === 'a box destroy that failed once' && box.destroys === 1)
            throw new Error('504 Gateway Timeout: delete still running')
          await environment.destroy!()
          box.live = false
        },
        workspaceBranching: {
          checkpoint: async (request) => {
            box.checkpoints.add(request.idempotencyKey)
            return {
              status: 'created',
              idempotencyKey: request.idempotencyKey,
              requestDigest: request.requestDigest,
              checkpoint: {
                checkpointId: request.idempotencyKey,
                provider: base.name,
                source: request.source,
                idempotencyKey: request.idempotencyKey,
                requestDigest: request.requestDigest,
                createdAt: new Date(0).toISOString(),
              },
            }
          },
          lookupCheckpoint: async (input) => ({ ...input, status: 'not_found' }),
          deleteCheckpoint: async (request) => {
            box.checkpoints.delete(request.targetId)
            return { ...request, status: 'deleted' }
          },
          ...forbiddenCheckpointForks,
        },
      })
      const ownerProvider: AgentEnvironmentProvider = {
        ...base,
        capabilities: async () => ({
          ...(await base.capabilities()),
          create: { workspaceCheckpoint: true },
        }),
        create: async (input) => withCheckpoints(await base.create(input)),
        get: async (id) => {
          const environment = await base.get!(id)
          return environment && withCheckpoints(environment)
        },
      }
      const context = createInMemoryRunContext({ withDriver: true })
      const worker = driverChild(
        testAgentProfile('worker'),
        {
          name: 'worker',
          async act(_task, scope) {
            bindScopeRetainedOwnerProvider(scope, ownerProvider)
            await prepareScopeRetainedOwnerTask(scope, 'work')
            const owner = scopeRetainedOwnerContext(scope)!
            run = await startRetainedRun({
              provider: ownerProvider,
              environment: { profile: testAgentProfile('worker'), idempotencyKey: 'worker-input' },
              turn: { prompt: 'work', turnId: 'worker-turn' },
              identity: { sessionId: 'worker-session', executionId: owner.executionId },
              journalRoot: directory,
              onAdmission: owner.onAdmission,
            })
            expect((await run.status()).status).toBe('running')
            noteScopeRetainedOwnerCoordination(scope)
            await scopeRetainedOwnerCheckpointing(scope)
            expect(box.checkpoints.size).toBe(1)
            return 'worker done'
          },
        },
        context.journal,
      )
      const manager = driverChild(
        testAgentProfile('manager'),
        {
          name: 'manager',
          async act(_task, scope) {
            expect(
              scope.spawn(worker, 'work', { budget: { maxIterations: 1, maxTokens: 10 } }).ok,
            ).toBe(true)
            expect((await scope.next())?.kind).toBe('done')
            return 'manager done'
          },
        },
        context.journal,
      )
      const result = await createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            expect(
              scope.spawn(manager, 'manage', { budget: { maxIterations: 2, maxTokens: 20 } }).ok,
            ).toBe(true)
            await scope.next()
            return 'finished'
          },
        },
        'task',
        { ...context, runId: 'root', budget: { maxIterations: 4, maxTokens: 100 } },
      )
      expect(result.kind, JSON.stringify(result)).toBe('winner')
      expect(box).toMatchObject({ live: false, checkpoints: new Set() })
      expect(statesAtDestroy).toEqual(
        shape === 'a box destroy that failed once' ? ['cancelled', 'cancelled'] : ['cancelled'],
      )
      expect(result.teardownUnconfirmed).toBeUndefined()
      const receipts = releaseReceipts(
        (await context.journal.loadTree('root/root:s0/root:s0:s0')) ?? [],
      )
      if (shape === 'a box destroy that failed once') {
        // The worker had confirmed before this failure; only the settlement retry destroyed the box.
        expect(box.destroys).toBe(2)
        expect(receipts).toMatchObject([
          { destroyed: false, detail: expect.stringContaining('504 Gateway Timeout') },
          { destroyed: true },
        ])
      } else expect(receipts).toMatchObject([{ destroyed: true }])
      for (const tree of ['root', 'root/root:s0', 'root/root:s0/root:s0:s0'])
        expect(
          ((await context.journal.loadTree(tree)) ?? []).filter(
            (event) => event.kind === 'teardown-unconfirmed',
          ),
        ).toEqual([])
    },
  )
})

/**
 * The process dies between the last `destroyed: true` receipt and the released record: the
 * journal ends with the receipt, the slot is open, the environment is gone. Everything the release
 * sweep would have written is captured so the heal can be compared byte-for-byte against it.
 * Every other journal call forwards to the real file journal with its own `this`, so the stamp
 * check and the receipt's acknowledgement are untouched.
 */
function crashBeforeReleasedRecord(journal: SpawnJournal) {
  const dropped: SpawnEvent[] = []
  const proxied = new Proxy(journal, {
    get(target, property, receiver) {
      if (property !== 'appendEvent') return Reflect.get(target, property, receiver)
      return (root: NodeId, event: SpawnEvent) => {
        if (
          (event.kind === 'settled' || event.kind === 'cancelled') &&
          event.retainedExecution === 'released'
        ) {
          dropped.push(event)
          throw new Error('process died before the released record')
        }
        return target.appendEvent(root, event)
      }
    },
  })
  return { journal: proxied, dropped }
}

/** An ordinary leaf that completes at once, for a settlement after the healed one. */
function completingWorker(): Agent<unknown, unknown> {
  const spent = { iterations: 1, tokens: { input: 1, output: 1 }, usd: 0, ms: 0 }
  const executor: Executor<unknown> = {
    runtime: 'router',
    execute(): AsyncIterable<{ kind: 'tokens'; input: number; output: number }> {
      return (async function* () {
        yield { kind: 'tokens' as const, input: 1, output: 1 }
      })()
    },
    teardown: async () => ({ destroyed: true }),
    resultArtifact: () => ({ out: 'ok', outRef: canonicalCandidateDigest('ok'), spent }),
  }
  return Object.assign(
    { name: 'plain', act: async () => 'unused' },
    { executorSpec: { profile: testAgentProfile('plain'), harness: null, executor } },
  )
}

const reconciledRecords = (events: ReadonlyArray<SpawnEvent>, id: string) =>
  events.flatMap((event) => (event.kind === 'reconciled' && event.id === id ? [event] : []))

/** A deterministic clock so two runs of the same shape journal the same instants. */
const fixedClock = () => {
  let tick = Date.parse('2026-09-15T12:00:00.000Z')
  return () => (tick += 1000)
}

/** Two runs of one shape differ only in the attempt ids the root's own binding mints, and a
 *  replayed handle carries a method; compare the recorded data with the ids pinned. */
const recorded = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value).replace(/"attemptId":"[^"]+"/g, '"attemptId":"<attempt>"'),
  ) as unknown

describe('a crash between the receipt and the released record heals on the next resume', () => {
  let directory: string
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'retained-heal-'))
  })
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  const common = (runId: string) =>
    ({
      runId,
      budget: { maxIterations: 4, maxTokens: 40 },
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
      retainedAtSettlement: 'release',
    }) satisfies Partial<SupervisorOpts>

  it('writes the sweep’s own record at the driver’s seq, treats nothing as interrupted, and reports the floor', async () => {
    const fleet = retainedProvider(directory)
    const runDirectory = join(directory, 'run')
    const observerPath = join(directory, 'observer.jsonl')
    const crashed = crashBeforeReleasedRecord(createFileRunContext(runDirectory).journal)
    const initialObserver = new FileObserverJournal(observerPath, 'pursuit:heal')
    await expect(
      createSupervisor<unknown, unknown>().run(
        {
          name: 'root',
          async act(_task, scope) {
            await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
            return 'finished'
          },
        },
        'task',
        {
          ...createFileRunContext(runDirectory),
          journal: crashed.journal,
          ...common('heal'),
          hooks: initialObserver.hooks(),
        },
      ),
    ).rejects.toThrow('durable state unavailable')
    // The window exactly: the environment is destroyed, the receipt is the last record, the slot
    // is open, and the reconciled record carries the settlement and the cursor seq beside the floor.
    expect(fleet.state.destroys).toBe(1)
    expect(fleet.environments()).toEqual([])
    expect(crashed.dropped).toHaveLength(1)
    const before = (await createFileRunContext(runDirectory).journal.loadTree('heal')) ?? []
    const receipt = releaseReceipts(before)[0]!
    expect(receipt).toMatchObject({ id: 'heal:s0', destroyed: true })
    expect(before.at(-1)).toBe(receipt)
    expect(terminalRecords(before, 'heal:s0')).toEqual([])
    const reconciled = reconciledRecords(before, 'heal:s0')[0]!
    expect(reconciled).toMatchObject({
      settledSeq: 0,
      infra: true,
      reason: expect.stringContaining('reconciliation'),
      trace: expect.anything(),
      harnessTranscript: expect.anything(),
    })
    expect(reconciled).not.toHaveProperty('cancellation')

    // Finish the simulated crashed process's writer before constructing its replacement.
    await initialObserver.read()
    fleet.state.resultLost = false
    const restarted = createFileRunContext(runDirectory)
    const hookEvents: RuntimeHookEvent[] = []
    const observer = new FileObserverJournal(observerPath, 'pursuit:heal').hooks()
    let secondChild: Settled<unknown> | undefined
    let actError: unknown
    const resumed = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          try {
            expect(scope.resume).toBeDefined()
            // Healed before the root acts: nothing in flight, the node already down and released.
            expect(scope.view.inFlight).toBe(0)
            expect(scope.resume?.settled).toMatchObject([
              { kind: 'down', retainedExecution: 'released', seq: 0 },
            ])
            // The resumed cursor starts past the healed seq, so a new settlement never collides.
            const plain = scope.spawn(completingWorker(), 'plain task', {
              budget: { maxIterations: 1, maxTokens: 10 },
            })
            expect(plain, JSON.stringify(plain)).toMatchObject({ ok: true })
            secondChild = (await scope.next()) ?? undefined
          } catch (error) {
            actError = error
            throw error
          }
          return 'resumed'
        },
      },
      'task',
      {
        ...restarted,
        ...common('heal'),
        resume: true,
        recoverExecutor: providerAsExecutor(fleet.provider()),
        hooks: {
          onEvent: (event, context) => {
            hookEvents.push(event)
            return observer.onEvent?.(event, context)
          },
        },
      },
    )
    expect(actError).toBeUndefined()
    expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
    if (resumed.kind !== 'winner') return
    expect(resumed.out).toBe('resumed')
    expect(secondChild).toMatchObject({ kind: 'done', seq: 1 })
    // No recovery was attempted against the destroyed environment.
    expect(fleet.state.destroys).toBe(1)
    expect(fleet.environments()).toEqual([])

    const events = (await restarted.journal.loadTree('heal')) ?? []
    const terminal = terminalRecords(events, 'heal:s0')
    expect(terminal).toEqual([crashed.dropped[0]])
    expect(events.indexOf(terminal[0]!)).toBeGreaterThan(events.indexOf(receipt))
    expect(terminal[0]).toMatchObject({
      kind: 'settled',
      status: 'down',
      retainedExecution: 'released',
      seq: 0,
      at: reconciled.at,
      spent: reconciled.spent,
      harnessTranscript: reconciled.harnessTranscript,
    })
    expect(await replaySpawnTree(restarted.journal, restarted.blobs, 'heal')).toMatchObject([
      {
        kind: 'down',
        retainedExecution: 'released',
        seq: 0,
        harnessTranscript: reconciled.harnessTranscript,
      },
      { kind: 'done', seq: 1 },
    ])
    // Every reader agrees: down and released, an unreported floor rather than a never-settled
    // ceiling, and the same child work the pool committed at the reconcile.
    expect(resumed.fleetYield).toEqual({
      spawned: 2,
      done: 1,
      down: 1,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 1,
      releaseUnconfirmed: 0,
    })
    expect(resumed.spendGaps).toEqual([
      expect.objectContaining({ id: 'heal:s0', kind: 'unreported' }),
    ])
    expect(resumed.spentTotal.tokensKnown).toBe(false)
    const retainedOnly = (list: ReadonlyArray<SpawnEvent>) =>
      list.filter(
        (event) =>
          event.id === 'heal:s0' || (event.kind === 'spawned' && event.parent === undefined),
      )
    expect(sumSpendFromEvents(retainedOnly(events)).childWork).toEqual(
      sumSpendFromEvents(retainedOnly(before)).childWork,
    )
    // The sweep's `agent.child` on the resumed stream, and the projection that reads it.
    const released = childPayloads(hookEvents, 'heal:s0')
    expect(released).toHaveLength(1)
    expect(released[0]).toMatchObject({
      stepIndex: 0,
      payload: {
        status: 'down',
        retainedExecution: 'released',
        settledAt: Date.parse(reconciled.at),
        releasedAt: Date.parse(receipt.at),
        spent: reconciled.spent,
      },
    })
    expect(released[0]?.payload).not.toHaveProperty('metered')
    expect(hookEvents.find((event) => event.id === 'heal:s0:released')?.runId).toBe('heal')
    const projection = projectPursuit(
      await new FileObserverJournal(observerPath, 'pursuit:heal').read(),
    )
    expect(projection.nodes.find((node) => node.id === 'heal:s0')).toMatchObject({
      status: 'down',
      retainedExecution: 'released',
      releasedAt: Date.parse(receipt.at),
      spent: expect.objectContaining({ tokens: reconciled.spent.tokens }),
    })
    expect(projection.runs[0]?.spendGaps).toEqual([
      expect.objectContaining({ id: 'heal:s0', kind: 'unreported' }),
    ])
  })

  it('replays as the run the sweep completed, and a second resume writes nothing more', async () => {
    const fleet = retainedProvider(directory)
    const root: Agent<unknown, unknown> = {
      name: 'root',
      async act(_task, scope) {
        if (scope.resume !== undefined) return 'resumed'
        await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
        return 'finished'
      },
    }
    // The control: the same run, uncrashed, on the same clock.
    const controlDirectory = join(directory, 'control')
    const control = createFileRunContext(controlDirectory)
    const controlRun = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...control,
      ...common('same'),
      now: fixedClock(),
    })
    expect(controlRun.kind, JSON.stringify(controlRun)).toBe('winner')
    const controlEvents = (await control.journal.loadTree('same')) ?? []
    expect(terminalRecords(controlEvents, 'same:s0')).toMatchObject([
      { retainedExecution: 'released' },
    ])

    const runDirectory = join(directory, 'run')
    const crashed = crashBeforeReleasedRecord(createFileRunContext(runDirectory).journal)
    await expect(
      createSupervisor<unknown, unknown>().run(root, 'task', {
        ...createFileRunContext(runDirectory),
        journal: crashed.journal,
        ...common('same'),
        now: fixedClock(),
      }),
    ).rejects.toThrow('durable state unavailable')
    const crashedEvents = (await createFileRunContext(runDirectory).journal.loadTree('same')) ?? []
    expect(terminalRecords(crashedEvents, 'same:s0')).toEqual([])
    expect(recorded(crashedEvents)).toEqual(recorded(controlEvents.slice(0, -1)))

    const restarted = createFileRunContext(runDirectory)
    const resumed = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...restarted,
      ...common('same'),
      resume: true,
      recoverExecutor: providerAsExecutor(fleet.provider()),
    })
    expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
    const healedEvents = (await restarted.journal.loadTree('same')) ?? []
    // The resumed process adds only its own root records, its binding and its re-entry; every
    // child record is the control's.
    const childRecords = (list: ReadonlyArray<SpawnEvent>) =>
      list.filter(
        (event) =>
          !(
            (event.kind === 'execution-bound' || event.kind === 'root-reentered') &&
            event.id === 'same'
          ),
      )
    expect(recorded(childRecords(healedEvents))).toEqual(recorded(childRecords(controlEvents)))
    expect(recorded(await replaySpawnTree(restarted.journal, restarted.blobs, 'same'))).toEqual(
      recorded(await replaySpawnTree(control.journal, control.blobs, 'same')),
    )
    const childNodes = (list: ReadonlyArray<SpawnEvent>) =>
      materializeTreeView(list).nodes.filter((node) => node.parent !== undefined)
    expect(recorded(childNodes(healedEvents))).toEqual(recorded(childNodes(controlEvents)))
    expect(resumed.fleetYield).toEqual(controlRun.fleetYield)

    const again = createFileRunContext(runDirectory)
    const hookEvents: RuntimeHookEvent[] = []
    const second = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...again,
      ...common('same'),
      resume: true,
      recoverExecutor: providerAsExecutor(fleet.provider()),
      hooks: {
        onEvent: (event) => {
          hookEvents.push(event)
        },
      },
    })
    expect(second.kind, JSON.stringify(second)).toBe('winner')
    expect(childRecords((await again.journal.loadTree('same')) ?? [])).toEqual(
      childRecords(healedEvents),
    )
    expect(childPayloads(hookEvents, 'same:s0')).toEqual([])
    expect(fleet.state.destroys).toBe(2)
  })

  it('keeps the cancelled kind and its source on a healed cancelled child', async () => {
    const fleet = retainedProvider(directory)
    const runDirectory = join(directory, 'run')
    const root: Agent<unknown, unknown> = {
      name: 'root',
      async act(_task, scope) {
        if (scope.resume === undefined) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        }
        expect(scope.view.inFlight).toBe(0)
        return 'resumed'
      },
    }
    const abort = new AbortController()
    fleet.state.observe = async (signal) => {
      abort.abort(new Error('operator stopped the run'))
      await new Promise<never>((_resolve, reject) => {
        const fail = () => reject(signal?.reason ?? new Error('observation aborted'))
        if (signal === undefined || signal.aborted) fail()
        else signal.addEventListener('abort', fail, { once: true })
      })
    }
    const crashed = crashBeforeReleasedRecord(createFileRunContext(runDirectory).journal)
    await expect(
      createSupervisor<unknown, unknown>().run(root, 'task', {
        ...createFileRunContext(runDirectory),
        journal: crashed.journal,
        ...common('abort-heal'),
        signal: abort.signal,
      }),
    ).rejects.toThrow('durable state unavailable')
    expect(fleet.state.destroys).toBe(1)
    const before = (await createFileRunContext(runDirectory).journal.loadTree('abort-heal')) ?? []
    expect(terminalRecords(before, 'abort-heal:s0')).toEqual([])
    expect(reconciledRecords(before, 'abort-heal:s0')[0]).toMatchObject({
      settledSeq: 0,
      cancellation: { source: 'signal' },
    })
    expect(crashed.dropped).toMatchObject([{ kind: 'cancelled', source: 'signal' }])

    fleet.state.observe = undefined
    fleet.state.resultLost = false
    const restarted = createFileRunContext(runDirectory)
    const resumed = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...restarted,
      ...common('abort-heal'),
      resume: true,
      recoverExecutor: providerAsExecutor(fleet.provider()),
    })
    expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
    expect(fleet.state.destroys).toBe(1)
    const events = (await restarted.journal.loadTree('abort-heal')) ?? []
    expect(terminalRecords(events, 'abort-heal:s0')).toEqual(crashed.dropped)
    expect(terminalRecords(events, 'abort-heal:s0')).toMatchObject([
      { kind: 'cancelled', source: 'signal', retainedExecution: 'released', seq: 0 },
    ])
    expect(resumed.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 0,
      cancelled: 1,
      neverSettled: 0,
      releasedUnrecovered: 1,
      releaseUnconfirmed: 0,
    })
  })

  it('closes a refused release unconfirmed, so a resume that arrives anyway recovers nothing', async () => {
    // `release` declares the settlement final. A refused release used to leave the slot open for a
    // resume the declaration says never comes, and measured on the Discovery fleet those slots
    // never closed (#1301). The slot now closes marked `release-unconfirmed`; the environment the
    // provider still holds is named for a sweeper, and a resume finds nothing to recover.
    const fleet = retainedProvider(directory)
    fleet.state.destroyFailure = new Error('409 Conflict: environment is still stopping')
    const runDirectory = join(directory, 'run')
    const root: Agent<unknown, unknown> = {
      name: 'root',
      async act(_task, scope) {
        if (scope.resume === undefined) {
          await spawnAndAwait(scope, retainedWorker(providerAsExecutor(fleet.provider())))
          return 'finished'
        }
        expect(scope.view.inFlight).toBe(0)
        return 'resumed'
      },
    }
    const first = createFileRunContext(runDirectory)
    const refused = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...first,
      ...common('refused-heal'),
      // One release, refused; the retry window has its own test.
      teardownConfirmMs: 0,
    })
    expect(refused.kind, JSON.stringify(refused)).toBe('winner')
    expect(fleet.environments()).toHaveLength(1)
    const before = (await first.journal.loadTree('refused-heal')) ?? []
    expect(releaseReceipts(before)).toMatchObject([{ id: 'refused-heal:s0', destroyed: false }])
    const leak = before.find((event) => event.kind === 'teardown-unconfirmed')
    expect(leak).toMatchObject({
      id: 'refused-heal:s0',
      environments: [{ environmentId: fleet.environments()[0] }],
    })
    const closed = terminalRecords(before, 'refused-heal:s0')
    expect(closed).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'release-unconfirmed', seq: 0 },
    ])
    expect(refused.fleetYield).toMatchObject({ neverSettled: 0, releaseUnconfirmed: 1 })

    fleet.state.destroyFailure = undefined
    fleet.state.resultLost = false
    const restarted = createFileRunContext(runDirectory)
    const resumed = await createSupervisor<unknown, unknown>().run(root, 'task', {
      ...restarted,
      ...common('refused-heal'),
      resume: true,
      recoverExecutor: providerAsExecutor(fleet.provider()),
    })
    expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
    if (resumed.kind !== 'winner') return
    expect(resumed.out).toBe('resumed')
    const events = (await restarted.journal.loadTree('refused-heal')) ?? []
    // Nothing was healed or recovered: the one terminal record is the unconfirmed close.
    expect(terminalRecords(events, 'refused-heal:s0')).toEqual(closed)
    expect(await replaySpawnTree(restarted.journal, restarted.blobs, 'refused-heal')).toMatchObject(
      [{ kind: 'down', retainedExecution: 'release-unconfirmed' }],
    )
    expect(resumed.fleetYield).toEqual({
      spawned: 1,
      done: 0,
      down: 1,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 0,
      releaseUnconfirmed: 1,
    })
  })

  it("heals a nested manager's grandchild in its own tree from the root resume", async () => {
    const fleet = retainedProvider(directory)
    const runDirectory = join(directory, 'run')
    const crashed = crashBeforeReleasedRecord(
      createFileRunContext(runDirectory, { withDriver: true }).journal,
    )
    const managerFor = (journal: SpawnJournal) =>
      driverChild(
        testAgentProfile('manager'),
        {
          name: 'manager',
          async act(_task, scope) {
            const settled = await spawnAndAwait(
              scope,
              retainedWorker(providerAsExecutor(fleet.provider())),
            )
            expect(settled?.kind).toBe('down')
            return 'finalized manager'
          },
        },
        journal,
      )
    const rootFor = (manager: Agent<unknown, unknown>): Agent<unknown, unknown> => ({
      name: 'root',
      async act(_task, scope) {
        if (scope.resume !== undefined) {
          expect(scope.view.inFlight).toBe(0)
          return 'resumed'
        }
        expect(
          scope.spawn(manager, 'manage', { budget: { maxIterations: 2, maxTokens: 20 } }).ok,
        ).toBe(true)
        // Its worker's machine is in doubt. What the manager finished is not.
        expect(await scope.next()).toMatchObject({
          kind: 'done',
          out: 'finalized manager',
          unprovenStop: expect.stringContaining(
            'Nested executor cleanup is unconfirmed: root:s0:s0',
          ),
        })
        return 'finished'
      },
    })
    await expect(
      createSupervisor<unknown, unknown>().run(rootFor(managerFor(crashed.journal)), 'task', {
        ...createFileRunContext(runDirectory, { withDriver: true }),
        journal: crashed.journal,
        ...common('root'),
        budget: { maxIterations: 4, maxTokens: 100 },
      }),
    ).rejects.toThrow('durable state unavailable')
    expect(fleet.environments()).toEqual([])
    expect(crashed.dropped).toHaveLength(1)
    const firstContext = createFileRunContext(runDirectory, { withDriver: true })
    const nestedBefore = (await firstContext.journal.loadTree('root/root:s0')) ?? []
    expect(releaseReceipts(nestedBefore)).toMatchObject([{ id: 'root:s0:s0', destroyed: true }])
    expect(terminalRecords(nestedBefore, 'root:s0:s0')).toEqual([])
    // The manager settled on the ordinary path in the root tree: nothing there to restore.
    const rootBefore = (await firstContext.journal.loadTree('root')) ?? []
    expect(terminalRecords(rootBefore, 'root:s0')).toHaveLength(1)
    expect(terminalRecords(rootBefore, 'root:s0')).toMatchObject([
      { kind: 'settled', status: 'done' },
    ])

    fleet.state.resultLost = false
    const restarted = createFileRunContext(runDirectory, { withDriver: true })
    const hookEvents: RuntimeHookEvent[] = []
    const resumed = await createSupervisor<unknown, unknown>().run(
      rootFor(managerFor(restarted.journal)),
      'task',
      {
        ...restarted,
        ...common('root'),
        budget: { maxIterations: 4, maxTokens: 100 },
        resume: true,
        recoverExecutor: providerAsExecutor(fleet.provider()),
        hooks: {
          onEvent: (event) => {
            hookEvents.push(event)
          },
        },
      },
    )
    expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
    expect(fleet.state.destroys).toBe(1)
    const nested = (await restarted.journal.loadTree('root/root:s0')) ?? []
    const nestedTerminal = terminalRecords(nested, 'root:s0:s0')
    expect(nestedTerminal).toEqual(crashed.dropped)
    expect(nested.indexOf(nestedTerminal[0]!)).toBeGreaterThan(
      nested.indexOf(releaseReceipts(nested)[0]!),
    )
    // The root tree gains only the resumed root's own binding: no receipt, no second record.
    const rootAfter = (await restarted.journal.loadTree('root')) ?? []
    expect(rootAfter.filter(closesCursorSlot)).toEqual(rootBefore.filter(closesCursorSlot))
    expect(releaseReceipts(rootAfter)).toEqual([])
    expect(hookEvents.find((event) => event.id === 'root:s0:s0:released')).toMatchObject({
      runId: 'root/root:s0',
      parentId: 'root:s0',
      target: 'agent.child',
    })
    // Later destruction cannot rewrite the parent's earlier unconfirmed teardown receipt.
    expect(resumed.fleetYield).toEqual({
      spawned: 2,
      done: 1,
      down: 1,
      cancelled: 0,
      neverSettled: 0,
      releasedUnrecovered: 1,
      releaseUnconfirmed: 0,
    })
  })
})

/**
 * Sandbox seals a retained workspace before it answers a delete, so the delete grows with the
 * workspace: measured 2026-11-11 on the Tangle Sandbox, 2 to 4 s for 1 MB, 30 s for 300 MB and 72 s
 * for 1 GB. On rehearsed-futures-nested-fork-20261111b every worker's first release gave up at 30 s
 * while its delete went on; each later release reconnected to a box already being removed, whose
 * sidecar answered 503 `project_deprovisioning`, and 21 of 22 teardown receipts stayed unconfirmed.
 */
describe('a manager environment whose delete outlasts the release wait', () => {
  it('joins the delete in flight on the next release and confirms it without reconnecting', async () => {
    const environmentId = 'slow-delete-environment'
    const events: SpawnEvent[] = []
    let gets = 0
    let destroys = 0
    let deleting = false
    let removed = false
    let finishDelete = (): void => {}
    const deleted = new Promise<void>((resolve) => {
      finishDelete = resolve
    })
    const environment: AgentEnvironment = {
      id: environmentId,
      provider: 'slow-delete-provider',
      status: async () => 'running',
      async *stream() {},
      async destroy() {
        destroys += 1
        deleting = true
        await deleted
        removed = true
      },
    }
    const provider: AgentEnvironmentProvider = {
      name: 'slow-delete-provider',
      capabilities: async () => ({}),
      create: async () => {
        throw new Error('release must not create an environment')
      },
      async get(id) {
        gets += 1
        if (id !== environmentId || removed) return null
        // A native-capture reconnect reads the selected backend from the sidecar, which a box
        // being removed no longer serves.
        if (deleting)
          throw new Error('native capture requires the current selected backend before reconnect', {
            cause: new Error(
              `HTTP 503: Sidecar with id ${id} is not ready: project_deprovisioning`,
            ),
          })
        return environment
      },
    }
    let failure: unknown
    await createSupervisor<unknown, unknown>().run(
      {
        name: 'slow-delete-owner',
        async act(_task, scope) {
          try {
            registerScopeRetainedOwner(scope, {
              rootId: 'slow-delete-root',
              nodeId: 'slow-delete-root',
              blobs: new InMemoryResultBlobStore(),
              priorEvents: [],
              now: () => 0,
              journal: {
                loadTree: async () => [...events],
                beginTree: async () => {},
                appendEvent: async (_root, event) => {
                  events.push(event)
                },
              },
            })
            bindScopeRetainedOwnerProvider(scope, provider)
            await scopeRetainedOwnerContext(scope)!.onAdmission({
              phase: 'environment',
              provider: provider.name,
              environmentId,
              idempotencyKey: 'slow-delete-key',
              turnId: 'slow-delete-turn',
              sessionId: 'slow-delete-session',
              executionId: 'slow-delete-execution',
            })

            // The delete outlasts the first release's wait: unconfirmed, and worth asking again.
            expect(await releaseScopeRetainedOwnerEnvironment(scope, { destroyMs: 50 })).toEqual([
              expect.objectContaining({
                label: 'scope owner',
                environments: [{ provider: provider.name, environmentId }],
              }),
            ])
            expect(retainedOwnerReleaseRetriable(scope)).toBe(true)
            // A release while the delete still runs waits on that delete, not on a reconnect.
            expect(await releaseScopeRetainedOwnerEnvironment(scope, { destroyMs: 50 })).toEqual([
              expect.objectContaining({
                environments: [{ provider: provider.name, environmentId }],
              }),
            ])
            finishDelete()
            expect(await releaseScopeRetainedOwnerEnvironment(scope, { destroyMs: 50 })).toEqual([])
            expect(retainedOwnerReleaseRetriable(scope)).toBe(false)
          } catch (error) {
            failure = error
          }
        },
      },
      'test',
      {
        runId: 'slow-delete-root',
        budget: { maxIterations: 2, maxTokens: 10 },
        journal: new InMemorySpawnJournal(),
        blobs: new InMemoryResultBlobStore(),
        executors: createExecutorRegistry(),
      },
    )
    if (failure) throw failure
    expect({ gets, destroys }).toEqual({ gets: 1, destroys: 1 })
    expect(releaseReceipts(events).map(({ destroyed, detail }) => ({ destroyed, detail }))).toEqual(
      [
        {
          destroyed: false,
          detail: expect.stringMatching(/^retained owner environment cleanup was not confirmed: /),
        },
        {
          destroyed: false,
          detail: expect.stringMatching(/^retained owner environment cleanup was not confirmed: /),
        },
        { destroyed: true },
      ],
    )
  }, 120_000)
})
