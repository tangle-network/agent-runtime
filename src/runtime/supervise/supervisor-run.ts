import { contentAddress } from '../../durable/content-address'
import { RuntimeRunStateError } from '../../errors'
import { bindRuntimeLimits } from '../runtime-limits'
import { abortReason, linkAbort, RunCancellationReason, runAbortable } from './abortable'
import type { BudgetPool } from './budget'
import {
  armAcceptedResultGrace,
  armDeadlineTimer,
  lastReportedActivityAt,
  ROOT_DEADLINE_REASON,
} from './deadline'
import { type FinalizerSettled, runTree } from './finalizer'
import { describeUnreadTurns, type ReadWindow } from './finished-read-back'
import { runtimeOwnedScopeOwnerControl } from './materialization'
import {
  bindScopeRetainedOwnerProvider,
  scopeRetainedOwnerCheckpointing,
  scopeRetainedOwnerSettled,
} from './retained-scope-owner'
import { RunParkedError, raceRunParking } from './run-parking'
import {
  closeScopeAdmission,
  createScope,
  finalizeScopeOwnerMaterialization,
  startScopeRecoveries,
  waitForScopeChildren,
} from './scope'
import { isNonEmptySpend, terminalAccounting } from './supervisor-accounting'
import { boundedSettleGrace } from './supervisor-child-join'
import {
  createIntensityBreaker,
  type IntensityBreaker,
  wrapJournalForBreaker,
} from './supervisor-intensity-breaker'
import {
  allSpawnedChildrenDown,
  classifyNoWinner,
  type DriverRejection,
  describeRejection,
} from './supervisor-result'
import { assertRootIdentity } from './supervisor-root-contract'
import { pushRootSignal, type RootControl, rootControls } from './supervisor-root-handle'
import {
  admitSupervisorRun,
  keepsRetained,
  type SupervisorRunIntake,
} from './supervisor-run-intake'
import { joinRunChildren, type RunJoin } from './supervisor-run-join'
import { type OpenedRunTree, openRunTree, restoreEnvironments } from './supervisor-run-tree'
import type {
  Agent,
  RootHandle,
  Scope,
  SpawnEvent,
  SupervisedResult,
  Supervisor,
  SupervisorOpts,
  UnconfirmedTeardown,
} from './types'

/** The default recursion-depth ceiling. The conserved pool bounds depth (every level draws its
 *  slice from the one above); this only stops a runaway recursion of tiny slices. */
export const DEFAULT_MAX_DEPTH = 16

/** Create a supervisor that owns one recursive agent execution tree. */
export function createSupervisor<Task, Out>(): Supervisor<Task, Out> {
  let attached: RootControl | undefined

  async function run(
    root: Agent<Task, Out>,
    task: Task,
    opts: SupervisorOpts,
  ): Promise<SupervisedResult<Out>> {
    const intake = admitSupervisorRun(task, opts)
    opts = intake.opts
    task = intake.task
    const rootAct = root.act.bind(root)
    const rootDeliver = root.deliver?.bind(root)
    const rootResultAccepted = root.resultAccepted?.bind(root)
    const resultFromSettled = root.resultFromSettled?.bind(root)
    const now = opts.now ?? Date.now
    assertRootIdentity(opts)
    // Reserve the attached control synchronously, before the first journal access: a handle is
    // one live route, so concurrent runs must not overwrite and later detach each other.
    const rootLease = attached?.acquire()
    let ended = false
    // A run that parked, failed to start or lost its journal is continued by a later one.
    const closePlaces = async () =>
      intake.environmentPlaces?.close(!ended || intake.persistence.failed || keepsRetained(opts))
    try {
      const opened = await openRunTree(opts, now)
      const unprovenStops =
        opened.resumeFrom === undefined
          ? []
          : await restoreEnvironments(intake.environmentPlaces, opts, now)
      const cascade = rootCascade(intake.controller, opts)
      // The breaker counts `down` settlements via a journal decorator, so it sees every child
      // failure without intercepting `scope.next()`. Tripping aborts the same controller.
      const breaker = createIntensityBreaker(opts, () => cascade.abort('intensity breaker tripped'))
      const journal = wrapJournalForBreaker(opts.journal, breaker)
      const scope = createRootScope<Out>(intake, opened, journal, now, cascade.cancelled)
      // The supervisor never `spawn`s on it, so the readout and join barrier are `Out`-agnostic.
      const openScope = scope as unknown as Scope<unknown>
      const ownerControl = runtimeOwnedScopeOwnerControl(root)
      if (ownerControl !== undefined) {
        bindScopeRetainedOwnerProvider(openScope, ownerControl.provider)
      }

      // Bind any attached RootHandle to THIS live run; detached again in the finally barrier.
      if (rootLease) {
        rootLease.bind({
          scope: openScope,
          cascadeAbort: (reason) =>
            cascade.abort(
              new RunCancellationReason('root-handle', reason ?? 'root handle aborted'),
            ),
          signal: pushRootSignal(cascade.abort),
          deliver: rootDeliver ? (message) => rootDeliver(message) !== false : () => false,
        })
      }

      const deadline = armRootDeadline(opened, opts, now, rootResultAccepted, cascade, () =>
        lastReportedActivityAt(root.progress?.()),
      )
      const decide = async () => {
        const executed = await executeRoot<Out>({
          run: () => rootAct(task, scope),
          scope: openScope,
          intake,
          opened,
          unprovenStops,
          cascade,
          deadline,
          now,
        })
        ended = true
        // Nothing opens an environment from here on, so no other run waits for the check below.
        await closePlaces()
        // The run's tree, not this process's: a resumed run carries the prior process's committed
        // nodes, so `tree` covers the work `spentTotal` bills for.
        intake.persistence.assertAvailable()
        const tree = runTree(scope)
        // A leak breaks `total ≡ free + reserved + committed`, so the winner path fails loud rather
        // than return an untrustworthy `spentTotal`; a NO-winner run reports it as an integrity
        // finding, since discarding a whole pursuit over cleanup bookkeeping is worse (#1181).
        const leakedReservations = opened.pool.openReservations()
        const settled =
          resultFromSettled === undefined || leakedReservations.length > 0
            ? executed
            : await finishStoppedRoot(executed, deadline, opts, cascade.cancelled, (workers) =>
                resultFromSettled(workers, scope),
              )
        return { ...settled, tree, leakedReservations }
      }
      // The run can be cancelled until its outcome is decided, and not after.
      const decided = await decide().finally(() => {
        cascade.detach()
        rootLease?.release()
      })
      return await settleRootResult<Out>({
        ...decided,
        controller: intake.controller,
        opts,
        pool: opened.pool,
        journal,
        breaker,
        deadline,
        now,
        runEpochMs: opened.runEpochMs,
        ...(opened.resumeFrom === undefined
          ? {}
          : { resumedAtMs: Date.parse(opened.runStartedAt) }),
        ...(opened.readWindow === undefined ? {} : { readWindow: opened.readWindow }),
      })
    } finally {
      await closePlaces()
      rootLease?.release()
    }
  }

  function attach(h: RootHandle<Out>): void {
    const control = rootControls.get(h as RootHandle<unknown>)
    if (!control) {
      throw new RuntimeRunStateError(
        'supervisor.attach: handle was not minted by createRootHandle (no control channel)',
      )
    }
    attached = control
  }

  return { run, attach }
}

/** ONE controller is the root scope's abort source: every cascade path (caller signal,
 *  RootHandle.abort, breaker trip, deadline) aborts it and the scope fans it out to each child. */
interface RootCascade {
  /** Whether a cascade path, not a persistence failure, aborted the controller. */
  readonly aborted: () => boolean
  readonly abort: (reason?: unknown) => boolean
  /** Aborts when someone cancels the run, also after its deadline has already aborted the root. */
  readonly cancelled: AbortSignal
  /** Stop listening to the caller's signal. */
  readonly detach: () => void
}

function rootCascade(controller: AbortController, opts: SupervisorOpts): RootCascade {
  let cascadeAborted = false
  const cancellation = new AbortController()
  // Bound to the run's limits: a caller's signal or RootHandle.abort runs it in the caller's
  // context, and every listener the cascade fires reads limits from the context it runs in.
  const cascadeAbort = bindRuntimeLimits((reason?: unknown): boolean => {
    if (reason instanceof RunCancellationReason) cancellation.abort(reason)
    if (controller.signal.aborted) return false
    cascadeAborted = true
    // The reason chains down to each child's abort signal.
    controller.abort(reason)
    return true
  })
  // `abortReason` keeps an `Error` reason's message, so `abort(new Error('why'))` settles as 'why'.
  const onCallerAbort = () => {
    const reason = opts.signal
      ? abortReason(opts.signal, 'caller signal aborted')
      : 'caller signal aborted'
    cascadeAbort(
      reason instanceof RunCancellationReason
        ? reason
        : new RunCancellationReason(
            'signal',
            typeof reason === 'string' ? reason : 'caller signal aborted',
          ),
    )
  }
  if (opts.signal) {
    if (opts.signal.aborted) onCallerAbort()
    else opts.signal.addEventListener('abort', onCallerAbort, { once: true })
  }
  return {
    aborted: () => cascadeAborted,
    abort: cascadeAbort,
    cancelled: cancellation.signal,
    detach: () => {
      if (opts.signal) opts.signal.removeEventListener('abort', onCallerAbort)
    },
  }
}

function createRootScope<Out>(
  intake: SupervisorRunIntake<unknown>,
  opened: OpenedRunTree,
  journal: ReturnType<typeof wrapJournalForBreaker>,
  now: () => number,
  runCancelled: AbortSignal,
): Scope<Out> {
  const { opts } = intake
  // The root's latest materialization: its first, or a later segment's (a seat, or a root segment).
  const priorRootMaterialization = opened.prior
    ?.filter(
      (event): event is Extract<SpawnEvent, { kind: 'materialized' | 'seat-materialized' }> =>
        (event.kind === 'materialized' || event.kind === 'seat-materialized') &&
        event.id === opts.runId,
    )
    .at(-1)?.receipt
  return createScope<Out>({
    parentId: opts.runId,
    root: opts.runId,
    pool: opened.pool,
    journal,
    blobs: opts.blobs,
    executors: opts.executors,
    seams: {},
    depth: 0,
    maxDepth: opts.maxDepth ?? DEFAULT_MAX_DEPTH,
    workerSlots: intake.slots,
    ...(intake.environmentPlaces === undefined
      ? {}
      : { environmentPlaces: intake.environmentPlaces }),
    ...(opts.reservationPolicy
      ? { reservationPolicy: opts.reservationPolicy, ownerBudget: opts.budget }
      : {}),
    ...(intake.deadlineCheckIn === undefined ? {} : { deadlineCheckIn: intake.deadlineCheckIn }),
    ...(intake.budgetStopHoldMs === undefined ? {} : { budgetStopHoldMs: intake.budgetStopHoldMs }),
    ...(opts.judgeWorker === undefined ? {} : { judgeWorker: opts.judgeWorker }),
    signal: intake.controller.signal,
    ...(opened.readWindow === undefined ? {} : { readWindow: opened.readWindow }),
    runCancelled,
    now,
    hooks: opts.hooks,
    ...(opts.retainedResume ? { retainedResume: opts.retainedResume } : {}),
    ...(opts.rootMaterialization?.declaration === 'deferred'
      ? {
          ownerMaterialization: {
            runtime: opts.rootMaterialization.runtime,
            authoredProfile: opts.rootMaterialization.authoredProfile,
            identity: opts.rootIdentity,
            attemptId: opened.rootAttemptId,
            requiredKnown: true,
            ...(priorRootMaterialization === undefined ? {} : { prior: priorRootMaterialization }),
          },
        }
      : {}),
    ...(opts.workerTrace ? { workerTrace: opts.workerTrace } : {}),
    ...(opts.workerTraceUnpropagated
      ? { workerTraceUnpropagated: opts.workerTraceUnpropagated }
      : {}),
    ...(opts.interactiveBindingDir ? { interactiveBindingDir: opts.interactiveBindingDir } : {}),
    ...(opened.resumeFrom ? { resumeFrom: opened.resumeFrom } : {}),
  })
}

interface RootDeadline {
  readonly atMs: number
  exceeded: boolean
  /** Clear the root timer and any accepted-result grace. */
  readonly clear: () => void
}

/** A root whose result was already accepted gets a bounded grace at the deadline to return it;
 *  cascading now would discard accepted work. Children carry the cutoff on their own timers. */
function armRootDeadline(
  { pool, readWindow }: Pick<OpenedRunTree, 'pool' | 'readWindow'>,
  opts: SupervisorOpts,
  now: () => number,
  rootResultAccepted: (() => boolean) | undefined,
  cascade: RootCascade,
  rootActivityAt: () => number | undefined,
): RootDeadline {
  let clearAcceptedGrace: (() => void) | undefined
  const deadline: RootDeadline = {
    atMs: pool.readout().deadlineMs,
    exceeded: false,
    clear: () => {
      clearRootDeadline?.()
      clearAcceptedGrace?.()
    },
  }
  const reachRootDeadline = (): void => {
    if (clearAcceptedGrace !== undefined) return
    if (rootResultAccepted?.() === true) {
      clearAcceptedGrace = armAcceptedResultGrace(rootActivityAt, () => {
        deadline.exceeded = cascade.abort(ROOT_DEADLINE_REASON)
      })
      return
    }
    deadline.exceeded = cascade.abort(ROOT_DEADLINE_REASON)
  }
  const stopsAtMs = readWindow?.untilMs ?? deadline.atMs
  if (stopsAtMs > 0 && now() >= stopsAtMs) reachRootDeadline()
  const clearRootDeadline =
    opts.budget.deadlineMs === undefined
      ? undefined
      : armDeadlineTimer(Math.max(0, stopsAtMs - now()), reachRootDeadline)
  return deadline
}

interface RootExecution {
  readonly run: () => Promise<unknown>
  readonly scope: Scope<unknown>
  readonly intake: SupervisorRunIntake<unknown>
  readonly opened: OpenedRunTree
  readonly unprovenStops: RunJoin['unprovenStops']
  readonly cascade: RootCascade
  readonly deadline: RootDeadline
  readonly now: () => number
}

interface RootSettled<Out> {
  readonly actOutcome: { ok: true; out: Out } | { ok: false; error: unknown }
  readonly executionAborted: boolean
  /** Whether the root's `act` was called: a deadline can pass before its workers are restored. */
  readonly rootStarted: boolean
  /** Whether every spawned child was ALREADY down at settle. Read before the join barrier, whose
   *  own teardown turns healthy children `down` and misreported a crashed driver as `all-children-down`. */
  readonly allChildrenDownAtSettle: boolean
  readonly teardownUnconfirmed: ReadonlyArray<UnconfirmedTeardown>
  /** The check of the finished workers' results threw (see `finishStoppedRoot`). */
  readonly finalCheck?: DriverRejection
}

/** Run the root's `act`, then hold the join barrier over every child it left. */
async function executeRoot<Out>(root: RootExecution): Promise<RootSettled<Out>> {
  const { scope, intake, cascade, deadline, now } = root
  const { controller, persistence, opts } = intake
  let actOutcome: RootSettled<Out>['actOutcome'] = {
    ok: false,
    error: new RuntimeRunStateError('supervisor: root execution did not start'),
  }
  const join: RunJoin = {
    scope,
    controller,
    opts,
    now,
    persistence,
    retainedAtSettlement: keepsRetained(opts) ? 'keep' : 'release',
    resumeFrom: root.opened.resumeFrom,
    unprovenStops: root.unprovenStops,
    teardownUnconfirmed: [],
    teardownSeq: 0,
  }
  let executionAborted = controller.signal.aborted
  let allChildrenDownAtSettle = false
  let parked = false
  let rootStarted = false
  try {
    await startScopeRecoveries(scope)
    intake.environmentPlaces?.recovered()
    const out = (await runAbortable(
      () => {
        rootStarted = true
        return raceRunParking(opts.runId, scope, persistence.seal, root.run)
      },
      controller.signal,
      'supervisor aborted',
    )) as Out
    actOutcome = { ok: true, out }
  } catch (error) {
    if (error instanceof RunParkedError && error.runId === opts.runId) {
      parked = true
      throw error
    }
    // act()'s rejection is the PRIMARY error, captured before the join barrier can overwrite it.
    actOutcome = { ok: false, error }
  } finally {
    // Close admission BEFORE the drain: a background supervisor-tool invocation that outlived its
    // response fence can still `spawn` in-process during the barrier. One did,
    // 309 ms after the drain, and `assertNoOpenTickets` destroyed a 63-child run over it.
    closeScopeAdmission(scope)
    executionAborted = controller.signal.aborted
    allChildrenDownAtSettle = allSpawnedChildrenDown(runTree(scope))
    // A child inherits the root cutoff and can settle the root act on that exact timer turn,
    // before the root timer fires. Keep the deadline cause from the shared clock, unless a
    // caller/breaker abort already won.
    if (!controller.signal.aborted && deadline.atMs > 0 && now() >= deadline.atMs) {
      deadline.exceeded = true
    }
    deadline.clear()
    // #741: a root that DIED did not make its children unhealthy. When not cancelled,
    // `childSettleGraceMs` lets live children finish before the cascade, bounded by the run's
    // deadline. It covers a root that RETURNED with children live too (a harness root ends its
    // turn when it stops speaking; 7 of 17 lead runs tore children down at zero
    // tokens). `drainLiveChildren` returns at once when nothing is live.
    if (!parked) {
      // In a read window the children that still read get the rest of it, whatever grace is set.
      const { readWindow } = root.opened
      const settleGraceMs = controller.signal.aborted
        ? 0
        : readWindow !== undefined
          ? Math.max(0, readWindow.untilMs - now())
          : boundedSettleGrace(opts.childSettleGraceMs, deadline.atMs, now)
      try {
        await joinRunChildren(join, settleGraceMs)
      } catch (error) {
        if (actOutcome?.ok !== false) actOutcome = { ok: false, error }
      }
      if (rootStarted && !persistence.failed) {
        try {
          await finalizeScopeOwnerMaterialization(scope)
        } catch (error) {
          if (actOutcome?.ok !== false) actOutcome = { ok: false, error }
        }
      }
      if (persistence.failed) {
        // A failed journal proves no terminal outcome: join local observers and admitted writes;
        // retained providers keep their invocation alive.
        await waitForScopeChildren(scope)
        await persistence.drain()
      }
    } else {
      // Parking keeps the provider environment, but must join its capture and stop this
      // coordinator's evidence retry loop before handing the run back to its keeper.
      await scopeRetainedOwnerCheckpointing(scope)
      await scopeRetainedOwnerSettled(scope)
    }
    // Explicit cancellation can arrive during the join barrier; its cleanup abort is distinct.
    executionAborted ||= cascade.aborted()
  }
  return {
    actOutcome,
    executionAborted,
    rootStarted,
    allChildrenDownAtSettle,
    teardownUnconfirmed: join.teardownUnconfirmed,
  }
}

/**
 * The deadline stops the root's turn, not work already handed in: the root's own accepted result
 * first, then what its workers finished. A worker settles `done` after the deadline only when its
 * result was accepted, its work had ended before it, or it finished while no supervisor ran and was
 * read back (`FinishedReadBack`). Every such row counts, and the root's own check decides. That
 * check gets the time an accepted turn gets to end. When it gives no answer the run still ends on
 * its deadline, with the reason beside it.
 */
async function finishStoppedRoot<Out>(
  settled: RootSettled<Out>,
  deadline: RootDeadline,
  opts: SupervisorOpts,
  cancelled: AbortSignal,
  resultFrom: (workers: ReadonlyArray<FinalizerSettled>) => Promise<Out | undefined>,
): Promise<RootSettled<Out>> {
  const { actOutcome, executionAborted } = settled
  // A root whose loop saw the deadline itself returns `undefined` when work was still open.
  const undecided = executionAborted || !actOutcome.ok || actOutcome.out === undefined
  if (!deadline.exceeded || !undecided) return settled
  const workers = settledWorkers((await opts.journal.loadTree(opts.runId)) ?? [], opts.runId)
  const limit = linkAbort(cancelled)
  const clearLimit = armAcceptedResultGrace(
    () => undefined,
    () => limit.abort('the check of the finished results gave no answer in time'),
  )
  try {
    const out = await runAbortable(() => resultFrom(workers), limit.signal, 'run cancelled')
    return out === undefined
      ? settled
      : { ...settled, actOutcome: { ok: true, out }, executionAborted: false }
  } catch (error) {
    return cancelled.aborted ? settled : { ...settled, finalCheck: { error } }
  } finally {
    clearLimit()
    limit.release()
  }
}

/** The root's workers as its finalizer reads them. An analyst reviews work and delivers none, and
 *  what settled before the latest reopen of a settled run is what the operator asked to go beyond. */
function settledWorkers(
  events: ReadonlyArray<SpawnEvent>,
  runId: string,
): ReadonlyArray<FinalizerSettled> {
  const assigned = new Set<string>()
  const workers = new Map<string, FinalizerSettled>()
  for (const event of events) {
    if (event.kind === 'spawned') {
      if (event.parent === runId && !event.assignmentId?.startsWith('analyst:'))
        assigned.add(event.id)
    } else if (event.kind === 'reopened') {
      if (event.id === runId && event.prior !== undefined) workers.clear()
    } else if (event.kind === 'settled' && assigned.has(event.id)) {
      workers.set(event.id, {
        id: event.id,
        status: event.status,
        ...(event.verdict === undefined
          ? {}
          : { score: event.verdict.score, valid: event.verdict.valid }),
        ...(event.outRef === undefined ? {} : { outRef: event.outRef }),
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      })
    }
  }
  return [...workers.values()]
}

interface RootSettlement<Out> extends RootSettled<Out> {
  readonly controller: AbortController
  readonly opts: SupervisorOpts
  readonly pool: BudgetPool
  readonly journal: ReturnType<typeof wrapJournalForBreaker>
  readonly breaker: IntensityBreaker
  readonly deadline: RootDeadline
  readonly now: () => number
  readonly runEpochMs: number
  /** When this process took the run over. Absent for a run it began. */
  readonly resumedAtMs?: number
  readonly readWindow?: ReadWindow
  readonly tree: ReturnType<typeof runTree>
  readonly leakedReservations: ReturnType<BudgetPool['openReservations']>
}

async function settleRootResult<Out>(settled: RootSettlement<Out>): Promise<SupervisedResult<Out>> {
  const { actOutcome, controller, pool, teardownUnconfirmed } = settled
  if (controller.signal.reason instanceof RunCancellationReason) return noWinner(settled)
  if (actOutcome.ok) {
    if (settled.executionAborted) return noWinner(settled)
    const out = actOutcome.out
    // A `winner` MUST carry a real `Out`: a driver that selected nothing returns `undefined`,
    // which is a no-winner, never a best-effort coercion (Foreman's 0/18 lesson).
    if (out !== undefined) {
      // The one arm claiming a trustworthy `spentTotal` beside an output asserts the invariant.
      pool.assertNoOpenTickets()
      const outRef = contentAddress(out)
      await settled.opts.blobs.put(outRef, out)
      // ONE ledger: `settled` events carry child WORK, `metered` events the drivers' OWN inference;
      // `spentTotal` is their sum and the breakdown keeps the two separable.
      const accounting = await terminalAccounting(
        settled.journal,
        settled.opts.runId,
        settled.now() - settled.runEpochMs,
        settled.opts.requestedProfile,
      )
      return {
        kind: 'winner',
        out,
        outRef,
        tree: accounting.tree,
        spentTotal: accounting.spentTotal,
        usage: accounting.usage,
        providerModel: accounting.providerModel,
        ...(onlyRead(settled)
          ? { resultAfterDeadline: new Date(settled.deadline.atMs).toISOString() }
          : {}),
        ...closedDollarLimit(pool),
        ...(teardownUnconfirmed.length > 0 ? { teardownUnconfirmed } : {}),
        ...(accounting.secretsLeft.length > 0 ? { secretsLeft: accounting.secretsLeft } : {}),
        ...(accounting.gaps.length > 0 ? { spendGaps: accounting.gaps } : {}),
        fleetYield: accounting.fleetYield,
        spentSplit: accounting.spentSplit,
        ...(isNonEmptySpend(accounting.driverInference)
          ? {
              spentBreakdown: {
                driverInference: accounting.driverInference,
                childWork: accounting.childWork,
              },
            }
          : {}),
      }
    }
    return noWinner(settled)
  }

  // act() rejected: lifecycle state decides first (breaker, then abort, then budget exhaustion);
  // only otherwise is the rejection itself the reason, whatever became of the children.
  return noWinner(settled, { error: actOutcome.error })
}

function closedDollarLimit(pool: BudgetPool): { readonly dollarLimit?: string } {
  const { usdStop } = pool.readout()
  return usdStop === undefined ? {} : { dollarLimit: usdStop }
}

/** Whether this process took the run over but could only read finished turns, because the deadline
 *  passed before its root started. */
function onlyRead({
  readWindow,
  resumedAtMs,
  rootStarted,
}: Pick<RootSettlement<unknown>, 'readWindow' | 'resumedAtMs' | 'rootStarted'>): boolean {
  return resumedAtMs !== undefined && (readWindow !== undefined || !rootStarted)
}

/** The turns an earlier process sent that this run ended without reading back. A root that started
 *  before its deadline went on with them, so its later deadline is a plain timeout. */
async function unreadAtDeadline(
  settled: Pick<
    RootSettlement<unknown>,
    'journal' | 'opts' | 'readWindow' | 'resumedAtMs' | 'rootStarted'
  >,
): Promise<DriverRejection | undefined> {
  const { journal, opts, resumedAtMs } = settled
  if (resumedAtMs === undefined || !onlyRead(settled)) return undefined
  const unread = await describeUnreadTurns(journal, opts.runId, resumedAtMs, ROOT_DEADLINE_REASON)
  return unread === undefined ? undefined : { error: new RuntimeRunStateError(unread) }
}

/** A no-winner still carries `spentTotal`, summed off the SAME journal the winner path reads. */
async function noWinner<Out>(
  settled: RootSettlement<Out>,
  rejection?: DriverRejection,
): Promise<SupervisedResult<Out>> {
  const { controller, teardownUnconfirmed, leakedReservations } = settled
  const accounting = await terminalAccounting(
    settled.journal,
    settled.opts.runId,
    settled.now() - settled.runEpochMs,
    settled.opts.requestedProfile,
  )
  const { tree, spentTotal, gaps, secretsLeft, seatWaits, providerModel, fleetYield } = accounting
  const { usage, spentSplit } = accounting
  const common = {
    kind: 'no-winner' as const,
    tree,
    downCount: settled.breaker.downCount(),
    spentTotal,
    usage,
    providerModel,
    ...closedDollarLimit(settled.pool),
    ...(teardownUnconfirmed.length > 0 ? { teardownUnconfirmed } : {}),
    ...(leakedReservations.length > 0 ? { leakedReservations } : {}),
    ...(secretsLeft.length > 0 ? { secretsLeft } : {}),
    ...(seatWaits.length > 0 ? { seatWaits } : {}),
    ...(gaps.length > 0 ? { spendGaps: gaps } : {}),
    fleetYield,
    spentSplit,
  }
  // Lifecycle causes outrank the driver's own rejection; `undefined` means they explain nothing.
  const lifecycle = classifyNoWinner(
    settled.executionAborted,
    settled.pool,
    settled.opts,
    settled.breaker,
    settled.deadline.exceeded,
    settled.allChildrenDownAtSettle,
  )
  if (controller.signal.reason instanceof RunCancellationReason) {
    const cancellation = controller.signal.reason
    return {
      ...common,
      reason: 'cancelled',
      source: cancellation.source,
      cancellationReason: cancellation.message,
      ...(cancellation.operationId === undefined ? {} : { operationId: cancellation.operationId }),
      ...(cancellation.operator === undefined ? {} : { operator: cancellation.operator }),
    }
  }
  // Every worker being down does not explain a driver that itself threw, and naming only the workers
  // drops the driver's error from the record. A tripped breaker still owns the abort it raised.
  const driverThrew =
    rejection !== undefined && lifecycle === 'all-children-down' && !settled.breaker.tripped()
  if (lifecycle !== undefined && !driverThrew) {
    const finalCheck =
      settled.finalCheck ?? (lifecycle === 'deadline' ? await unreadAtDeadline(settled) : undefined)
    return {
      ...common,
      reason: lifecycle,
      ...(finalCheck === undefined ? {} : { finalCheckError: describeRejection(finalCheck.error) }),
    }
  }
  // The driver threw and nothing above explains it: the driver is the fault (the only `error` arm).
  if (rejection !== undefined) {
    return { ...common, reason: 'driver-failed', error: describeRejection(rejection.error) }
  }
  // Residual: completed under budget, selected nothing usable, every lifecycle cause ruled out.
  // A root that never spawned is named so: `all-children-down` with nothing spawned sent readers
  // looking at the fleet instead of the root; and on the 2026-09-20 corpus 46 of 57 runs with
  // that reason had zero down children in their own `fleetYield`.
  if (fleetYield.spawned === 0) return { ...common, reason: 'no-children-spawned' }
  return { ...common, reason: 'no-result-selected' }
}
