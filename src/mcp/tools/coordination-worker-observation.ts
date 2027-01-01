import type { Scope } from '../../runtime'
import { watchTrace } from '../../runtime/supervise/detector-monitor'
import type { EventBus } from '../../runtime/supervise/event-bus'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import type { MachineWait, WorkerProgress } from '../../runtime/supervise/progress'
import { scopeNodeReaders } from '../../runtime/supervise/scope-observation'
import { canonicalFindingEvent } from './coordination-analysts'
import type { CoordinationToolsOptions, SettledWorker } from './coordination-contracts'
import { eventWorker } from './coordination-event-projection'
import type { CoordinationEvent, ManagerWake } from './coordination-events'
import { modelSubstitutionReport } from './coordination-model-attribution'

/** A worker without a machine, in the words its manager decides by. */
function machineWaitReport({
  since,
  refusals,
  reason,
  nextAttemptAt,
}: MachineWait): Record<string, unknown> {
  const from = new Date(since).toISOString()
  const next = nextAttemptAt === undefined ? undefined : new Date(nextAttemptAt).toISOString()
  return {
    waitingForMachine: {
      since: from,
      refusals,
      ...(reason === undefined ? {} : { reason }),
      ...(next === undefined ? {} : { nextAttemptAt: next }),
    },
    waitNote:
      (refusals === 0
        ? `this worker is being given a machine since ${from}. `
        : `this worker has no machine: refused ${refusals === 1 ? 'once' : `${refusals} times`} since ${from}, and asked for again at ${next}. `) +
      'It does no work and cannot be steered until it has one; a message sent with steer_agent is held and reaches it when it starts',
  }
}

/**
 * Why a still-waiting worker has not started: the machine it has not been given, or the admission
 * gate it is held on, the gate's reopen time, and whether that reopen falls before Runtime stops
 * the worker for time. Empty when the node is not waiting. A manager reads this to decide whether
 * to wait, and to stop steering a worker that cannot act in this run.
 */
export function admissionWaitReport(node: {
  readonly gate?: 'budget' | 'slot' | 'seat'
  readonly resumeAt?: string
  readonly gateDetail?: string
  readonly deadlineAt?: number
  readonly stopAt?: number
  readonly machineWait?: MachineWait
}): Record<string, unknown> {
  if (node.gate === undefined)
    return node.machineWait === undefined ? {} : machineWaitReport(node.machineWait)
  const resumeAtMs = node.resumeAt === undefined ? undefined : Date.parse(node.resumeAt)
  const willRunInThisRun =
    resumeAtMs === undefined || !Number.isFinite(resumeAtMs) || node.stopAt === undefined
      ? undefined
      : resumeAtMs < node.stopAt
  return {
    gate: node.gate,
    ...(node.resumeAt === undefined ? {} : { resumeAt: node.resumeAt }),
    ...(node.gateDetail === undefined ? {} : { gateDetail: node.gateDetail }),
    ...(node.deadlineAt === undefined
      ? {}
      : { deadlineAt: new Date(node.deadlineAt).toISOString() }),
    ...(node.stopAt === undefined ? {} : { stopAt: new Date(node.stopAt).toISOString() }),
    ...(willRunInThisRun === undefined ? {} : { willRunInThisRun }),
    ...(willRunInThisRun === false
      ? {
          waitNote:
            `this worker waits on the ${node.gate} gate until ${node.resumeAt}, after its time ends ` +
            '(stopAt): it will not run in this run — cancel_worker it or do the work yourself',
        }
      : {}),
  }
}

/** What keeps the places of a run's `environmentPlaces` from those who wait for one. Empty while no
 *  place is waited for, or while every one may come free on its own. The scope names no place of
 *  another run. */
export function environmentWaitReport(scope: Partial<Scope<unknown>>): {
  readonly environmentWait?: NonNullable<ManagerWake['environmentWait']>
} {
  const places = scope.workerCapacity?.environments
  if (places === undefined || places.waitsFor.length === 0) return {}
  return { environmentWait: { waiting: places.waiting, for: places.waitsFor } }
}

export function createWorkerObservation({
  opts,
  ledger,
  flushedAnalystRuns,
  bus,
  deadlineNoticeDelivered,
  leadPublishing,
}: {
  readonly opts: CoordinationToolsOptions
  readonly ledger: ReadonlyArray<SettledWorker>
  readonly flushedAnalystRuns: ReadonlySet<string>
  readonly bus: EventBus<CoordinationEvent>
  readonly deadlineNoticeDelivered: () => boolean
  readonly leadPublishing: () => number
}) {
  // This manager's own children that have not settled, and those of them still waiting for a
  // worker slot. The slot allocator is shared by the whole tree, so its reading is read live.
  const reader = scopeNodeReaders.get(opts.scope)
  const liveWorkerCount = (): number =>
    reader?.counts.live ?? opts.scope.view.nodes.filter((n) => isLiveNodeStatus(n.status)).length
  const queuedWorkerCount = (): number =>
    reader?.counts.queued ?? opts.scope.view.nodes.filter((n) => n.status === 'queued').length

  // A snapshot of every still-in-flight worker — the liveness signal a wake
  // returns when its wait elapses, so the supervisor can tell "worker still running, keep waiting"
  // apart from "nothing is happening" (the distinction it lost when the unbounded await erred out).
  const projectNodeEvidence = (
    node: Scope<unknown>['view']['nodes'][number],
    resumed = false,
  ): Record<string, unknown> => ({
    id: node.id,
    status: node.status,
    ...(node.failure === undefined ? {} : { failure: node.failure }),
    ...(node.assignmentId === undefined ? {} : { assignmentId: node.assignmentId }),
    ...(node.identity === undefined ? {} : { identity: node.identity }),
    ...(node.modelSubstitution === undefined
      ? {}
      : modelSubstitutionReport(node.modelSubstitution)),
    ...(node.materialization === undefined ? {} : { materialization: node.materialization }),
    ...(node.executionBindings === undefined ? {} : { executionBindings: node.executionBindings }),
    spent: node.spent,
    ...admissionWaitReport(node),
    ...(node.settledAt === undefined ? {} : { settledAt: node.settledAt }),
    ...(node.outRef === undefined ? {} : { outRef: node.outRef }),
    ...(node.trace === undefined ? {} : { trace: node.trace }),
    ...(resumed ? { resumed: true } : {}),
  })

  const liveSnapshot = (): Array<Record<string, unknown>> =>
    opts.scope.view.nodes
      .filter((n) => isLiveNodeStatus(n.status))
      .map((n) => projectNodeEvidence(n))

  // ── closure ──────────────────────────────────────────────────────────────────
  //
  // A manager may not close its run while work it commissioned is unread: a worker still running,
  // a settlement or finding queued for the next wake, or a settlement the coordinator holds and
  // has not queued yet. Measured in Autopsy C: a root stopped 15 to 45 s after its
  // children returned without reading them, and the verification it had commissioned sat
  // unclaimed. The refusal names the open work so the manager can go and read it.
  //
  // A worker whose gate opens only after it is stopped for time is not open work: it can return
  // nothing in this run, and waiting for it held a finished manager until the run's end
  // (agent-runtime#3215). Its own time box is no such stop while check-ins are on.
  const openWork = () => {
    const received = new Set(ledger.map((worker) => worker.id))
    // A hand-built scope may expose no view at all; it then has no children to wait for.
    const nodes = (opts.scope as Partial<Scope<unknown>>).view?.nodes ?? []
    const running = nodes.filter((node) => isLiveNodeStatus(node.status))
    const unqueued = nodes.filter(
      (node) =>
        !isLiveNodeStatus(node.status) &&
        !received.has(node.id) &&
        !flushedAnalystRuns.has(node.id),
    )
    // Questions have their own closure rule (`questionPolicy`), so only results count here.
    // A steer the manager has not read is as unread as a result. The outcome of its own earlier tool
    // call is not work it commissioned, so it never refuses a submission. Neither does Runtime's
    // own note on what a worker waits for: that worker is counted here while it can still run.
    const queued = bus
      .queued(['settled', 'finding', 'lead-message', 'map'])
      .filter(({ event }) => event.type !== 'finding' || event.finding.analyst !== 'machine')
    return { running, unqueued, queued }
  }
  // Each child has a unique id. If there are more children than receipts, at least
  // one is running or undelivered. The converse is unsafe (e.g. replayed settlements),
  // so fall back to the full check when counts are inconclusive or a scope is custom.
  const hasPendingWorker = (): boolean => {
    const count = reader?.childCount
    if (count !== undefined && count > ledger.length + flushedAnalystRuns.size) return true
    const { running, unqueued } = openWork()
    return running.length > 0 || unqueued.length > 0
  }
  const openWorkRefusal = (verb: 'submit_result' | 'stop'): Record<string, unknown> | undefined => {
    if (deadlineNoticeDelivered()) return undefined
    const { running: live, unqueued, queued } = openWork()
    const running = live.filter((node) => admissionWaitReport(node).willRunInThisRun !== false)
    if (
      running.length === 0 &&
      unqueued.length === 0 &&
      queued.length === 0 &&
      leadPublishing() === 0
    )
      return undefined
    const parts: string[] = []
    const gated = running.filter((node) => node.gate !== undefined)
    const unstarted = running.filter(
      (node) => node.gate === undefined && node.machineWait !== undefined,
    )
    const working = running.filter(
      (node) => node.gate === undefined && node.machineWait === undefined,
    )
    if (working.length > 0)
      parts.push(
        `${working.length} worker${working.length === 1 ? ' is' : 's are'} still running (${working.map((node) => node.id).join(', ')})`,
      )
    if (unstarted.length > 0)
      parts.push(
        `${unstarted.length} worker${unstarted.length === 1 ? ' has' : 's have'} no machine yet (${unstarted.map((node) => node.id).join(', ')}); cancel_worker one you no longer need`,
      )
    if (gated.length > 0)
      parts.push(
        `${gated.length} worker${gated.length === 1 ? ' is' : 's are'} not running (${gated
          .map(
            ({ id, gate, resumeAt }) =>
              `${id} waits on the ${gate} gate${resumeAt === undefined ? '' : ` until ${resumeAt}`}`,
          )
          .join(', ')}); cancel_worker one you no longer need`,
      )
    const waiting = unqueued.length + queued.length
    if (waiting > 0)
      parts.push(`${waiting} event${waiting === 1 ? ' is' : 's are'} waiting for you`)
    if (leadPublishing() > 0)
      parts.push(
        `${leadPublishing()} lead message${leadPublishing() === 1 ? ' is' : 's are'} still being published`,
      )
    return {
      error: 'open-work' as const,
      reason:
        `${parts.join(' and ')}. End your turn to wait: you will be woken with each result. Read each settled ` +
        `worker's output, and then call ${verb} again. Nothing was ${verb === 'stop' ? 'stopped' : 'checked'}.`,
      running: running.map((node) => ({
        id: node.id,
        label: node.label,
        status: node.status,
        ...admissionWaitReport(node),
      })),
      waiting: [
        ...queued.map((record) => ({
          type: record.event.type,
          ...(eventWorker(record.event) === undefined ? {} : { worker: eventWorker(record.event) }),
        })),
        ...unqueued.map((node) => ({ type: 'settled', worker: node.id })),
      ],
    }
  }

  // How many more workers could start working RIGHT NOW, or `null` when no bound is set (the
  // conserved pool is then the only fence, so there is no finite slot count). A spawn past the
  // bound is queued rather than refused; this reading tells the driver whether a new worker starts
  // at once or waits behind the queue. Policy (whether to spawn) stays with the driver.
  const freeWorkerSlots = (): number | null => {
    if (reader) return reader.freeSlots
    return (opts.scope as Partial<Scope<unknown>>).workerCapacity?.freeSlots ?? null
  }

  // The LIVE read of one worker. Guarded because `createCoordinationTools` is bound to a `Scope`
  // it did not construct — an older or hand-rolled scope may not implement `progress` at all, and
  // an observation must degrade to "no progress available", never throw at the driver.
  const readProgress = (id: string): WorkerProgress | undefined => {
    const scope = opts.scope as Partial<Scope<unknown>>
    if (typeof scope.progress !== 'function') return undefined
    try {
      return scope.progress(
        id,
        opts.stallAfterMs !== undefined ? { stallAfterMs: opts.stallAfterMs } : {},
      )
    } catch {
      return undefined
    }
  }

  // ONLINE detection: subscribe the streaming detector panel to a freshly-spawned worker's live
  // tool trace, and turn each signal into a `finding` the driver receives in its next wake. The
  // unsubscribe fires on the worker's settle (its trace source is dead from then on) and the
  // per-worker cap stops one looping worker from flooding the bus.
  const watchers = new Map<string, () => void>()
  const watchWorker = (id: string): void => {
    const watch = opts.watchWorkers
    if (!watch) return
    const scope = opts.scope as Partial<Scope<unknown>>
    if (typeof scope.traceSource !== 'function') return
    let source: ReturnType<NonNullable<Scope<unknown>['traceSource']>>
    try {
      source = scope.traceSource(id)
    } catch {
      return
    }
    if (!source) return
    const cap = watch.maxFindingsPerWorker ?? 3
    let raised = 0
    const unsub = watchTrace(source, {
      ...(watch.detectors ? { detectors: watch.detectors } : {}),
      onSignal: async (signal, span) => {
        if (cap > 0 && raised >= cap) return
        raised += 1
        await bus.publish({
          type: 'finding',
          // canonicalFindingEvent: `span.toolName` is optional — an undefined value anywhere in
          // the payload would throw in the digesting subscriber and vanish the event.
          finding: canonicalFindingEvent({
            fromWorker: id,
            analyst: `online:${signal.detector}`,
            findings: {
              detector: signal.detector,
              severity: signal.severity,
              reason: signal.reason,
              streak: signal.streak,
              ...(signal.failureClass ? { failureClass: signal.failureClass } : {}),
              toolName: span.toolName,
              at: span.endedAt,
              progress: readProgress(id),
            },
          }),
        })
      },
    })
    watchers.set(id, unsub)
  }
  const unwatchWorker = (id: string): void => {
    const unsub = watchers.get(id)
    if (!unsub) return
    watchers.delete(id)
    try {
      unsub()
    } catch {
      // an unsubscribe that throws must never break the settle path
    }
  }

  return {
    liveWorkerCount,
    queuedWorkerCount,
    projectNodeEvidence,
    liveSnapshot,
    openWork,
    hasPendingWorker,
    openWorkRefusal,
    freeWorkerSlots,
    readProgress,
    watchWorker,
    unwatchWorker,
  }
}
