import { ValidationError } from '../../errors'
import type { Scope } from '../../runtime'
import { armDeadlineTimer } from '../../runtime/supervise/deadline'
import { scopeEnvironmentPlace } from '../../runtime/supervise/environment-places'
import type { BusRecord, EventBus } from '../../runtime/supervise/event-bus'
import type { InboxReceipt } from '../../runtime/supervise/inbox'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { CoordinationToolsOptions, SettledWorker } from './coordination-contracts'
import { eventWorker, projectEvent } from './coordination-event-projection'
import {
  type AwaitWakeInput,
  type CoordinationEvent,
  type EventAcknowledgement,
  type ManagerWake,
  type TurnNews,
  type TurnNotes,
  wakeEventKinds,
} from './coordination-events'
import { type ManagerState, settledWorkers } from './coordination-manager-state'
import type { createRouteRouting } from './coordination-route-routing'
import type { createSettlementDrain } from './coordination-settlement-drain'
import {
  type createWorkerObservation,
  environmentWaitReport,
} from './coordination-worker-observation'

// Wait on the event bus without spending manager model turns.

type WaitingEnv = {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly state: ManagerState
  readonly ledger: ReadonlyArray<SettledWorker>
  readonly workers: ReturnType<typeof createWorkerObservation>
  readonly settlements: ReturnType<typeof createSettlementDrain>
  /** The flow's gates: each one asked and not yet routed is open work that no worker holds. */
  readonly routes: Pick<ReturnType<typeof createRouteRouting>, 'isDeciding' | 'nextDecision'>
  readonly ready: () => Promise<void>
  readonly nodeForWorker: (id: string) => unknown
  readonly leadPublishing: () => number
  readonly openReceiptCount: () => number
}

export function createManagerWaiting(env: WaitingEnv) {
  return {
    ensureDrain: ensureDrain.bind(null, env),
    hasOpenWork: hasOpenWork.bind(null, env),
    awaitWake: awaitWake.bind(null, env),
    awaitSettlement: awaitSettlement.bind(null, env),
    turnNotes: {
      next: nextTurnNews.bind(null, env),
      settle: settleTurnNote.bind(null, env),
    } satisfies TurnNotes,
  }
}

function ensureDrain({ state, settlements }: WaitingEnv): Promise<boolean> {
  if (!state.inFlightDrain)
    state.inFlightDrain = settlements.drainSettlement().finally(() => {
      state.inFlightDrain = null
    })
  return state.inFlightDrain
}

async function settledWithoutDrain({ state, settlements }: WaitingEnv): Promise<void> {
  // A blocking drain owns whatever it takes from the cursor.
  if (state.inFlightDrain) return
  state.inFlightDrain = (async () => {
    let drained = false
    while (await settlements.drainSettlement('nextResolved')) drained = true
    return drained
  })().finally(() => {
    state.inFlightDrain = null
  })
  await state.inFlightDrain
}

function hasOpenWork(env: WaitingEnv, options?: { readonly includeSettled?: boolean }): boolean {
  if (env.workers.hasPendingWorker()) return true
  // wakeEventKinds includes all result kinds counted by openWork.
  const pending =
    options?.includeSettled !== false
      ? env.bus.pending(wakeEventKinds) > 0
      : env.bus
          .queued([...wakeEventKinds, 'question'])
          .some((record) => record.event.type !== 'settled')
  return (
    pending ||
    env.openReceiptCount() > 0 ||
    env.leadPublishing() > 0 ||
    // A settlement taken from the cursor and still being published, with its analysis.
    env.settlements.isBusy() ||
    env.routes.isDeciding()
  )
}

// Every live worker reports progress and none is stalled; unknown progress counts as stalled. One
// without a machine makes none, so its manager is still woken to reconsider it. An open gate with no
// worker beside it is a quiet wait: only a person can move it.
function openWorkProgressing({ routes, workers }: WaitingEnv): boolean {
  const running = workers.openWork().running
  if (running.length === 0) return routes.isDeciding()
  return running.every((node) => {
    const progress = workers.readProgress(node.id)
    return progress?.stalled === false && progress.machineWait === undefined
  })
}

// Child questions wake the manager; its own ask_parent is record-only.
const isWorkerQuestion = ({ nodeForWorker }: WaitingEnv, event: CoordinationEvent): boolean =>
  event.type === 'question' && nodeForWorker(event.question.from) !== undefined

const workerQuestionPending = (env: WaitingEnv): boolean =>
  env.bus.queued(['question']).some((record) => isWorkerQuestion(env, record.event))

/** What a finished wait reports: the wake it ended on, beyond the events it will pull. */
type WaitOutcome = {
  readonly outsideWake: boolean
  readonly quietHeartbeats: number
  readonly deadlineAt: number
  /** The wait ended at the deadline warning, measured by its own capped debounce, not the clock. */
  readonly deadlineDue?: boolean
}

async function awaitWake(env: WaitingEnv, input: AwaitWakeInput): Promise<ManagerWake | undefined> {
  const { bus, state } = env
  const startedAt = Date.now()
  await env.ready()
  await settledWithoutDrain(env)
  if (!hasOpenWork(env) || input.signal.aborted) return undefined
  const waited = await waitForWakeCondition(env, input, startedAt)
  if (waited === undefined) return undefined
  const { outsideWake, quietHeartbeats, deadlineAt, deadlineDue } = waited
  const events: Array<Record<string, unknown> & { readonly eventSeq: number }> = []
  const pulledKinds: ReadonlyArray<CoordinationEvent['type']> = workerQuestionPending(env)
    ? [...wakeEventKinds, 'question']
    : wakeEventKinds
  for (let next = bus.pullRecord(pulledKinds); next; next = bus.pullRecord(pulledKinds)) {
    state.deliveries.push({
      record: next,
      attempt: input.attempt ?? state.driverAttempt,
      acknowledged: false,
    })
    events.push({ ...projectEvent(next.event), eventSeq: next.seq })
  }
  if (events.length === 0 && !outsideWake && !hasOpenWork(env)) return undefined
  // A due deadline warning names the wake even when events ride along; otherwise the manager is
  // woken once for the events and again, at once, for the warning.
  const reason =
    deadlineDue === true || Date.now() >= deadlineAt
      ? 'deadline'
      : events.length > 0 || outsideWake
        ? 'events'
        : 'heartbeat'
  if (reason === 'deadline') state.deadlineNoticeDelivered = true
  return detachedFrozen<ManagerWake>({
    reason,
    events,
    live: env.workers.liveSnapshot(),
    freeSlots: env.workers.freeWorkerSlots(),
    ...environmentWaitReport(env.opts.scope),
    idleMs: Date.now() - startedAt,
    ...(quietHeartbeats === 0 ? {} : { quietHeartbeats }),
  })
}

/**
 * Block until an event, the heartbeat, the deadline, an outside wake or an abort. `undefined`
 * means the manager was aborted. A heartbeat with nothing new costs no model turn while every live
 * worker is still making progress: Runtime re-arms it and keeps waiting. magnetar-rust-20261018b
 * spent 58 of its root's 79 turns, about 37% of root spend, on 15-minute wakes that changed
 * nothing. A stalled worker, no live worker, or the deadline still wakes the manager.
 */
async function waitForWakeCondition(
  env: WaitingEnv,
  input: AwaitWakeInput,
  startedAt: number,
): Promise<WaitOutcome | undefined> {
  const { bus, state, workers } = env
  let quietHeartbeats = 0
  let heartbeatAt = startedAt + Math.max(0, input.heartbeatMs)
  const deadlineAt = input.deadlineAt ?? Number.POSITIVE_INFINITY
  let wakeAt = Math.min(heartbeatAt, deadlineAt)
  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  let outsideWake = false
  try {
    const queuedEvent = new Promise<void>((resolve) => {
      // Once the record is pull-visible: a subscriber runs before the record is queued.
      unsubscribe = bus.onQueued((record) => {
        if (
          (wakeEventKinds as ReadonlyArray<string>).includes(record.event.type) ||
          isWorkerQuestion(env, record.event)
        )
          resolve()
      })
    })
    let elapsed: Promise<void> = Promise.resolve()
    const armTimer = (): void => {
      if (timer) clearTimeout(timer)
      elapsed = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, wakeAt - Date.now()))
        // Held: a manager waiting for its workers is live work, and must keep its process up.
      })
    }
    armTimer()
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve()
      input.signal.addEventListener('abort', onAbort, { once: true })
    })
    const outside = (input.alsoWakeOn ?? new Promise<never>(() => undefined)).then(() => {
      outsideWake = true
    })
    // Stop retrying an idle cursor while other event sources remain open.
    let cursorIdle = false
    for (;;) {
      while (
        bus.pending(wakeEventKinds) === 0 &&
        !workerQuestionPending(env) &&
        !outsideWake &&
        !input.signal.aborted &&
        !state.stopped &&
        Date.now() < wakeAt
      ) {
        // Both executing and completed-but-unread children still need cursor delivery.
        const drained =
          !cursorIdle && workers.hasPendingWorker()
            ? ensureDrain(env)
            : new Promise<boolean>(() => undefined)
        const done = await Promise.race([
          drained.then((value) => (value ? 'drained' : 'idle')),
          queuedEvent.then(() => 'queued' as const),
          elapsed.then(() => 'elapsed' as const),
          aborted.then(() => 'aborted' as const),
          outside.then(() => 'outside' as const),
          env.routes.nextDecision().then(() => 'decided' as const),
        ])
        if (done === 'idle') cursorIdle = true
        // A decision queues no event. It started more work, or it was the last of the flow's.
        if (done === 'decided') {
          cursorIdle = false
          if (!hasOpenWork(env)) break
        }
        // A drained settle can close the work with nothing queued to wake on: a map item settles
        // without a wake, and on a resume its join and every step after it replay from the journal.
        if ((done === 'idle' || done === 'drained') && !hasOpenWork(env)) break
      }
      if (
        input.quietWhileProgressing === true &&
        input.heartbeatMs > 0 &&
        bus.pending(wakeEventKinds) === 0 &&
        !workerQuestionPending(env) &&
        !outsideWake &&
        !input.signal.aborted &&
        Date.now() >= heartbeatAt &&
        Date.now() < deadlineAt &&
        openWorkProgressing(env)
      ) {
        quietHeartbeats += 1
        heartbeatAt = Date.now() + input.heartbeatMs
        wakeAt = Math.min(heartbeatAt, deadlineAt)
        armTimer()
        continue
      }
      break
    }
    if (input.signal.aborted) return undefined
    // A settlement queued mid-flush still has its analysis to publish: let that bounded flush
    // finish, so the settlement and the finding it triggers ride one wake.
    if (env.settlements.isFlushing() && env.state.inFlightDrain !== null) {
      await env.state.inFlightDrain.catch(() => false)
    }
    // Coalesce: whatever else lands within the debounce rides the same wake. Only while other
    // workers still run: with none, nothing else is coming. The debounce never runs past the
    // deadline warning: a 2 s wait there pushed a late settlement past the deadline itself.
    const debounceMs = Math.min(input.debounceMs, Math.max(0, deadlineAt - Date.now()))
    let deadlineDue = false
    if (
      bus.pending(wakeEventKinds) > 0 &&
      debounceMs > 0 &&
      workers.openWork().running.length > 0
    ) {
      await Promise.race([
        new Promise<void>((resolve) => {
          setTimeout(resolve, debounceMs)
        }),
        aborted,
      ])
      if (input.signal.aborted) return undefined
      // A timer can fire before Date.now() reaches its target when the event loop runs behind,
      // so a debounce capped at the warning marks the warning due instead of re-reading the clock.
      deadlineDue = debounceMs < input.debounceMs
      await settledWithoutDrain(env)
    }
    return { outsideWake, quietHeartbeats, deadlineAt, deadlineDue }
  } finally {
    unsubscribe?.()
    if (timer) clearTimeout(timer)
    if (onAbort) input.signal.removeEventListener('abort', onAbort)
  }
}

async function awaitSettlement(
  env: WaitingEnv,
  workerIds: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<ReadonlyArray<string>> {
  const { opts, ledger } = env
  const place = scopeEnvironmentPlace(opts.scope)
  if (place?.bounded && place.held > 0)
    throw new ValidationError(
      'awaitSettlement: this run bounds open environments (environmentPlaces), and this turn holds one that the awaited worker may need; end the turn, and its settlement starts the next one',
    )
  const wanted = new Set(workerIds)
  const settledIds = () => ledger.filter((worker) => wanted.has(worker.id)).map((w) => w.id)
  await env.ready()
  for (;;) {
    await settledWithoutDrain(env)
    const hit = settledIds()
    if (hit.length > 0) return hit
    signal?.throwIfAborted()
    const live = ((opts.scope as Partial<Scope<unknown>>).view?.nodes ?? []).some(
      (node) => wanted.has(node.id) && isLiveNodeStatus(node.status),
    )
    if (!live) return []
    const drained = await (signal === undefined
      ? ensureDrain(env)
      : Promise.race([
          ensureDrain(env),
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ]))
    if (!drained && settledIds().length === 0) return []
  }
}

/** The events a running turn hears at once: a worker ended, is stuck, or waits for an answer. An
 *  analyst's review, a lead's message and a late tool result need their full text, so they wait for
 *  the wake (a lead's message has its own live route). */
function isTurnNews(env: WaitingEnv, { event }: BusRecord<CoordinationEvent>): boolean {
  if (event.type === 'finding')
    return event.finding.analyst === 'machine' || event.finding.analyst.startsWith('online:')
  // A restart publishes every earlier ending again. This one was sent before.
  if (event.type === 'settled')
    return !(event.worker.resumed && env.state.toldBefore.has(event.worker.id))
  return event.type === 'map' || isWorkerQuestion(env, event)
}

/** Live workers silent for `silentAfterMs` and not named since, with the instant to look again. */
function silentWorkers({ workers, state }: WaitingEnv, silentAfterMs: number) {
  const now = Date.now()
  const silent: Array<TurnNews['silent'][number]> = []
  let lookAgainAt = now + silentAfterMs
  for (const { id } of workers.openWork().running) {
    const progress = workers.readProgress(id)
    if (progress === undefined || progress.machineWait !== undefined) continue
    if (state.namedSilent.get(id) === progress.lastActivityAt) continue
    if (progress.stalled && progress.idleMs >= silentAfterMs)
      silent.push({
        worker: id,
        idleMs: progress.idleMs,
        lastActivityAt: progress.lastActivityAt,
      })
    else lookAgainAt = Math.min(lookAgainAt, now + silentAfterMs - progress.idleMs)
  }
  return { silent, lookAgainAt: Math.max(lookAgainAt, now + 1_000) }
}

/**
 * Wait, beside a running turn, for news of its workers. It drains the settlement cursor as a wake
 * does, through the one shared drain, and leaves every event queued: `settleTurnNote` takes what
 * the turn received, and the next wake carries the rest.
 */
async function nextTurnNews(
  env: WaitingEnv,
  { signal, debounceMs, silentAfterMs, onStep }: Parameters<TurnNotes['next']>[0],
): Promise<TurnNews | undefined> {
  const { bus, workers, state, opts } = env
  await env.ready()
  // An ending this manager received before a restart waits for nobody: it is delivered already.
  for (const { seq, event } of bus.queued(['settled']))
    if (event.type === 'settled' && event.worker.resumed && state.toldBefore.get(event.worker.id))
      deliverToTurn(env, seq)
  let changed = (): void => undefined
  // One waiter on the drain at a time. An idle cursor is asked again after an event or a step.
  let draining = false
  let cursorIdle = false
  const notify = (): void => {
    cursorIdle = false
    changed()
  }
  const unsubscribes = [bus.onQueued(notify), onStep(notify)]
  signal.addEventListener('abort', notify, { once: true })
  const drain = (): void => {
    if (draining || cursorIdle || !workers.hasPendingWorker()) return
    draining = true
    const drained = (more: boolean): void => {
      draining = false
      cursorIdle = !more
      changed()
    }
    // A settlement that could not be published stays pending, and the wake reports the failure.
    void ensureDrain(env).then(drained, () => drained(false))
  }
  let silent: TurnNews['silent'] = []
  let lookAgainAt = silentAfterMs > 0 ? 0 : Number.POSITIVE_INFINITY
  let newsSince: number | undefined
  try {
    while (!signal.aborted) {
      if (Date.now() >= lookAgainAt) ({ silent, lookAgainAt } = silentWorkers(env, silentAfterMs))
      const records = bus
        .queued()
        .filter((record) => !state.unconfirmedNotes.has(record.seq) && isTurnNews(env, record))
      let sendAt = Number.POSITIVE_INFINITY
      if (records.length > 0 || silent.length > 0) {
        newsSince ??= Date.now()
        // As at a wake, more can only come while other workers run.
        sendAt = newsSince + (workers.hasPendingWorker() ? debounceMs : 0)
        if (Date.now() >= sendAt) return turnNews(opts.scope, records, silent)
      }
      const next = new Promise<void>((resolve) => {
        changed = resolve
      })
      drain()
      const wakeAt = Math.min(sendAt, lookAgainAt)
      const clearTimer = Number.isFinite(wakeAt)
        ? armDeadlineTimer(Math.max(0, wakeAt - Date.now()), changed, true)
        : undefined
      await next
      clearTimer?.()
    }
    return undefined
  } finally {
    for (const unsubscribe of unsubscribes) unsubscribe()
    signal.removeEventListener('abort', notify)
  }
}

/** The news with each worker's label, and without the silence of a worker that ended since. */
function turnNews(
  scope: Partial<Scope<unknown>>,
  records: TurnNews['records'],
  silent: TurnNews['silent'],
): TurnNews {
  const reported = new Set(records.map((record) => eventWorker(record.event)))
  const still = silent.filter(({ worker }) => !reported.has(worker))
  for (const { worker } of still) reported.add(worker)
  return {
    records,
    silent: still,
    labels: Object.fromEntries(
      (scope.view?.nodes ?? []).flatMap((node) =>
        reported.has(node.id) && node.label ? [[node.id, node.label]] : [],
      ),
    ),
  }
}

/** Take one queued event as delivered to the running attempt. */
function deliverToTurn(
  { bus, state }: WaitingEnv,
  seq: number,
): BusRecord<CoordinationEvent> | undefined {
  const record = bus.take?.(seq)
  if (record !== undefined)
    state.deliveries.push({ record, attempt: state.driverAttempt, acknowledged: false })
  return record
}

async function settleTurnNote(
  env: WaitingEnv,
  news: TurnNews,
  receipt: InboxReceipt,
): Promise<void> {
  const { bus, state } = env
  const taken = receipt.status !== 'failed'
  for (const { worker, lastActivityAt } of news.silent)
    state.namedSilent.set(worker, lastActivityAt)
  const carried: Array<BusRecord<CoordinationEvent>> = []
  for (const queued of news.records) {
    const record = taken ? deliverToTurn(env, queued.seq) : queued
    if (record === undefined) continue
    if (!taken) state.unconfirmedNotes.add(record.seq)
    carried.push(record)
  }
  if (carried.length === 0) return
  await bus.publish(
    {
      type: 'acknowledgement',
      acknowledgement: detachedFrozen<EventAcknowledgement>({
        seqs: carried.map(({ seq }) => seq),
        ...settledWorkers(carried),
        by: taken ? 'queued' : 'failed',
        messageId: receipt.messageId,
        ...(state.driverAttempt === undefined ? {} : { attempt: state.driverAttempt }),
        ...(receipt.status === 'failed'
          ? { reason: receipt.reason }
          : { attemptId: receipt.attemptId }),
      }),
    },
    { queue: false },
  )
}
