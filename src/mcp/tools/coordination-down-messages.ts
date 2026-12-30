import { randomUUID } from 'node:crypto'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { EventBus } from '../../runtime/supervise/event-bus'
import { INBOX_RECEIPT_KEY, type InboxReceipt } from '../../runtime/supervise/inbox'
import { workerReachListeners } from '../../runtime/supervise/machine-wait'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import { scopeNodeReaders } from '../../runtime/supervise/scope-observation'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { Scope } from '../../runtime/supervise/types'
import type { CoordinationToolsOptions } from './coordination-contracts'
import type { CoordinationEvent, EventAcknowledgement } from './coordination-events'
import { str } from './coordination-input'
import type {
  ContinuationInstruction,
  DownMessageDeliveryAttempt,
  DownMessageDeliveryOutcome,
  DownMessageEvent,
  SteerExpectation,
} from './coordination-messages'
import { messageActed, type WorkerActions } from './coordination-worker-actions'

/** Whether this worker's executor EXPOSES an inbox at all (`Scope.progress().steerable`). Guarded
 *  because the coordination tools may be bound to an older or hand-rolled scope that implements no
 *  `progress` at all: an unreadable steerability is "unknown", and the caller keeps the existing
 *  `runtime-has-no-inbox` answer rather than claiming a retryable window it cannot prove. */
function readsSteerable(scope: Scope<unknown>, workerId: string): boolean {
  const progress = (scope as Partial<Scope<unknown>>).progress
  if (typeof progress !== 'function') return false
  try {
    return progress(workerId)?.steerable === true
  } catch {
    return false
  }
}

/** Where a message came from, and what its delivery settles. */
interface DownMessageOrigin {
  readonly analyst?: string
  /** Called when a message that was held reaches its worker. */
  readonly onDelivered?: () => void
  /** Read in the same step as the send: false declines it. Not asked again once held. */
  readonly current?: () => boolean
}

/** One authorized message, kept while its worker has not started. */
interface HeldMessage {
  readonly instruction: ContinuationInstruction
  readonly message: Record<string, unknown>
  readonly origin: DownMessageOrigin
}

export function createDownMessages({
  opts,
  bus,
  actions,
  lifetime,
}: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly actions: WorkerActions
  readonly lifetime: AbortSignal | undefined
}) {
  // The down-leg: record a parent→child message on the bus for the audit trail (history +
  // subscribers) WITHOUT enqueuing it — the parent must never pull its own outbound message back.
  // Overloaded so the `answer` kind REQUIRES a questionId (no silent `?? ''` fallback to mask a bug).
  function sendDown(type: 'steer', down: DownMessageEvent, analyst?: string): Promise<void>
  function sendDown(type: 'answer', down: DownMessageEvent, questionId: string): Promise<void>
  async function sendDown(
    type: 'steer' | 'answer',
    down: DownMessageEvent,
    questionIdOrAnalyst?: string,
  ): Promise<void> {
    await bus.publish(
      type === 'answer'
        ? { type, down, questionId: str(questionIdOrAnalyst, 'questionId') }
        : questionIdOrAnalyst !== undefined
          ? { type, down, analyst: questionIdOrAnalyst }
          : { type, down },
      { queue: false },
    )
  }

  const authorizeInstruction = (
    kind: 'steer' | 'answer',
    workerId: string,
    instruction: string,
    interrupt: boolean,
    questionId?: string,
    expect?: SteerExpectation,
    receiptId: string = randomUUID(),
  ): ContinuationInstruction => {
    const workerIdentity = opts.scope.view.nodes.find((node) => node.id === workerId)?.identity
    let authorizedInstruction = instruction
    if (opts.authorizeDownMessage) {
      if (workerIdentity === undefined) {
        throw new Error(
          `coordination tools: cannot authorize ${kind} for worker ${JSON.stringify(workerId)} without durable identity`,
        )
      }
      const decision = detachedFrozen(
        opts.authorizeDownMessage(
          detachedFrozen({
            kind,
            workerId,
            workerIdentity,
            instruction,
            interrupt,
            ...(questionId !== undefined ? { questionId } : {}),
          }),
        ),
      )
      if (
        typeof decision !== 'object' ||
        decision === null ||
        Array.isArray(decision) ||
        typeof decision.instruction !== 'string' ||
        decision.instruction.length === 0
      ) {
        throw new Error('coordination tools: authorizeDownMessage must return an instruction')
      }
      authorizedInstruction = decision.instruction
    }
    return detachedFrozen({
      receiptId,
      kind,
      toWorker: workerId,
      instruction: authorizedInstruction,
      instructionDigest: canonicalCandidateDigest(authorizedInstruction),
      ...(workerIdentity !== undefined ? { workerIdentity } : {}),
      interrupt,
      ...(questionId !== undefined ? { questionId } : {}),
      ...(expect !== undefined ? { expect } : {}),
    })
  }

  /** Publish before `scope.send`: an awaited durable subscriber therefore commits the exact bytes
   * before the worker can observe them. */
  const recordInstruction = async (instruction: ContinuationInstruction): Promise<void> => {
    await bus.publish({ type: 'instruction', instruction }, { queue: false })
  }

  /** Commit delivery intent after the authorization receipt and before `Scope.send`. An attempt with
   * no matching outcome after a crash is explicitly unknown and must never be replayed. */
  const recordDeliveryAttempt = async (
    instruction: ContinuationInstruction,
  ): Promise<DownMessageDeliveryAttempt> => {
    const attempt = detachedFrozen({
      receiptId: instruction.receiptId,
      kind: instruction.kind,
      toWorker: instruction.toWorker,
      instructionDigest: instruction.instructionDigest,
      interrupt: instruction.interrupt,
      ...(instruction.questionId !== undefined ? { questionId: instruction.questionId } : {}),
    })
    await bus.publish({ type: 'delivery-attempt', attempt }, { queue: false })
    return attempt
  }

  /** One worker, read from the scope's own index when it has one, never by listing them all. */
  const nodeOf = (workerId: string) => {
    const reader = scopeNodeReaders.get(opts.scope)
    return reader === undefined
      ? opts.scope.view.nodes.find((candidate) => candidate.id === workerId)
      : reader.read(workerId)
  }

  const deliveryOutcome = (workerId: string, delivered: boolean): DownMessageDeliveryOutcome => {
    if (delivered) return 'delivered'
    if (opts.scope.signal.aborted) return 'scope-stopped'
    const node = nodeOf(workerId)
    if (!node) return 'unknown-worker'
    if (!isLiveNodeStatus(node.status)) return 'already-settled'
    if (node.machineWait !== undefined) return 'not-started'
    // A live worker whose executor EXPOSES an inbox but refused this well-formed message has an
    // inbox that is not open right now — its seat has not started, or it closed while the worker
    // finishes. Both are retryable windows on the SAME executor, never "can never receive".
    // `progress().steerable` is exactly "this executor implements `Executor.deliver`", so only a
    // live node whose executor has no inbox at all reads `runtime-has-no-inbox`.
    if (readsSteerable(opts.scope, workerId)) return 'not-started'
    return 'runtime-has-no-inbox'
  }

  const recordReceipt = (receipt: InboxReceipt): void => {
    bus
      .publish(
        {
          type: 'acknowledgement',
          acknowledgement: detachedFrozen<EventAcknowledgement>({
            seqs: [],
            by: receipt.status,
            messageId: receipt.messageId,
            ...(receipt.status !== 'failed'
              ? {
                  attemptId: receipt.attemptId,
                  ...(receipt.interrupted === false ? { interrupted: false } : {}),
                }
              : { reason: receipt.reason }),
          }),
        },
        { queue: false },
      )
      .catch(() => undefined)
  }

  // Messages for workers that have not started, in the order they were sent. Only a scope that says
  // when a worker starts can hold one.
  const held = new Map<string, HeldMessage[]>()
  const canHold = workerReachListeners.has(opts.scope)
  const startedNow = (workerId: string): boolean => {
    const node = nodeOf(workerId)
    return node?.status === 'running' && node.machineWait === undefined
  }

  const attemptDelivery = async (
    instruction: ContinuationInstruction,
    message: Record<string, unknown>,
    origin: DownMessageOrigin = {},
  ): Promise<DownMessageEvent> => {
    // An earlier message still waiting for this worker goes first.
    if (held.has(instruction.toWorker)) await deliverHeld(instruction.toWorker)
    const sent = { instruction, message, origin }
    const down = await dispatch(sent, !startedNow(instruction.toWorker))
    if (down.held) {
      const { current: _decided, ...kept } = origin
      held.set(instruction.toWorker, [
        ...(held.get(instruction.toWorker) ?? []),
        { ...sent, origin: kept },
      ])
      // It may have started while the refusal was recorded.
      if (startedNow(instruction.toWorker)) void deliverHeld(instruction.toWorker)
    }
    return down
  }

  /** Send one message and record what came of it. `hold` keeps one its worker cannot read yet. */
  const dispatch = async (
    { instruction, message, origin }: HeldMessage,
    hold: boolean,
  ): Promise<DownMessageEvent> => {
    await recordDeliveryAttempt(instruction)
    let delivered = false
    let outcome: DownMessageDeliveryOutcome
    let error: string | undefined
    try {
      if (lifetime?.aborted) {
        outcome = 'scope-stopped'
      } else if (origin.current?.() === false) {
        outcome = 'revision-changed'
      } else {
        delivered = opts.scope.send(instruction.toWorker, {
          ...message,
          messageId: instruction.receiptId,
          [INBOX_RECEIPT_KEY]: recordReceipt,
        })
        outcome = deliveryOutcome(instruction.toWorker, delivered)
      }
    } catch (cause) {
      outcome = 'runtime-error'
      error = cause instanceof Error ? cause.message : String(cause)
    }
    const result = {
      delivered,
      outcome,
      ...(canHold && hold && outcome === 'not-started' ? { held: true as const } : {}),
      ...(error !== undefined ? { error } : {}),
    }
    if (messageActed(result)) actions.record(instruction.toWorker, instruction.receiptId)
    const down = await recordDown(instruction, origin, result)
    if (error !== undefined) throw new Error(`coordination tools: delivery failed: ${error}`)
    return down
  }

  const recordDown = async (
    instruction: ContinuationInstruction,
    origin: DownMessageOrigin,
    result: Pick<DownMessageEvent, 'delivered' | 'outcome' | 'held' | 'error'>,
  ): Promise<DownMessageEvent> => {
    const down = detachedFrozen({
      receiptId: instruction.receiptId,
      toWorker: instruction.toWorker,
      instruction: instruction.instruction,
      instructionDigest: instruction.instructionDigest,
      ...result,
    })
    if (instruction.kind === 'answer') {
      await sendDown('answer', down, str(instruction.questionId, 'questionId'))
    } else {
      await sendDown('steer', down, origin.analyst)
    }
    return down
  }

  const flushes = new Map<string, Promise<number>>()
  /** Send a started worker what was held for it; answers how many it received. */
  const deliverHeld = (workerId: string): Promise<number> => {
    const running = flushes.get(workerId)
    if (running !== undefined) return running
    const flush = (async () => {
      let received = 0
      // Every worker that starts asks, and almost none has a message held: look for one first.
      for (let next = held.get(workerId)?.[0]; next; next = held.get(workerId)?.[0]) {
        if (!startedNow(workerId)) break
        // A send that threw is recorded as an error and is not sent twice.
        const down = await dispatch(next, true).catch(() => undefined)
        // The worker runs and its inbox is not open yet: its next sign of life asks again.
        if (down?.held) break
        const left = (held.get(workerId) ?? []).filter((message) => message !== next)
        if (left.length === 0) held.delete(workerId)
        else held.set(workerId, left)
        if (!down?.delivered) continue
        received += 1
        next.origin.onDelivered?.()
      }
      return received
    })().finally(() => flushes.delete(workerId))
    flushes.set(workerId, flush)
    return flush
  }

  // A worker that ended before it started never received what was held for it.
  bus.subscribe((record) => {
    if (record.event.type !== 'settled') return
    const workerId = record.event.worker.id
    const dropped = held.get(workerId) ?? []
    held.delete(workerId)
    for (const { instruction, origin } of dropped)
      void recordDown(instruction, origin, {
        delivered: false,
        outcome: 'already-settled',
      }).catch(() => undefined)
  })

  const steerWorker = async (
    workerId: string,
    instruction: string,
    options: {
      readonly interrupt?: boolean
      readonly expect?: SteerExpectation
      /** An operator's own id for this steer, used as its receipt id. */
      readonly operation?: { readonly id: string; readonly current: () => boolean }
    } = {},
  ): Promise<DownMessageEvent> => {
    const interrupt = options.interrupt === true
    const authorized = authorizeInstruction(
      'steer',
      workerId,
      instruction,
      interrupt,
      undefined,
      options.expect,
      options.operation?.id,
    )
    await recordInstruction(authorized)
    return await attemptDelivery(
      authorized,
      { steer: authorized.instruction, interrupt },
      options.operation === undefined ? {} : { current: options.operation.current },
    )
  }

  return {
    sendDown,
    authorizeInstruction,
    recordInstruction,
    attemptDelivery,
    steerWorker,
    deliverHeld,
  }
}
