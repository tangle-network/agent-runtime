/**
 * Hand a lead's parked messages to the turn that runs now.
 *
 * A steer that arrives while no execution can take it waits in the manager's own queue for the next
 * turn. A native turn can run for an hour, so a steer sent in the seconds between a sealed input and
 * its live execution waited that long (agent-runtime#3230). Here every waiting message is offered to
 * the running execution as soon as it takes steers, and its sender is told why one was refused.
 */

import { randomUUID } from 'node:crypto'
import type { LeadMessage } from '../../mcp/tools/coordination-events'
import { sleep } from '../util'
import { errMessage } from './error-message'
import { INBOX_RECEIPT_KEY, type InboxReceipt } from './inbox'

/** The wait before a parked message is offered. It doubles while the execution refuses. */
const FIRST_OFFER_MS = 1_000
const LONGEST_OFFER_MS = 60_000
/** How long an ended turn waits for the answer to a message it was offered. */
const LAST_ANSWER_MS = 5_000

/** What running executions said to the messages that still wait, by the sender's message id. */
export interface MessageRefusals {
  refused(messageId: string, reason: string): void
  reason(messageId: string): string | undefined
  /** The id of the next offer. A provider replays its first answer to an id it has seen. */
  nextOperationId(messageId: string | undefined): string
  forget(messageId: string): void
}

export function createMessageRefusals(): MessageRefusals {
  const refusals = new Map<string, { count: number; reason: string }>()
  return {
    refused(messageId, reason) {
      refusals.set(messageId, { count: (refusals.get(messageId)?.count ?? 0) + 1, reason })
    },
    reason: (messageId) => refusals.get(messageId)?.reason,
    nextOperationId(messageId) {
      if (messageId === undefined) return `lead-message:${randomUUID()}`
      const count = refusals.get(messageId)?.count ?? 0
      return count === 0 ? messageId : `${messageId}#${count + 1}`
    },
    forget: (messageId) => void refusals.delete(messageId),
  }
}

/** One message leased from the manager's queue. No wake, read or tool response takes it meanwhile. */
export interface ParkedMessage {
  readonly message: LeadMessage
  /** The execution answered: the sender gets this receipt and the message leaves the queue. */
  answer(receipt: InboxReceipt): void
  /** No execution took it: it waits in the queue again. */
  release(): void
}

/**
 * Offer every parked message to the running turn until `signal` ends it. A refused message goes back
 * to the queue and is offered again under a new operation id. One whose delivery stays unknown is
 * never offered again, because the execution may have it.
 */
export async function relayParkedMessages({
  lease,
  arrival,
  steersLive,
  deliver,
  refusals,
  signal,
}: {
  readonly lease: () => ReadonlyArray<ParkedMessage>
  /** Resolves when a message is queued. */
  readonly arrival: (signal: AbortSignal) => Promise<void>
  readonly steersLive: () => boolean
  readonly deliver: (message: unknown) => boolean
  readonly refusals: MessageRefusals
  readonly signal: AbortSignal
}): Promise<void> {
  let waitMs = FIRST_OFFER_MS
  for (;;) {
    await sleep(waitMs, signal)
    if (signal.aborted) return
    if (!steersLive()) continue
    const parked = lease()
    if (parked.length === 0) {
      waitMs = FIRST_OFFER_MS
      // The minute covers a message that another reader held and then put back.
      const listening = new AbortController()
      const until = AbortSignal.any([signal, listening.signal])
      await Promise.race([arrival(until), sleep(LONGEST_OFFER_MS, until)])
      listening.abort()
      continue
    }
    let refused = false
    // In the order they were sent: each waits for the answer to the one before it.
    for (const [index, item] of parked.entries()) {
      if (refused || signal.aborted) {
        for (const later of parked.slice(index)) later.release()
        break
      }
      refused = !(await offer(item, deliver, refusals, signal))
    }
    waitMs = refused ? Math.min(waitMs * 2, LONGEST_OFFER_MS) : FIRST_OFFER_MS
  }
}

/** Offer one message. False when the execution refused it and it waits again. */
async function offer(
  { message, answer, release }: ParkedMessage,
  deliver: (message: unknown) => boolean,
  refusals: MessageRefusals,
  signal: AbortSignal,
): Promise<boolean> {
  const messageId = refusals.nextOperationId(message.messageId)
  const receipt = await answered(messageId, signal, (settle) =>
    deliver({
      [message.kind]: message.text,
      interrupt: message.interrupt,
      ...(message.questionId === undefined ? {} : { questionId: message.questionId }),
      messageId,
      [INBOX_RECEIPT_KEY]: settle,
    }),
  )
  const waitsOn = receipt === undefined ? 'no execution was live to take it' : refusal(receipt)
  if (waitsOn === undefined) {
    if (message.messageId !== undefined) refusals.forget(message.messageId)
    answer(receipt!)
    return true
  }
  if (receipt !== undefined && message.messageId !== undefined)
    refusals.refused(message.messageId, waitsOn)
  release()
  return false
}

/** Why this message still waits, or undefined when its delivery is settled. */
function refusal(receipt: InboxReceipt): string | undefined {
  return receipt.status === 'failed' &&
    (receipt.cause === 'unavailable' || receipt.cause === 'closed')
    ? receipt.reason
    : undefined
}

/** The execution's answer, or undefined when nothing took the message. */
function answered(
  messageId: string,
  signal: AbortSignal,
  send: (settle: (receipt: InboxReceipt) => void) => boolean,
): Promise<InboxReceipt | undefined> {
  return new Promise((resolve) => {
    const settled = new AbortController()
    const settle = (receipt: InboxReceipt | undefined): void => {
      signal.removeEventListener('abort', ended)
      settled.abort()
      resolve(receipt)
    }
    // An offer can cross the end of its turn. Its answer still comes, or the outcome is unknown.
    const unconfirmed = (reason: string): void =>
      settle({ status: 'failed', messageId, cause: 'unconfirmed', reason })
    const ended = (): void =>
      void sleep(LAST_ANSWER_MS, settled.signal).then(() =>
        unconfirmed('the turn ended before the execution answered'),
      )
    signal.addEventListener('abort', ended, { once: true })
    try {
      if (!send(settle)) settle(undefined)
    } catch (error) {
      unconfirmed(`the execution failed on it: ${errMessage(error)}`)
    }
  })
}
