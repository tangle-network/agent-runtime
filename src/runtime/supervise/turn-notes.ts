/**
 * Tell a lead about its workers while its own turn runs.
 *
 * A lead heard that a worker had finished only at its next wake, after its turn. A lead that works
 * for an hour in one turn therefore planned around workers that had failed 50 minutes earlier. Here
 * a finished, failed or stuck worker reaches the running turn as one short note, by the same live
 * route a steer takes. What no note carried stays queued, and the next wake delivers it as before.
 */

import { randomUUID } from 'node:crypto'
import { HARNESS_ROWS, type HarnessRow } from '@tangle-network/cli-agent-registry/harness-contracts'
import type { TurnNews, TurnNotes } from '../../mcp/tools/coordination-events'
import { sleep } from '../util'
import type { ExecutorProgressEvent } from './contracts/execution-events'
import { INBOX_RECEIPT_KEY, type InboxReceipt } from './inbox'
import { composeTurnNote, type ManagerWakePolicy } from './wake'

/** How long to wait before the first repeat of a note no turn could take. Doubles up to a minute:
 *  a harness that retries its model call takes no note for a few seconds, and then runs on. */
const FIRST_REPEAT_MS = 2_000
const LONGEST_REPEAT_MS = 60_000

/** The session wires on which a message joins the running turn at its next model call. */
const JOINING_WIRES: ReadonlySet<string> = new Set([
  'claude-stream',
  'codex-app-server',
  'droid-jsonrpc',
  'opencode-http',
  'pi-rpc',
])

/**
 * Whether a message sent to this harness's running turn joins it. Its registry row says how the
 * message lands. Some rows cancel the work in progress to deliver one, which a steer may do and a
 * note must not, so those leads keep hearing of their workers after the turn.
 */
export function harnessTakesNotes(harness: string | undefined): boolean {
  if (harness === undefined || !Object.hasOwn(HARNESS_ROWS, harness)) return false
  const row: HarnessRow = HARNESS_ROWS[harness as keyof typeof HARNESS_ROWS]
  const declared = row.capabilities.steer.kind
  if (declared === 'unsupported' || declared === 'missing' || declared === 'unmeasured')
    return false
  // The first wire that is not a one-shot command carries the session's turns.
  const wire = row.wires.find(({ kind }) => kind !== 'exec')
  if (wire === undefined) return false
  // An ACP agent names a method or command of its own, or its prompt is cut short.
  if (wire.kind === 'acp') return typeof wire.steer === 'object'
  if (wire.kind === 'claude-stream' && wire.steer === 'none') return false
  return JOINING_WIRES.has(wire.kind)
}

/**
 * The model calls one running turn has made, as its output shows them: the lead's own text,
 * reasoning or tool call after a tool result. A note is read when a call starts, so the first call
 * after a note proves the lead has it.
 */
export interface TurnSteps {
  readonly count: number
  /** Report one model event. An adapter that does not say what arrived reports a step. */
  report(event?: ExecutorProgressEvent): void
  /** Called at each step; returns the unsubscribe. */
  subscribe(handler: () => void): () => void
}

export function createTurnSteps(): TurnSteps {
  const handlers = new Set<() => void>()
  let count = 0
  let callEnded = true
  const isStep = (event: ExecutorProgressEvent | undefined): boolean => {
    if (event === undefined) return true
    // A subagent's calls run inside one of the lead's own.
    if ((event.kind === 'tool_call' || event.kind === 'tool_result') && event.childId !== undefined)
      return false
    if (event.kind === 'tool_result') callEnded = true
    const output =
      event.kind === 'text_delta' || event.kind === 'reasoning_delta' || event.kind === 'tool_call'
    return output && callEnded
  }
  return {
    get count() {
      return count
    },
    report(event) {
      if (!isStep(event)) return
      callEnded = false
      count += 1
      for (const handler of [...handlers]) handler()
    },
    subscribe(handler) {
      handlers.add(handler)
      return () => {
        handlers.delete(handler)
      }
    },
  }
}

function stepAfter(steps: TurnSteps, count: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || steps.count > count) return resolve()
    const done = (): void => {
      unsubscribe()
      signal.removeEventListener('abort', done)
      resolve()
    }
    const unsubscribe = steps.subscribe(done)
    signal.addEventListener('abort', done, { once: true })
  })
}

/** Send one note into the running turn. Undefined when the turn ended before an answer came. */
function sendNote(
  deliver: (message: unknown) => boolean,
  messageId: string,
  text: string,
  signal: AbortSignal,
): Promise<InboxReceipt | undefined> {
  return new Promise((resolve) => {
    const ended = (): void => resolve(undefined)
    signal.addEventListener('abort', ended, { once: true })
    const answer = (receipt: InboxReceipt): void => {
      signal.removeEventListener('abort', ended)
      resolve(receipt)
    }
    if (!deliver({ notice: text, messageId, [INBOX_RECEIPT_KEY]: answer }))
      answer({
        status: 'failed',
        messageId,
        cause: 'unavailable',
        reason: 'no turn is running that can take a note',
      })
  })
}

/**
 * Send worker news into one running turn until `signal` ends it.
 *
 * One note at a time: the next waits for the lead's next model call, so it has read the last one,
 * and whatever happened meanwhile rides together. A note no turn could take is composed again under a
 * new operation id. One whose delivery stays unknown is never sent again; its events stay queued
 * for the wake, because the lead may have it and may not.
 */
export async function tellDuringTurn({
  notes,
  deliver,
  takesNotes,
  steps,
  policy,
  signal,
}: {
  readonly notes: TurnNotes
  readonly deliver: (message: unknown) => boolean
  readonly takesNotes: () => boolean
  readonly steps: TurnSteps
  readonly policy: Required<Pick<ManagerWakePolicy, 'heartbeatMs' | 'debounceMs'>>
  readonly signal: AbortSignal
}): Promise<void> {
  let repeatMs = FIRST_REPEAT_MS
  let read = 0
  for (;;) {
    await stepAfter(steps, read, signal)
    if (signal.aborted) return
    if (!takesNotes()) {
      read = steps.count
      continue
    }
    const news: TurnNews | undefined = await notes.next({
      signal,
      debounceMs: policy.debounceMs,
      silentAfterMs: policy.heartbeatMs,
      onStep: steps.subscribe,
    })
    if (news === undefined) return
    const messageId = `worker-note:${randomUUID()}`
    const receipt = await sendNote(deliver, messageId, composeTurnNote(news), signal)
    // Read before the news is recorded: the lead's next model call may start meanwhile.
    const answeredAt = steps.count
    if (receipt?.status === 'failed' && receipt.cause === 'unavailable') {
      await sleep(repeatMs, signal)
      repeatMs = Math.min(repeatMs * 2, LONGEST_REPEAT_MS)
      continue
    }
    await notes.settle(
      news,
      receipt ?? {
        status: 'failed',
        messageId,
        cause: 'unconfirmed',
        reason: 'the turn ended before the note was answered',
      },
    )
    repeatMs = FIRST_REPEAT_MS
    read = answeredAt
  }
}
