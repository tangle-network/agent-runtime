import type { CheckVerdict } from '../../runtime/supervise/completion-gate'
import type { CheckRead } from '../../runtime/supervise/continuation'
import type { BusRecord, EventBus } from '../../runtime/supervise/event-bus'
import type { InboxReceipt } from '../../runtime/supervise/inbox'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { BlockedToolReport, CoordinationToolsOptions } from './coordination-contracts'
import type { CoordinationEvent, Delivery, EventAcknowledgement } from './coordination-events'

/**
 * What one manager's stop, submission, delivery and driver-attempt functions share. Each module
 * that reads or writes these takes this object, never a copied value.
 */
export interface ManagerState {
  stopped: boolean
  reason: string | undefined
  stopNotified: boolean
  submitted: { readonly result: unknown } | undefined
  submissionInFlight: Promise<void> | undefined
  /** Every `report_blocked` whose probe failed too. */
  readonly blockedReports: BlockedToolReport[]
  readonly deliveries: Delivery[]
  driverAttempt: number | undefined
  lastRejection: { readonly at: number; readonly reason: string } | undefined
  readonly checkReads: CheckRead[]
  /**
   * The blocking `scope.next()` (via `drainSettlement`) waits on a LIVE worker for its whole run.
   * At most ONE such drain is in flight, so a wake that ends on its heartbeat never starts a
   * second block, and the one drain still delivers the settlement (exactly-once via the scope
   * cursor) whenever it lands.
   */
  inFlightDrain: Promise<boolean> | null
  /** Bus `seq` of each event whose mid-turn note may or may not have arrived: only a wake carries
   *  it from then on. */
  readonly unconfirmedNotes: Set<number>
  /** Workers whose ending an earlier process sent this manager: whether the manager received it, or
   *  may have. */
  readonly toldBefore: ReadonlyMap<string, boolean>
  /** The activity instant after which each silent worker was last named in a mid-turn note. */
  readonly namedSilent: Map<string, number>
  /** Set once a wake has told this manager the deadline is near. From then on open work does not
   *  refuse its `submit_result` or `stop`: the notice asks for the best result now, and the workers
   *  still running are torn down when the manager settles. */
  deadlineNoticeDelivered: boolean
}

/**
 * The result a manager's check accepted, from its recorded coordination. An accepted direct result
 * is a terminal fact, not an in-process callback. A durable observer appends the `submission` record
 * before the tool responds, so a fresh manager can restore it after a crash in the
 * response-to-driver window.
 */
export function acceptedSubmission(
  prior: ReadonlyArray<BusRecord<CoordinationEvent>> | undefined,
): ManagerState['submitted'] {
  for (const { event } of prior ?? [])
    if (event.type === 'submission') return detachedFrozen({ result: event.result })
  return undefined
}

export function createManagerState(opts: CoordinationToolsOptions): ManagerState {
  const submitted =
    opts.deliverable === undefined ? undefined : acceptedSubmission(opts.priorJournal)
  return {
    stopped: submitted !== undefined,
    reason: submitted === undefined ? undefined : 'result-accepted',
    stopNotified: false,
    submitted,
    submissionInFlight: undefined,
    blockedReports: [],
    deliveries: [],
    driverAttempt: undefined,
    lastRejection: undefined,
    checkReads: [],
    inFlightDrain: null,
    unconfirmedNotes: new Set(),
    toldBefore: toldBefore(opts.priorJournal ?? []),
    namedSilent: new Map(),
    deadlineNoticeDelivered: false,
  }
}

export function notifyManagerStop(state: ManagerState, opts: CoordinationToolsOptions): void {
  if (state.stopNotified) return
  state.stopNotified = true
  opts.onStop?.(state.reason)
}

export function appendCheckRead(
  state: ManagerState,
  read: {
    readonly source: CheckRead['source']
    readonly verdict?: CheckVerdict
    readonly unavailable?: string
  },
): CheckRead {
  const entry = detachedFrozen<CheckRead>({
    read: state.checkReads.length + 1,
    attempt: state.driverAttempt ?? 1,
    at: Date.now(),
    source: read.source,
    ...(read.verdict === undefined ? {} : { verdict: read.verdict }),
    ...(read.unavailable === undefined ? {} : { unavailable: read.unavailable }),
  })
  state.checkReads.push(entry)
  return entry
}

function toldBefore(
  prior: ReadonlyArray<BusRecord<CoordinationEvent>>,
): ReadonlyMap<string, boolean> {
  const told = new Map<string, boolean>()
  for (const { event } of prior) {
    if (event.type !== 'acknowledgement') continue
    const { workers = [], by } = event.acknowledgement
    for (const worker of workers) told.set(worker, by !== 'failed' || told.get(worker) === true)
  }
  return told
}

/** The `workers` field of an acknowledgement of these events. */
export function settledWorkers(records: ReadonlyArray<BusRecord<CoordinationEvent>>): {
  readonly workers?: ReadonlyArray<string>
} {
  const workers = records.flatMap(({ event }) =>
    event.type === 'settled' ? [event.worker.id] : [],
  )
  return workers.length === 0 ? {} : { workers }
}

/** What the acknowledgement of a delivery reads and writes beyond the shared state. */
export type AcknowledgementEnv = {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly state: ManagerState
  readonly leadReceipts: Map<string, (receipt: InboxReceipt) => void>
}

/** Tell a lead message's sender its manager read it, once: in a wake or in its own journal read. */
export function answerLeadReceipt(
  { opts, state, leadReceipts }: Omit<AcknowledgementEnv, 'bus'>,
  delivery: Delivery,
  stage: 'consumed' | 'offered' = 'consumed',
  inputExecutionId?: string,
): void {
  const event = delivery.record.event
  const messageId = event.type === 'lead-message' ? event.message.messageId : undefined
  const receipt = messageId === undefined ? undefined : leadReceipts.get(messageId)
  if (messageId === undefined || receipt === undefined) return
  leadReceipts.delete(messageId)
  try {
    receipt({
      status: stage,
      ...(inputExecutionId === undefined ? {} : { via: 'input' as const }),
      ...(event.type === 'lead-message' && event.message.interrupt
        ? { interrupted: false as const }
        : {}),
      messageId,
      attemptId:
        inputExecutionId ??
        `${opts.scope.view.root}#attempt-${delivery.attempt ?? state.driverAttempt ?? 1}`,
    })
  } catch {
    // A sender's receipt handler cannot change what this manager processed.
  }
}

export async function acknowledgeDeliveries(
  { opts, bus, state, leadReceipts }: AcknowledgementEnv,
  targets: ReadonlyArray<Delivery>,
  by: EventAcknowledgement['by'],
): Promise<number[]> {
  const fresh = targets.filter((delivery) => !delivery.acknowledged)
  if (fresh.length === 0) return []
  // A lead's steer or answer was read by the turn that processed it: answer its sender.
  for (const delivery of fresh) {
    answerLeadReceipt({ opts, state, leadReceipts }, delivery)
  }
  const seqs = fresh.map((delivery) => delivery.record.seq)
  await bus.publish(
    {
      type: 'acknowledgement',
      acknowledgement: detachedFrozen<EventAcknowledgement>({
        seqs,
        ...settledWorkers(fresh.map((delivery) => delivery.record)),
        by,
        ...(state.driverAttempt === undefined ? {} : { attempt: state.driverAttempt }),
      }),
    },
    { queue: false },
  )
  for (const delivery of fresh) delivery.acknowledged = true
  return seqs
}
