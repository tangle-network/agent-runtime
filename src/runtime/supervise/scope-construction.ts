import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { ValidationError } from '../../errors'
import { notifyRuntimeHookEvent } from '../../runtime-hooks'
import { RunCancellationReason } from './abortable'
import { checkInIdleMs } from './deadline'
import { freeSlots } from './dispatch'
import { driverRetryHistory } from './driver-retry-history'
import {
  bindScopeEnvironmentPlace,
  type EnvironmentRef,
  type EnvironmentRelease,
  sameEnvironment,
} from './environment-places'
import { errorText } from './error-message'
import { createFinishedWorkerRelease } from './finished-worker-release'
import { type WorkerReach, workerReachListeners } from './machine-wait'
import { isTerminalNodeStatus } from './node-status'
import { recordedOrder } from './recorded-order'
import { owners, readWindows } from './retained-owner-state'
import { registerScopeRetainedOwner } from './retained-scope-owner'
import { bindRunMoney } from './run-money'
import {
  admissionSeals,
  barrenPauseRecorders,
  childDrains,
  driverAttemptRecorders,
  driverHistoryReaders,
  finishedWorkerReleases,
  heldEnvironmentsOf,
  liveTeamReaders,
  managerEnvironmentReleased,
  pauseRecorders,
  recoveryStarters,
  releaseFinishedManager,
  releasingScopes,
  retainedReleasers,
  retryUnconfirmedTeardowns,
  runtimeOwnedProviderMeters,
  secretLeftRecorders,
  subtreeReaders,
  unconfirmedTeardownOf,
  waitForScopeChildren,
} from './scope-capabilities'
import type { LiveChild, ScopeArgs } from './scope-contract'
import { assertRecursiveReservationPolicy } from './scope-identity'
import {
  endedChild,
  makeTreeView,
  nodeSnapshot,
  readLiveTeam,
  recordedEnd,
  reenteredWorkers,
  scopeNodeReaders,
  summarizeTeam,
} from './scope-observation'
import {
  bindScopeOwnerMaterialization,
  ownerMaterializationStates,
} from './scope-owner-materialization'
import { ScopeOwnerMeter } from './scope-owner-meter'
import { ScopeSettlementCursor } from './scope-settlement-cursor'
import { createScopeSpawner } from './scope-spawn'
import { bindChildTeardown, createHeldChildRelease } from './scope-teardown'
import { ScopeWorkers } from './scope-workers'
import { detachedSnapshot } from './snapshot'
import type {
  NodeId,
  ResumedKeyState,
  ResumedWork,
  Scope,
  Settled,
  SpawnEvent,
  TreeView,
} from './types'
import { createWorkerSlots, openSlotGroup } from './worker-slots'

/** Create the reactive `Scope` a driver's `Agent.act` runs inside: spawn children on an atomically reserved conserved budget, settle via the `next()` cursor, journal for replay. */
export function createScope<Out>(args: ScopeArgs): Scope<Out> {
  if (args.depth === 0) {
    const { readWindow, pool } = args
    args = { ...args, rootDeadlineAtMs: readWindow?.untilMs ?? pool.readout().deadlineMs }
  }
  checkInIdleMs(args.deadlineCheckIn)
  const children = new Map<NodeId, LiveChild>()
  let admissionClosed = false
  const workerSlots = args.workerSlots ?? createWorkerSlots()
  const available = () => freeSlots(workerSlots.working, workerSlots.max)
  const slotGroup = openSlotGroup(workerSlots, args.slotOwner)
  const ownerFloor = reservationOwnerFloor(args)
  const now = args.now ?? Date.now
  const workers = new ScopeWorkers(args, children, now)
  const meter = new ScopeOwnerMeter(
    args,
    now,
    () => ownerMaterializationStates.get(scope)?.attemptId,
  )
  const { releaseHeld, heldReleases, unreleased, releaseAgain } = createHeldChildRelease(args, now)
  const finishedWorkers = createFinishedWorkerRelease(args, now)
  const reachListeners = new Set<(reach: WorkerReach) => void>()
  const { spawn, recordKeyedSettlement, holdsKey, counts } = createScopeSpawner<Out>({
    args,
    children,
    slotGroup,
    workerSlots,
    ownerFloor,
    now,
    isAdmissionClosed: () => admissionClosed,
    checkInAtTimeBox: workers.checkInAtTimeBox,
    handInBeforeTimeBox: workers.handInBeforeTimeBox,
    tellReach: (reach) => {
      for (const listener of reachListeners) listener(reach)
    },
    releaseHeld,
    releaseEnvironment: (child) => releaseSettledEnvironment(scope, args, child, releaseHeld),
    watchSettlement: (child): void => cursor.watch(child),
    publishSettlement: (child, settlement): Promise<unknown> => cursor.publish(child, settlement),
  })
  const cursor = new ScopeSettlementCursor<Out>(args, children, now, recordKeyedSettlement)

  // Replayed committed work, frozen at construction: a resume-aware `act` skips settled children.
  const resume: ResumedWork<Out> | undefined = args.resumeFrom
    ? {
        settled: args.resumeFrom.settled as ReadonlyArray<Settled<Out>>,
        view: args.resumeFrom.view,
        order: recordedOrder(args.resumeFrom.events ?? []),
        keys: args.resumeFrom.keys as ReadonlyMap<string, ResumedKeyState<Out>>,
        priorSpend: args.resumeFrom.priorSpend,
        reentered: reenteredWorkers(args.resumeFrom, args.parentId),
      }
    : undefined

  const scope: Scope<Out> = {
    spawn,
    next: cursor.next,
    nextResolved: cursor.nextResolved,
    send: workers.send,
    releaseHeld: (nodeId, reason) => {
      const child = children.get(nodeId)
      return child === undefined ? Promise.resolve(false) : releaseHeld(child, reason)
    },
    progress: workers.progress,
    observeTree: workers.observeTree,
    observeEvents: workers.observeEvents,
    traceSource: workers.traceSource,
    interactive: workers.interactive,
    cancel: workers.cancel,
    signal: args.signal,
    rootDeadlineAtMs: args.rootDeadlineAtMs || undefined,
    meter: (spend, detail) => meter.record(spend, detail),
    ...(resume ? { resume } : {}),
    get view(): TreeView {
      return makeTreeView(args.parentId, children)
    },
    get budget() {
      return args.pool.readout()
    },
    get workerCapacity() {
      return {
        working: workerSlots.working,
        queued: workerSlots.queued,
        freeSlots: available(),
        ...(args.environmentPlaces === undefined
          ? {}
          : { environments: args.environmentPlaces.places }),
        // Settled nodes whose teardown was never acknowledged, each scope naming its OWN children.
        // One that can be called back keeps its computer on purpose.
        unconfirmed: Object.freeze([
          ...[...children.values()]
            .filter(
              (child) =>
                isTerminalNodeStatus(child.status) &&
                !child.cleanupConfirmed &&
                !child.held?.returnable,
            )
            .map((child) => unconfirmedTeardownOf(child, releasingScopes.has(scope))),
          ...finishedWorkers.unconfirmed(),
        ]),
      }
    },
  }
  bindRunMoney(scope, workerSlots)
  if (args.ownerPlace !== undefined)
    bindScopeEnvironmentPlace(scope as Scope<unknown>, args.ownerPlace)
  workerReachListeners.set(scope, reachListeners)
  scopeNodeReaders.set(scope, {
    counts,
    get freeSlots() {
      return available()
    },
    root: args.parentId,
    holdsKey,
    get childCount() {
      return children.size
    },
    read(id) {
      const child = children.get(id)
      return child === undefined ? undefined : nodeSnapshot(args.parentId, child)
    },
    abort(id, reason) {
      const child = children.get(id)
      if (child === undefined || isTerminalNodeStatus(child.status)) return false
      child.abortChild(new RunCancellationReason('worker-handle', reason ?? 'worker cancelled'))
      return true
    },
    recorded: async (id) => children.get(id)?.recorded,
    ended(id) {
      const child = children.get(id)
      return child === undefined ? recordedEnd(args.resumeFrom, id) : endedChild(child)
    },
    returnable: (id) => children.get(id)?.held?.returnable === true,
    async releaseEnded(id) {
      const nested = children.get(id)?.readNestedScope?.()
      if (nested !== undefined) await managerEnvironmentReleased(nested)
    },
  })
  childDrains.set(scope, async () => {
    await Promise.allSettled([...children.values()].map((child) => child.settled))
    await Promise.allSettled([...cursor.writes])
    await Promise.all(
      [...children.values()].map(async (child) => {
        const nested = child.readNestedScope?.()
        if (nested !== undefined) await waitForScopeChildren(nested)
      }),
    )
  })
  if (args.readWindow !== undefined) readWindows.set(scope, args.readWindow)
  // Read as the owner ends: settling its reservation cuts its pool off from the limits above.
  let dollarLimit: string | undefined
  admissionSeals.set(scope as Scope<unknown>, () => {
    admissionClosed = true
    dollarLimit ??= args.pool.readout().usdStop
  })
  finishedWorkerReleases.set(scope, {
    settled: async () => {
      await Promise.all([
        finishedWorkers.settled(),
        releaseAgain(scope),
        ...[...children.values()].map((child) => releaseHeld(child, 'scope-join')),
      ])
      await Promise.allSettled([...heldReleases])
    },
    unconfirmed: () => [
      ...finishedWorkers.unconfirmed(),
      ...[...unreleased.keys()]
        .filter((child) => !child.cleanupConfirmed)
        .map((child) => unconfirmedTeardownOf(child, false)),
    ],
  })
  subtreeReaders.set(scope as Scope<unknown>, () => summarizeTeam(children.values(), dollarLimit))
  liveTeamReaders.set(scope as Scope<unknown>, () =>
    readLiveTeam(children.values(), meter.ownerTurns, meter.ownerLastTurnAt),
  )
  runtimeOwnedProviderMeters.set(scope, meter)
  bindOwnerJournalRecorders(scope as Scope<unknown>, args, now)
  bindScopeOwnerMaterialization(scope, args, now)
  if (args.resumeFrom?.recoveries?.length) {
    recoveryStarters.set(scope, () => recoverRetainedChildren(args, children, spawn, cursor.next))
  }
  bindChildTeardown(scope, args, children, now, finishedWorkers.takenBack)
  registerScopeRetainedOwner(scope as Scope<unknown>, {
    ...(args.hooks ? { hooks: args.hooks } : {}),
    ...(args.retainedResume ? { retainedResume: args.retainedResume } : {}),
    rootId: args.root,
    executionRootId: args.ownerMaterialization?.journalRoot ?? args.root,
    parentId: args.ownerMaterialization?.parentId ?? args.parentId,
    identity: args.ownerMaterialization?.identity,
    nodeId: args.parentId,
    depth: args.depth,
    journal: args.journal,
    blobs: args.blobs,
    priorEvents: args.resumeFrom?.events ?? [],
    now,
  })
  return scope
}

/**
 * Give back what one settled child still holds, because another worker waits for its place. Each
 * step is the one its own settlement or the run's end uses: the hold of a budget stop, a finished
 * manager's environment, a failed delete, a retained execution its manager already heard end. What
 * is left is a create whose answer was lost, which only its place can still name. An execution that
 * may still finish is no one's to end in a run whose resume recovers it. One whose create never
 * named an environment did not start, so its create is settled in every run. A continuation that a
 * restart brought back and that ended before it entered its environment did nothing in it, so the
 * environment goes back to the worker it was to continue.
 */
async function releaseSettledEnvironment<Out>(
  scope: Scope<Out>,
  args: ScopeArgs,
  child: LiveChild,
  releaseHeld: (child: LiveChild, reason: 'hold-ceiling') => Promise<boolean>,
): Promise<EnvironmentRelease> {
  const run = args.environmentPlaces!
  const place = run.of(child.id, args.depth + 1)
  // Until the settlement is published, neither the release sweep nor the retries see this child.
  // The computer of one that can be called back gives its place once it sleeps, and is deleted if
  // it does not.
  if (!isTerminalNodeStatus(child.status) || child.held?.returnable) return 'wait'
  const pending = child.recoveryPending === true
  const named = (at?: EnvironmentRef) =>
    heldEnvironmentsOf(child).some((held) => at === undefined || sameEnvironment(held, at))
  if (pending && run.keeps)
    return child.ownedTreeRoot === undefined && !named() && place.handBack === undefined
      ? place.releaseUnnamed(undefined, named)
      : { kept: 'its execution may still finish, and a resume of this run recovers it' }
  const steps = [
    () => releaseHeld(child, 'hold-ceiling'),
    async () => {
      const nested = child.readNestedScope?.()
      if (nested !== undefined && !pending) await releaseFinishedManager(nested)
    },
    () => retryUnconfirmedTeardowns(scope as Scope<unknown>),
    async () => retainedReleasers.get(scope)?.(child),
  ]
  for (const step of steps) {
    await step()
    if (place.held === 0) return 'released'
  }
  // It names the environment it was to go on in, so only its admissions say whether it entered it.
  if (place.handBack !== undefined && child.ownedTreeRoot === undefined) {
    const entered = (await loadNodeEvents(args.journal, args.root, child.id)).some(
      (row) => row.kind === 'execution-admitted' && row.admission.phase !== 'intent',
    )
    if (!entered && place.handBack()) return 'released'
  }
  return place.releaseUnnamed(
    child.teardownPermanent === true && named()
      ? (child.teardownDetail ?? 'its environment is kept as evidence')
      : undefined,
    named,
  )
}

/** The owner's reserved share of its own budget, which child admission must leave free. */
function reservationOwnerFloor(
  args: ScopeArgs,
): { tokens: number; iterations: number; usd?: number } | undefined {
  const reservationPolicy = args.reservationPolicy
  assertRecursiveReservationPolicy(reservationPolicy)
  if (reservationPolicy && !args.ownerBudget) {
    throw new ValidationError('reservationPolicy requires the owning scope budget')
  }
  const ownerBudget = args.ownerBudget
  return reservationPolicy && ownerBudget
    ? {
        tokens: Math.ceil((ownerBudget.maxTokens ?? 0) * reservationPolicy.ownerShare),
        iterations: Math.ceil((ownerBudget.maxIterations ?? 0) * reservationPolicy.ownerShare),
        ...(ownerBudget.maxUsd === undefined
          ? {}
          : { usd: ownerBudget.maxUsd * reservationPolicy.ownerShare }),
      }
    : undefined
}

/** Journal the owner's driver attempts, pauses and barren pauses, each in its own monotonic `seq` namespace. */
function bindOwnerJournalRecorders(scope: Scope<unknown>, args: ScopeArgs, now: () => number) {
  driverHistoryReaders.set(scope, async () =>
    driverRetryHistory(await loadNodeEvents(args.journal, args.root, args.parentId), args.parentId),
  )
  let driverAttemptSeq: number | undefined
  driverAttemptRecorders.set(scope, async (record) => {
    if (driverAttemptSeq === undefined) {
      const events = await loadNodeEvents(args.journal, args.root, args.parentId)
      const prior = events.filter((e) => e.kind === 'driver-attempt')
      driverAttemptSeq = prior.reduce((next, event) => Math.max(next, event.seq + 1), 0)
    }
    const attemptId = ownerMaterializationStates.get(scope)?.attemptId
    // A retained owner's read position rides on its record, where a restarted owner finds it.
    const observed = owners.get(scope)?.context.observed
    const event: Extract<SpawnEvent, { kind: 'driver-attempt' }> = {
      kind: 'driver-attempt',
      id: args.parentId,
      record: detachedSnapshot(
        {
          ...record,
          ...(record.error === undefined ? {} : { error: errorText(record.error) }),
          ...(observed === undefined ? {} : { observed }),
        },
        'driver attempt record',
      ),
      ...(attemptId === undefined ? {} : { attemptId }),
      seq: driverAttemptSeq++,
      at: new Date(now()).toISOString(),
    }
    await args.journal.appendEvent(args.root, event)
    notifyRuntimeHookEvent(
      args.hooks,
      {
        id: `${event.id}:driver-attempt:${event.seq}`,
        runId: args.root,
        parentId: event.id,
        target: 'agent.execution',
        phase: 'event',
        timestamp: Date.parse(event.at),
        payload: {
          nodeId: event.id,
          ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
          record: event.record,
        },
      },
      { signal: args.signal },
    )
  })
  let pauseSeq = 0
  pauseRecorders.set(scope, async (pause) => {
    await args.journal.appendEvent(args.root, {
      kind: 'paused',
      id: args.parentId,
      ...pause,
      seq: pauseSeq++,
      at: new Date(now()).toISOString(),
    })
  })
  secretLeftRecorders.set(scope, async (secret) => {
    const events = await loadNodeEvents(args.journal, args.root, args.parentId)
    const rows = events.flatMap((event) => (event.kind === 'secret-left' ? [event] : []))
    const last = rows
      .filter(({ provider, name }) => provider === secret.provider && name === secret.name)
      .at(-1)
    if (secret.detail === last?.detail) return last?.detail
    await args.journal.appendEvent(args.root, {
      kind: 'secret-left',
      id: args.parentId,
      ...secret,
      seq: rows.length,
      at: new Date(now()).toISOString(),
    })
    return last?.detail
  })
  // Counted from the journal, like the driver records, so a resumed run continues the sequence.
  let barrenPauseSeq: number | undefined
  barrenPauseRecorders.set(scope, async (pause) => {
    if (barrenPauseSeq === undefined) {
      const events = await loadNodeEvents(args.journal, args.root, args.parentId)
      barrenPauseSeq = events.filter((event) => event.kind === 'barren-pause').length
    }
    await args.journal.appendEvent(args.root, {
      kind: 'barren-pause',
      id: args.parentId,
      ...pause,
      seq: barrenPauseSeq++,
      at: new Date(now()).toISOString(),
    })
  })
}

/** Re-admit every retained child the resume recovered, each through its recovered executor. */
async function recoverRetainedChildren<Out>(
  args: ScopeArgs,
  children: Map<NodeId, LiveChild>,
  spawn: ReturnType<typeof createScopeSpawner<Out>>['spawn'],
  next: () => Promise<Settled<Out> | null>,
): Promise<void> {
  const adopted: LiveChild[] = []
  try {
    for (const recovery of args.resumeFrom!.recoveries!) {
      // Terminal recovery adopts only original leaves for teardown. Nested owners need their
      // original driver binding; keep those explicitly unconfirmed instead of a vacuous release.
      if (args.signal.aborted && recovery.spawned.ownedTreeRoot !== undefined) continue
      const node = recovery.spawned
      const agent = Object.assign(
        {
          name: recovery.spec.profile.name ?? node.label,
          act: async () => {
            throw new ValidationError('retained children execute through their recovered executor')
          },
        },
        { executorSpec: recovery.spec },
      )
      const result = spawn(
        agent,
        recovery.task,
        {
          budget: node.budget,
          label: node.label,
          ...(node.key === undefined ? {} : { key: node.key }),
          ...(node.assignmentId === undefined ? {} : { assignmentId: node.assignmentId }),
        },
        recovery,
      )
      if (!result.ok)
        throw new ValidationError(`scope recovery admission refused '${node.id}': ${result.reason}`)
      const child = children.get(node.id)!
      adopted.push(child)
      if (recovery.cancellation !== undefined) {
        const { source } = recovery.cancellation
        const cancel = () =>
          child.abortChild(new RunCancellationReason(source, 'cancelled before Runtime restarted'))
        // A manager takes its own workers back first, so that they are stopped with it.
        if (child.recoveryReady === undefined) cancel()
        else void child.recoveryReady.then(cancel)
      }
    }
    // A recovered child can reach its deadline before mounting its descendants; its outcome
    // belongs to next(), not to this barrier, which rejected settlement or storage still fails.
    await Promise.all(
      adopted.map((child) =>
        child.recoveryReady === undefined
          ? undefined
          : Promise.race([child.recoveryReady, child.settled]),
      ),
    )
  } catch (error) {
    for (const child of adopted) child.abortChild?.('recovery startup failed')
    await Promise.allSettled(adopted.map((child) => child.settled))
    for (;;) {
      try {
        if ((await next()) === null) break
      } catch {
        break
      }
    }
    throw error
  }
}
