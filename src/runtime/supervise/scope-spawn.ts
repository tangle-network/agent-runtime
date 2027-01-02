import { contentAddress } from '../../durable/content-address'
import { ValidationError } from '../../errors'
import { bindRuntimeLimits } from '../runtime-limits'
import { chargedTokens, unreportedSpend, zeroSpend } from '../util'
import { runAbortable } from './abortable'
import {
  budgetLeases,
  type ReservationHolder,
  type ReservationShortfall,
  type ReservationTicket,
} from './budget'
import {
  armDeadlineTimer,
  boundedChildDeadlineAt,
  CHILD_DEADLINE_REASON,
  deadlineHandInLeadMs,
  isDeadlineAbortReason,
  recoveredChildDeadlineAt,
} from './deadline'
import type { EnvironmentPlace, EnvironmentRelease } from './environment-places'
import { executableAgentSpecSnapshot } from './executable-spec'
import { FinishedReadBack } from './finished-read-back'
import { applyMachineReport, type WorkerReach } from './machine-wait'
import { newExecutionAttemptId } from './materialization'
import { isLiveNodeStatus } from './node-status'
import { withBudgetResources } from './resources'
import { BUDGET_CONTINUATION_TASK, type RetainedChildRecovery } from './retained-executor'
import { treeMoney } from './run-money'
import { createChildMaterialization } from './scope-child-materialization'
import { createChildRetention } from './scope-child-retention'
import {
  type AdmittedChild,
  bindInteractiveWorker,
  childExecutorContext,
  childHandle,
  commitSpawnRecord,
  type HeldContinuation,
  handOverContinuation,
  liveChildRecord,
  notifyChildSpawned,
  recordChildCancellation,
  resolveChildSettlement,
} from './scope-child-start'
import type { DeferredOwnerSlot, LiveChild, PreSeqSettled, ScopeArgs } from './scope-contract'
import { runChild } from './scope-execution'
import {
  deriveNodeExecutionIdentity,
  isAgentSpec,
  isCompleteIdentity,
  sameNodeExecutionIdentity,
} from './scope-identity'
import { ScopeKeyRegistry } from './scope-key-registry'
import { detachedSnapshot } from './snapshot'
import { traceRootWriter } from './trace-root'
import { runtimeOwnedNestedDriverTreeRoot } from './tree-key'
import type {
  Agent,
  AgentSpec,
  Executor,
  ExecutorContext,
  Handle,
  HeldRelease,
  NodeExecutionIdentity,
  NodeId,
  Settled,
  SpawnOpts,
  SpawnPrior,
  SpawnRejection,
} from './types'
import { deferSlot, type openSlotGroup, type SlotPermit, type WorkerSlots } from './worker-slots'

interface ScopeSpawnerDeps {
  args: ScopeArgs
  children: Map<NodeId, LiveChild>
  slotGroup: ReturnType<typeof openSlotGroup>
  workerSlots: WorkerSlots
  ownerFloor: { tokens: number; iterations: number; usd?: number } | undefined
  now: () => number
  isAdmissionClosed: () => boolean
  checkInAtTimeBox: (id: NodeId, signal: AbortSignal, stop: () => void) => (() => void) | undefined
  handInBeforeTimeBox: (id: NodeId, msLeft: number) => boolean
  tellReach: (reach: WorkerReach) => void
  releaseHeld: (child: LiveChild, reason: HeldRelease) => Promise<boolean>
  /** Give back what a settled child's environments still hold of the run's places. */
  releaseEnvironment: (child: LiveChild) => Promise<EnvironmentRelease>
  watchSettlement: (child: LiveChild) => void
  publishSettlement: (child: LiveChild, settlement: PreSeqSettled) => Promise<unknown>
}

type SpawnResult<C> =
  | { ok: true; handle: Handle<C>; prior?: SpawnPrior<C> }
  | {
      ok: false
      reason: SpawnRejection
      shortfalls?: readonly ReservationShortfall[]
      priorId?: NodeId
    }

/** The agent a spawn runs, prepared far enough to compare its identity with the journal. */
interface PreparedAgent<C> {
  readonly agent: Agent<unknown, C>
  readonly spec: AgentSpec
  readonly identity: NodeExecutionIdentity | undefined
}

/** One spawn call in flight: its detached inputs and the agent once it is prepared. */
interface SpawnRequest<C> {
  readonly agentOrFactory: Agent<unknown, C> | (() => Agent<unknown, C>)
  readonly task: unknown
  readonly opts: SpawnOpts
  readonly recovery: RetainedChildRecovery | undefined
  prepared?: PreparedAgent<C>
}

/** What a spawn resumes from: a retried down node, or the environment that a settled one held. */
interface KeyedReuse<C> {
  readonly prior?: SpawnPrior<C>
  readonly continuing?: HeldContinuation
}

/** The executor factory admission resolved for a spawn. */
interface ResolvedExecutor<C> {
  readonly succeeded: true
  readonly value: (spec: AgentSpec, ctx: ExecutorContext) => Executor<C>
}

/** Cleanup a failed start must run for what it already armed. */
interface StartCleanup {
  cascadeAbort?: () => void
  clearChildDeadline?: () => void
  closeReadBack?: () => void
}

/** Own child admission, keyed identity and executor startup. */
export function createScopeSpawner<Out>(deps: ScopeSpawnerDeps) {
  const spawner = new ScopeSpawner<Out>(deps)
  return {
    spawn: spawner.spawn,
    recordKeyedSettlement: spawner.keys.recordSettlement,
    holdsKey: (key: string) => spawner.keys.get(key) !== undefined,
    counts: spawner.counts,
  }
}

class ScopeSpawner<Out> {
  readonly keys: ScopeKeyRegistry<Out>
  readonly counts = { live: 0, queued: 0 }
  private spawnOrdinal: number
  private progressSeq = 0

  constructor(private readonly deps: ScopeSpawnerDeps) {
    this.keys = new ScopeKeyRegistry<Out>(deps.args.resumeFrom, deps.children)
    this.spawnOrdinal = deps.args.resumeFrom ? deps.args.resumeFrom.maxSpawnOrdinal + 1 : 0
  }

  readonly spawn = <C extends Out>(
    agentOrFactory: Agent<unknown, C> | (() => Agent<unknown, C>),
    rawTask: unknown,
    rawOpts: SpawnOpts,
    recovery?: RetainedChildRecovery,
  ): SpawnResult<C> => {
    const { args } = this.deps
    // Original recovery is bookkeeping: its child inherits this abort, so runChild invokes no work.
    if (args.signal.aborted && recovery === undefined) return { ok: false, reason: 'scope-aborted' }
    // The run reached its join barrier: no later child can be joined, released, or selected over.
    // Distinct from an abort — nothing cancelled this run (see `closeScopeAdmission`).
    if (this.deps.isAdmissionClosed()) return { ok: false, reason: 'scope-settled' }
    const request: SpawnRequest<C> = {
      agentOrFactory,
      task: detachedSnapshot(rawTask, 'scope.spawn task'),
      opts: detachedSnapshot(rawOpts, 'scope.spawn options'),
      recovery,
    }
    const reuse = this.resolveKeyedReuse(request)
    if ('ok' in reuse) return reuse
    if (recovery) this.assertRecoveryMatches(request, recovery)
    // A read window only reads what was already sent. Claiming a recovered worker starts nothing.
    else if (args.readWindow !== undefined) return { ok: false, reason: 'scope-aborted' }
    if (args.maxDepth !== undefined && args.depth >= args.maxDepth) {
      return { ok: false, reason: 'depth-exceeded' }
    }
    // Seal concrete profiles before admission; construct lazy factories only after funding.
    if (typeof agentOrFactory !== 'function') prepareOnce(request)
    const reservation = this.reserve(request)
    if (!reservation.ok) {
      return {
        ok: false,
        reason: reservation.reason,
        ...(reservation.shortfalls === undefined ? {} : { shortfalls: reservation.shortfalls }),
      }
    }
    const resolved = this.resolveExecutorFactory(request, reservation.ticket)
    if (resolved === 'invalid-identity') return { ok: false, reason: 'invalid-identity' }
    // A recovered execution already runs remotely, so it takes a slot past the bound. A child
    // that waits for budget asks for its slot only once the budget is granted, so it never holds
    // a slot that the children it waits on need.
    const budgetGranted = reservation.granted
    const acquire = () =>
      this.deps.slotGroup.acquire(args.depth + 1, { force: recovery !== undefined })
    const permit = budgetGranted === undefined ? acquire() : deferSlot(budgetGranted, acquire)
    return this.start(request, reuse, reservation.ticket, budgetGranted, resolved, permit)
  }

  /** A key is an identity claim: an in-doubt start refuses before touching a lazy factory, and
   *  every other reuse compares the prepared identity with the journal; completed or recovered
   *  keys run nothing. */
  private resolveKeyedReuse<C extends Out>(
    request: SpawnRequest<C>,
  ): KeyedReuse<C> | SpawnResult<C> {
    const { opts, recovery } = request
    if (opts.returnTo !== undefined) {
      if (opts.key !== undefined)
        throw new ValidationError(
          'scope.spawn: `returnTo` takes no `key`: a key names work that is done once, and a worker ' +
            'that is called back works again',
        )
      return this.resolveReturn(request, opts.returnTo)
    }
    if (opts.key === undefined) return {}
    const existing = this.keys.get(opts.key)
    if (existing?.state === 'in-doubt' && recovery?.spawned.id !== existing.id) {
      // No terminal receipt does not prove the remote execution stopped: no replacement beside it.
      return { ok: false, reason: 'in-doubt', priorId: existing.id }
    }
    if (existing === undefined) return {}
    const prepared = prepareOnce(request)
    if (!isCompleteIdentity(prepared.identity)) {
      return { ok: false, reason: 'invalid-identity' }
    }
    if (!sameNodeExecutionIdentity(existing.identity, prepared.identity)) {
      return { ok: false, reason: 'key-conflict' }
    }
    if (existing.state === 'live') {
      const handle = this.keys.claimRecovered(opts.key, existing.id) as Handle<C> | undefined
      if (handle === undefined) return { ok: false, reason: 'duplicate-key' }
      return { ok: true, handle, prior: { state: 'recovered', priorId: existing.id } }
    }
    if (existing.state === 'down') {
      return { prior: { state: 'retried', priorId: existing.id, reason: existing.reason } }
    }
    if (existing.state !== 'done') return {}
    // A result that ended over its budget, whose environment is still held, continues in a new
    // node when the caller asks for it; any other committed result is returned as it stands.
    const from = this.deps.children.get(existing.id)
    const admission =
      opts.continueHeld === true && existing.settled.budgetViolation !== undefined
        ? from?.held !== undefined
          ? from.readEnvironmentAdmission?.()
          : undefined
        : undefined
    if (from?.held === undefined || admission === undefined) {
      return {
        ok: true,
        handle: existing.settled.handle as Handle<C>,
        prior: {
          state: 'completed',
          settled: existing.settled as Settled<C> & { kind: 'done' },
        },
      }
    }
    return {
      continuing: { from, admission, held: from.held },
      prior: {
        state: 'continued',
        priorId: existing.id,
        environmentId: from.held.continuation.environmentId,
      },
    }
  }

  /** The finished child that this spawn calls back, with what it kept. */
  private resolveReturn<C extends Out>(request: SpawnRequest<C>, id: NodeId): KeyedReuse<C> {
    const from = this.deps.children.get(id)
    const held = from?.held?.returnable ? from.held : undefined
    const admission = from?.readEnvironmentAdmission?.()
    const profile = prepareOnce(request).identity?.profileDigest
    if (from === undefined || held === undefined || admission === undefined)
      throw new ValidationError(`scope.spawn: worker '${id}' keeps no computer to go on in`)
    if (profile === undefined || profile !== from.identity?.profileDigest)
      throw new ValidationError(`scope.spawn: worker '${id}' goes on only with its own profile`)
    return {
      continuing: { from, admission, held },
      prior: {
        state: 'continued',
        priorId: id,
        environmentId: held.continuation.environmentId,
      },
    }
  }

  /** Whether a finished child of this scope could still get another round. */
  private takesMoreWork(): boolean {
    const { args, isAdmissionClosed } = this.deps
    if (args.signal.aborted || args.readWindow !== undefined || isAdmissionClosed()) return false
    const { usdStop, tokensCapped, tokensLeft } = args.pool.readout()
    return usdStop === undefined && (tokensCapped === false || tokensLeft > 0)
  }

  private assertRecoveryMatches<C extends Out>(
    request: SpawnRequest<C>,
    recovery: RetainedChildRecovery,
  ): void {
    const prepared = prepareOnce(request)
    if (
      recovery.spawned.parent !== this.deps.args.parentId ||
      this.deps.children.has(recovery.spawned.id) ||
      !prepared.identity ||
      !recovery.spawned.identity ||
      !sameNodeExecutionIdentity(prepared.identity, recovery.spawned.identity) ||
      contentAddress(request.opts.budget) !== contentAddress(recovery.spawned.budget)
    ) {
      throw new ValidationError('scope recovery does not match its original admitted child')
    }
  }

  /**
   * Fresh work reserves current funds before constructing a lazy factory. An original retained
   * invocation may queue without holding funds until a real settlement covers its ceiling.
   */
  private reserve<C extends Out>({ opts, recovery }: SpawnRequest<C>) {
    const { args, ownerFloor } = this.deps
    const assignment = opts.assignmentId ?? opts.key
    const holder: ReservationHolder = {
      ...(assignment === undefined ? {} : { assignment }),
      label: opts.label,
      stage: 'admitted',
    }
    const lease = budgetLeases.get(args.pool)
    if (recovery && lease)
      return lease.recover(opts.budget, holder, recovery.spawned.id, ownerFloor)
    return args.pool.reserve(opts.budget, holder, {
      wait: recovery !== undefined,
      ...(!recovery && ownerFloor ? { keep: ownerFloor } : {}),
    })
  }

  /**
   * Resolve the leaf executor through the open registry after budget admission. If preparation
   * fails, refund the reservation here because runChild never receives it.
   */
  private resolveExecutorFactory<C extends Out>(
    request: SpawnRequest<C>,
    ticket: ReservationTicket,
  ): ResolvedExecutor<C> | 'invalid-identity' {
    const { args } = this.deps
    const { opts, recovery } = request
    try {
      const { spec, identity } = prepareOnce(request)
      if (opts.key !== undefined && !isCompleteIdentity(identity)) {
        args.pool.reconcile(ticket, withBudgetResources(zeroSpend(), opts.budget, true))
        return 'invalid-identity'
      }
      const outcome = recovery
        ? {
            succeeded: true as const,
            value: recovery.factory as (spec: AgentSpec, ctx: ExecutorContext) => Executor<C>,
          }
        : args.executors.resolve<C>(spec)
      if (!outcome.succeeded) throw new ValidationError(`scope.spawn: ${outcome.error}`)
      return outcome
    } catch (error) {
      args.pool.reconcile(ticket, withBudgetResources(zeroSpend(), opts.budget, true))
      throw error
    }
  }

  /**
   * A synchronous startup failure refunds its ticket before runChild takes ownership.
   */
  private start<C extends Out>(
    request: SpawnRequest<C>,
    reuse: KeyedReuse<C>,
    ticket: ReservationTicket,
    budgetGranted: Promise<void> | undefined,
    resolved: ResolvedExecutor<C>,
    permit: SlotPermit,
  ): SpawnResult<C> {
    const { args } = this.deps
    const cleanup: StartCleanup = {}
    try {
      return this.startChild(request, reuse, ticket, budgetGranted, resolved, permit, cleanup)
    } catch (err) {
      this.releaseStart(permit, cleanup)
      args.pool.reconcile(ticket, withBudgetResources(zeroSpend(), request.opts.budget, true))
      throw err
    }
  }

  private startChild<C extends Out>(
    request: SpawnRequest<C>,
    reuse: KeyedReuse<C>,
    ticket: ReservationTicket,
    budgetGranted: Promise<void> | undefined,
    resolved: ResolvedExecutor<C>,
    permit: SlotPermit,
    cleanup: StartCleanup,
  ): SpawnResult<C> {
    const { args, children, now } = this.deps
    const { recovery, opts } = request
    const child = this.admit(request, reuse, ticket)
    child.admission.reservation = budgetLeases.get(args.pool)?.reservation(ticket)
    const { id, continuing } = child
    const controller = this.armChildAbort(child, cleanup, () => executor)
    const deferredOwner: DeferredOwnerSlot = {}
    const place = args.environmentPlaces?.of(id, args.depth + 1)
    if (place !== undefined && continuing !== undefined)
      args.environmentPlaces!.of(continuing.from.id, args.depth + 1).handOver(place)
    // Resolved per spawn: the spawning node's span is opened by the `agent.spawn` hook, so lazy
    // reading assumes no hook ordering. No resolver (untraced) means no seam.
    const workerTrace = args.workerTrace?.(args.parentId)
    const { recoveryReady, markRecoveryReady } = recoveryReadyGate(recovery, budgetGranted)
    // Built before the retained seam, which cites it before the live child exists.
    const traceRoots = traceRootWriter(args.blobs, id)
    const money = treeMoney(this.deps.workerSlots)
    const retention = createChildRetention({
      args,
      ticket,
      controller,
      id,
      ordinal: child.ordinal,
      attemptId: child.attemptId,
      identity: child.identity,
      recovery,
      opts,
      now,
      traceRoots,
      markRecoveryReady,
      admission: child.admission,
      readLive: () => live,
      completeEvidence: async () => materialization.complete(),
      money,
    })
    // An executor that needs no machine reports none: its first step, then its first activity, are
    // when its inbox can be open.
    const tellReachable = () => {
      if (isLiveNodeStatus(live.status) && live.machineWait === undefined)
        this.deps.tellReach({ id, state: 'reachable' })
    }
    let active = false
    const reachableOnce = () => {
      if (active) return
      active = true
      tellReachable()
    }
    const ctx = childExecutorContext(args, child, controller, {
      workerSlots: this.deps.workerSlots,
      permit,
      place,
      deferredOwner,
      workerTrace,
      retainedContext: retention.retainedContext,
      now,
      onProgress: (event) => {
        live.events.append(event, now())
        reachableOnce()
      },
      onMachine: (report) => applyMachineReport(live, report, now(), this.deps.tellReach),
      onTurnEnded: (ended) => {
        live.turnEnded = ended
      },
    })
    const executor = resolved.value(child.spec, ctx) as Executor<C>
    const ownedTreeRoot = runtimeOwnedNestedDriverTreeRoot(executor, args.root, id)
    if (
      recovery &&
      (!executor.recover ||
        executor.runtime !== recovery.spawned.runtime ||
        ownedTreeRoot !== recovery.spawned.ownedTreeRoot)
    ) {
      throw new ValidationError(
        'scope recovery executor does not preserve its runtime, recovery method, or owned tree',
      )
    }
    const handle = childHandle<C>(child, children, controller)
    const live = liveChildRecord(args, child, executor, {
      granted: permit.granted,
      counts: this.counts,
      controller,
      ownedTreeRoot,
      traceRoots,
      recoveryReady,
      readEnvironmentAdmission: retention.readEnvironmentAdmission,
      mayReturn: opts.returnable
        ? () => !controller.signal.aborted && this.takesMoreWork()
        : undefined,
      now,
    })
    recordChildCancellation(live, executor, controller)
    child.admission.onStatus = (status) => {
      live.status = status === 'running' && live.machineWait !== undefined ? 'acquiring' : status
    }
    child.admission.onSeat = (open) => {
      if (open) tellReachable()
      else this.deps.tellReach({ id, state: 'seat-paused' })
    }
    child.admission.onStarted = () => setImmediate(tellReachable)
    children.set(id, live)
    this.counts.live++
    if (live.status === 'queued') this.counts.queued++
    if (opts.key !== undefined) {
      this.keys.markLive(opts.key, id, child.identity as NodeExecutionIdentity, recovery && handle)
    }
    const spawnCommitted = recovery
      ? Promise.resolve()
      : commitSpawnRecord(args, child, executor, ownedTreeRoot, workerTrace, now)
    live.recorded = spawnCommitted
    const materialization = createChildMaterialization({
      args,
      spawnCommitted,
      identity: child.identity,
      spec: child.spec,
      executor,
      deferredOwner,
      attemptId: child.attemptId,
      id,
      recovery,
      live,
      ordinal: child.ordinal,
      now,
    })
    const executionReady = this.grantChild(
      child,
      live,
      controller,
      cleanup,
      materialization.ready,
      budgetGranted,
      permit,
      // A recovered manager can wait only for a child it has not adopted yet, so recovered nodes
      // take a place no earlier than their next create.
      recovery === undefined && place?.expected ? place : undefined,
    )
    if (!recovery) notifyChildSpawned(args, child, executor, now)
    if (continuing !== undefined) handOverContinuation(continuing)

    // A child that was cancelled, or whose deadline passed while the run was down, starts from what
    // its last settlement recorded, unless its result is read back.
    const reopenedSpend =
      recovery !== undefined && (args.signal.aborted || recovery.cancellation !== undefined)
        ? args.resumeFrom?.events
            ?.flatMap((event) =>
              event.id === id && event.kind === 'reconciled' ? [event.spent] : [],
            )
            .at(-1)
        : undefined
    const readBack = child.admission.readBack?.decided !== undefined
    // A thrown executor (or a real abort) is TYPED into a `down` record by `runChild`, never
    // re-thrown, so one failing child never rejects the cursor.
    const childRun = runChild(
      live,
      executor,
      controller,
      // A recovered continuation replays its own invocation's task, and a keyed continuation
      // tells the held session to go on; the spawn identity above stays the node's original task.
      recovery?.continuation?.task ??
        (continuing === undefined || opts.returnTo !== undefined
          ? request.task
          : BUDGET_CONTINUATION_TASK),
      opts,
      args.pool,
      ticket,
      args.blobs,
      now,
      args.journal,
      args.root,
      () => this.progressSeq++,
      executionReady,
      {
        complete: async () => materialization.complete(),
        fail: async () => materialization.fail(),
      },
      child.admission,
      recovery !== undefined,
      retention.closeRetainedWrites,
      budgetGranted,
      permit.ready,
      // The provider's usage counts from this execution's start, so a read-back adds it to none.
      (readBack ? undefined : reopenedSpend) ?? recovery?.continuation?.priorSpent,
      child.startedAt,
    )
    if (readBack && reopenedSpend !== undefined)
      live.spent = detachedSnapshot(reopenedSpend, 'prior committed usage')
    // A manager's own turns join in its driver loop. A worker is at work from its machine to its end.
    if (ownedTreeRoot === undefined) {
      const refused = () =>
        live.refusedForMoneyAt !== undefined &&
        chargedTokens(live.spent.tokens) <= live.refusedForMoneyAt
      const leave = money.join(
        () =>
          live.status === 'running' &&
          !live.executorDone &&
          live.machineWait === undefined &&
          !refused(),
      )
      // Both arms: a rejection left to this second reader alone would end the process.
      const left = () => leave(!refused())
      childRun.then(left, left)
    }
    // `runChild` owns the ticket from here: a leak at the join barrier is a child that never settled.
    args.pool.attribute(ticket, { stage: 'executing' })
    const interactiveBindingCommitted = bindInteractiveWorker(
      args,
      live,
      opts.label,
      childRun,
      controller.signal,
      spawnCommitted,
      now,
    )
    this.trackSettlement(
      live,
      childRun,
      interactiveBindingCommitted,
      retention.holdMs,
      permit,
      cleanup,
      place,
    )
    return { ok: true, handle, ...(reuse.prior ? { prior: reuse.prior } : {}) }
  }

  /** Publish the child's settlement for the cursor, freeing its slot and timers once it ends. */
  private trackSettlement(
    live: LiveChild,
    childRun: Promise<PreSeqSettled>,
    interactiveBindingCommitted: Promise<void>,
    holdMs: number,
    permit: SlotPermit,
    cleanup: StartCleanup,
    place: EnvironmentPlace | undefined,
  ): void {
    const settled = childRun
      .then((ran) =>
        resolveChildSettlement(
          live,
          ran,
          interactiveBindingCommitted,
          holdMs,
          this.deps.releaseHeld,
        ),
      )
      .finally(() => {
        // Slots bound active work; cleanup uncertainty remains independently owned by custody.
        this.releaseStart(permit, cleanup)
        place?.settle(() =>
          this.deps.args.environmentPlaces!.unlessInterrupted(() =>
            this.deps.releaseEnvironment(live),
          ),
        )
      })
      .then(async (resolution) => {
        if (resolution.metered && live.admission.rehomed)
          resolution = {
            ...resolution,
            metered: unreportedSpend(resolution.metered, live.admission.rehomed),
          }
        await this.deps.publishSettlement(live, resolution)
        this.letSleep(live)
        return resolution
      })
    ;(live as { settled: Promise<PreSeqSettled> }).settled = settled
    this.deps.watchSettlement(live)
  }

  /** Ask the computer of a finished worker to sleep until its manager calls the worker back. Its
   *  result is out, and nobody waits for the stop. One that does not confirm it may run on and cost
   *  money, so it is deleted. */
  private letSleep(live: LiveChild): void {
    const { held } = live
    if (!held?.returnable || held.continuation.sleep === undefined) return
    const drop = () => {
      if (live.held === held) void this.deps.releaseHeld(live, 'hold-ceiling')
    }
    held.continuation.sleep().then((asleep) => {
      if (!asleep) drop()
    }, drop)
  }

  /** Free what a start armed: its worker slot, its deadline watch, and its abort cascade. */
  private releaseStart(permit: SlotPermit, cleanup: StartCleanup): void {
    permit.release()
    cleanup.closeReadBack?.()
    cleanup.clearChildDeadline?.()
    if (cleanup.cascadeAbort) {
      this.deps.args.signal.removeEventListener('abort', cleanup.cascadeAbort)
    }
  }

  /** Name the admitted child: its node id, attempt, start time and bounded deadline. */
  private admit<C extends Out>(
    request: SpawnRequest<C>,
    reuse: KeyedReuse<C>,
    ticket: ReservationTicket,
  ): AdmittedChild {
    const { args, now } = this.deps
    const { recovery, opts } = request
    const { spec, identity } = request.prepared as PreparedAgent<C>
    const ordinal = recovery?.spawned.seq ?? this.spawnOrdinal++
    const id: NodeId = recovery?.spawned.id ?? `${args.parentId}:s${ordinal}`
    const successorOf = opts.successorOf ?? reuse.continuing?.from.id
    args.pool.attribute(ticket, { childId: id, stage: 'admitted' })
    const attemptId = newExecutionAttemptId(id)
    const startedAt = recovery ? Date.parse(recovery.spawned.at) : now()
    if (!Number.isFinite(startedAt))
      throw new ValidationError('scope recovery has an invalid original start time')
    const prior = (args.resumeFrom?.events ?? []).filter((event) => event.id === id)
    const granted = prior.filter((event) => event.kind === 'admission-granted').at(-1)
    // Legacy journals have no grant clock: preserve their original spawn-based cutoff.
    const legacy = recovery !== undefined && recovery.spawned.attemptId === undefined
    return {
      id,
      ordinal,
      attemptId,
      startedAt,
      admission:
        granted?.kind === 'admission-granted'
          ? {
              ticket,
              grantedAtMs: Date.parse(granted.deadlineArmedAt),
              deadlineAtMs: recoveredChildDeadlineAt(
                args.pool.readout().deadlineMs,
                opts.budget.deadlineMs,
                granted,
              ),
            }
          : legacy
            ? {
                ticket,
                grantedAtMs: startedAt,
                deadlineAtMs: boundedChildDeadlineAt(
                  args.pool.readout().deadlineMs,
                  opts.budget.deadlineMs,
                  startedAt,
                ),
              }
            : { ticket },
      successorOf,
      task: request.task,
      opts,
      spec,
      identity,
      modelSubstitution: recovery ? recovery.spawned.modelSubstitution : spec.modelSubstitution,
      recovery,
      continuing: reuse.continuing,
    }
  }

  /**
   * Cancellation and the parent's cutoff apply while queued; the child's time box starts at grant.
   */
  private armChildAbort(
    child: AdmittedChild,
    cleanup: StartCleanup,
    executor: () => Executor<unknown>,
  ): AbortController {
    const { args } = this.deps
    const controller = new AbortController()
    const { recovery } = child
    child.admission.readUntilMs = args.readWindow?.untilMs
    // A recovered manager is stopped at its deadline without asking, and its settlement names what
    // nobody read (`describeUnreadTurns`). When the run's deadline passed while the run was down,
    // it gets the read window instead (`stopsAt`), in which it restores and asks its own workers.
    if (
      recovery !== undefined &&
      recovery.spawned.ownedTreeRoot === undefined &&
      recovery.admissions.some((admission) => admission.phase !== 'intent')
    ) {
      const readBack = new FinishedReadBack(controller, executor, args.runCancelled)
      child.admission.readBack = readBack
      cleanup.closeReadBack = () => readBack.close()
    }
    // Bound to the run's limits: the child's teardown starts in whatever context aborts the parent.
    cleanup.cascadeAbort = bindRuntimeLimits(() =>
      this.stopChild(child, controller, args.signal.reason),
    )
    if (args.signal.aborted) this.stopChild(child, controller, args.signal.reason)
    else args.signal.addEventListener('abort', cleanup.cascadeAbort, { once: true })
    this.armDeadline(
      child,
      controller,
      cleanup,
      child.admission.deadlineAtMs ??
        boundedChildDeadlineAt(args.pool.readout().deadlineMs, undefined, 0),
    )
    return controller
  }

  /** When a deadline stops this child. A recovered manager that runs on the run's deadline is
   *  stopped at the end of an open read window; a time box of its own stays where it was. */
  private stopsAt(child: AdmittedChild, deadlineAtMs: number): number {
    const { readWindow } = this.deps.args
    return readWindow !== undefined &&
      child.recovery?.spawned.ownedTreeRoot !== undefined &&
      deadlineAtMs >= readWindow.passedAtMs
      ? readWindow.untilMs
      : deadlineAtMs
  }

  /** Stop a child: a deadline first asks for a finished result, and a cancellation never waits. */
  private stopChild(child: AdmittedChild, controller: AbortController, reason: unknown): void {
    const { readBack } = child.admission
    if (readBack !== undefined && isDeadlineAbortReason(reason)) readBack.enforce(reason)
    else controller.abort(reason)
  }

  private armDeadline(
    child: AdmittedChild,
    controller: AbortController,
    cleanup: StartCleanup,
    deadlineAtMs: number | undefined,
  ): void {
    cleanup.clearChildDeadline?.()
    // A deadline that already asked for a finished result has nothing left to enforce or tell.
    if (deadlineAtMs === undefined || child.admission.readBack?.decided !== undefined) return
    child.admission.rearmDeadline = (later) => this.armDeadline(child, controller, cleanup, later)
    const { args, now } = this.deps
    const rootDeadline =
      args.readWindow?.passedAtMs ?? args.rootDeadlineAtMs ?? args.pool.readout().deadlineMs
    const timeBox = !(rootDeadline > 0 && deadlineAtMs >= rootDeadline)
    // A child that is told at its time box goes on after it while it progresses.
    const goesOn = timeBox && args.deadlineCheckIn !== false
    const stopsAtMs = this.stopsAt(child, deadlineAtMs)
    child.admission.stopAtMs = goesOn ? rootDeadline || undefined : stopsAtMs
    let clearCheckIn: (() => void) | undefined
    const remainingMs = Math.max(0, stopsAtMs - now())
    // A tool-free leaf hands in by finishing its answer. A reminder on a retained
    // session can queue a second response and corrupt the first JSON value.
    const { permissions, tools } = child.spec.profile
    const answerOnly =
      permissions?.['*'] === 'deny' &&
      Object.values(permissions).every((rule) => rule === 'deny') &&
      !Object.values(tools ?? {}).some(Boolean)
    const handsIn = !answerOnly && stopsAtMs === deadlineAtMs
    const leadMs = handsIn ? deadlineHandInLeadMs(remainingMs) : 0
    const clearHandIn =
      leadMs > 0
        ? armDeadlineTimer(remainingMs - leadMs, () => {
            this.deps.handInBeforeTimeBox(child.id, Math.max(0, deadlineAtMs - now()))
          })
        : undefined
    const stop = () => this.stopChild(child, controller, CHILD_DEADLINE_REASON)
    const clear = armDeadlineTimer(remainingMs, () => {
      clearCheckIn = timeBox
        ? this.deps.checkInAtTimeBox(child.id, controller.signal, stop)
        : undefined
      if (clearCheckIn === undefined) stop()
    })
    cleanup.clearChildDeadline = () => {
      clearHandIn?.()
      clear()
      clearCheckIn?.()
    }
  }

  private async grantChild(
    child: AdmittedChild,
    live: LiveChild,
    controller: AbortController,
    cleanup: StartCleanup,
    materialized: Promise<void>,
    budgetReady: Promise<void> | undefined,
    permit: SlotPermit,
    place: EnvironmentPlace | undefined,
  ): Promise<void> {
    const { args, now } = this.deps
    const queuedAt = new Date(now()).toISOString()
    const gate = budgetReady !== undefined ? 'budget' : permit.granted ? undefined : 'slot'
    const prior = (args.resumeFrom?.events ?? []).filter(
      (event) =>
        event.id === child.id &&
        (event.kind === 'admission-queued' || event.kind === 'admission-granted'),
    )
    let seq = prior.reduce((max, event) => Math.max(max, event.seq + 1), 0)
    const queue = (gate: 'budget' | 'slot', at = new Date(now()).toISOString()) => {
      // Mirror the gate onto the live child so a manager sees why the worker has not started.
      child.admission.gate = gate
      return args.journal.appendEvent(args.root, {
        kind: 'admission-queued',
        id: child.id,
        attemptId: child.attemptId,
        gate,
        seq: seq++,
        at,
      })
    }
    await materialized
    if (gate !== undefined) await queue(gate, queuedAt)
    controller.signal.throwIfAborted()
    if (budgetReady !== undefined) {
      await runAbortable(() => budgetReady, controller.signal, 'budget admission aborted')
    }
    if (gate === 'budget' && !permit.granted) await queue('slot')
    await runAbortable(() => permit.ready, controller.signal, 'slot admission aborted')
    controller.signal.throwIfAborted()
    if (place !== undefined) {
      if (place.mustWait && child.admission.gate !== 'slot') await queue('slot')
      await place.reserve(controller.signal)
    }
    // A dollar limit can close while a hire waits here for budget, a slot or a place. It cost
    // nothing yet, so it never starts, and its settlement frees the place.
    const { usdStop } = args.pool.readout()
    if (child.recovery === undefined && usdStop !== undefined)
      throw new ValidationError(`budget-exhausted: ${usdStop}`)
    child.admission.gate = undefined
    child.admission.resumeAt = undefined
    child.admission.grantedAtMs ??= now()
    child.admission.deadlineAtMs ??= boundedChildDeadlineAt(
      args.pool.readout().deadlineMs,
      child.opts.budget.deadlineMs,
      child.admission.grantedAtMs,
    )
    await args.journal.appendEvent(args.root, {
      kind: 'admission-granted',
      id: child.id,
      attemptId: child.attemptId,
      deadlineArmedAt: new Date(child.admission.grantedAtMs).toISOString(),
      ...(child.admission.deadlineAtMs === undefined
        ? {}
        : {
            deadlineAt: new Date(child.admission.deadlineAtMs).toISOString(),
          }),
      seq,
      at: new Date(now()).toISOString(),
    })
    const { deadlineAtMs } = child.admission
    if (deadlineAtMs !== undefined && now() >= this.stopsAt(child, deadlineAtMs))
      this.stopChild(child, controller, CHILD_DEADLINE_REASON)
    // An execution that still runs is not reattached past its deadline.
    await child.admission.readBack?.decided
    controller.signal.throwIfAborted()
    live.status = 'acquiring'
    this.armDeadline(child, controller, cleanup, child.admission.deadlineAtMs)
  }
}

/**
 * The barrier a recovered owner's nested mount opens. A budget-queued recovery is already
 * represented by its child handle, and waiting for its mount here can deadlock a funded sibling
 * that needs its parent.
 */
function recoveryReadyGate(
  recovery: RetainedChildRecovery | undefined,
  budgetGranted: Promise<void> | undefined,
): { recoveryReady?: Promise<void>; markRecoveryReady?: () => void } {
  if (recovery?.spawned.ownedTreeRoot === undefined || budgetGranted !== undefined) return {}
  let markRecoveryReady: (() => void) | undefined
  const recoveryReady = new Promise<void>((resolve) => {
    markRecoveryReady = resolve
  })
  return { recoveryReady, markRecoveryReady }
}

/** Prepare the requested agent once: construct a lazy factory and seal its executable spec. */
function prepareOnce<C>(request: SpawnRequest<C>): PreparedAgent<C> {
  if (request.prepared !== undefined) return request.prepared
  const { agentOrFactory } = request
  const agent = typeof agentOrFactory === 'function' ? agentOrFactory() : agentOrFactory
  const rawSpec = (agent as unknown as { executorSpec?: unknown }).executorSpec
  if (!isAgentSpec(rawSpec)) {
    throw new ValidationError(
      `scope.spawn: agent "${agent.name}" exposes no \`executorSpec\` (AgentSpec) to resolve a Executor`,
    )
  }
  const spec = executableAgentSpecSnapshot(rawSpec, 'scope.spawn')
  request.prepared = { agent, spec, identity: deriveNodeExecutionIdentity(spec, request.task) }
  return request.prepared
}
