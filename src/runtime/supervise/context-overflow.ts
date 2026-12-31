/**
 * A harness conversation that cannot continue, because it grew past its model's context window or
 * because its harness does not reopen it, and the transition that replaces it with a new
 * conversation in the same environment.
 *
 * elliptic-grh-open-20261126a's root ran 117 executions in one native session of one box for six
 * hours. Its next request was refused as too long (spawn journal row 2261: APIError 400, upstream
 * code 1261, "Prompt 超长"); the retry sent the same session again and was refused the same way
 * (row 2272), which ended the run `repeated-failure`. A conversation refused for its length is
 * refused on every retry, so the retry loop starts a new one instead, from a handoff the run
 * retained and verified, and counts it as a context transition rather than a failed attempt.
 *
 * agent-runtime#3372's lead was lost the other way: its environment, files and workers were there,
 * and Codex did not reopen its saved thread within 60 s. A slow host can cause that once, so the
 * same conversation is tried once more before a new one replaces it.
 */

import { CONTEXT_OVERFLOW_CODES } from '../../tool-loop-core'
import { causeChain } from './error-message'
import { turnFailureOf } from './executor-outcome'

/** How agent-container's OpenCode adapter prints a refused turn when no code field survives:
 *  `(<name> <status>) (upstream code <code>)[: <provider reason>]` (sdk-provider-opencode,
 *  `nativeTurnFailure`). Row 2261's outcome carried only this line. */
const PRINTED_REFUSAL =
  /\([A-Za-z][A-Za-z0-9_]{0,63} (\d{3})\) \(upstream code ([0-9a-z_]{1,48})\)(?::\s*([^\n]{1,300}))?/u

/** Sandbox's code for a saved conversation its harness cannot reopen ("Start a new session; this
 *  one cannot resume"). */
const NOT_REOPENED_CODE = 'session_rehydration_failed'

/** The same failure from Codex where no code arrives with it: an older Sandbox, or a result read
 *  back through a provider that keeps the text alone. */
const PRINTED_NOT_REOPENED = /request "thread\/resume" timed out after \d+ms/u

/** Why a conversation cannot continue, as its provider or harness confirmed it. */
export interface ContextOverflow {
  /** `too-long`: the provider refused a request longer than the model accepts. `not-reopened`: the
   *  harness could not reopen the saved conversation. Absent on earlier records, all `too-long`. */
  readonly kind?: 'too-long' | 'not-reopened'
  /** `1261` or `context_length_exceeded`; `session_rehydration_failed` for `not-reopened`. */
  readonly code: string
  /** The HTTP status the refusal carried, when it carried one. */
  readonly status?: number
  /** The provider's or harness's own words, bounded. */
  readonly reason?: string
  /** `typed`: a code field named it. `printed`: only the harness's failure line did. */
  readonly source: 'typed' | 'printed'
}

/**
 * What a new conversation starts from after its predecessor ended. Every part is retained by
 * the run and was verified before the new conversation started: the provider confirmed it still
 * holds the environment, and each ref was read back and matched its content address.
 */
export interface ContextHandoff {
  /** The environment both conversations run in. */
  readonly environmentId: string
  /** The conversation that ended: its native session, its last execution, which failed, that
   *  failure's committed result, and the profile digest the turn was admitted under. The new
   *  conversation's own admission names the same profile: the same instructions, tools and seat. */
  readonly from: {
    readonly sessionId: string
    readonly executionId: string
    readonly resultRef: string
    readonly profileDigest?: string
  }
  /** The last turn this node committed, where the new conversation is told it left off. */
  readonly lastTurn: { readonly resultRef: string; readonly at: string }
  /** The run's original task, the same objective, by content address. */
  readonly taskRef: string
  /** Rows in the coordinator's journal when the transition began; the new conversation is given
   *  the run state they hold, and reads them with its journal tool. */
  readonly journalRows: number
  /** The run's pool when the transition began: the new conversation spends from the same one,
   *  under the same deadline. */
  readonly budget: { readonly tokensLeft: number; readonly deadlineMs: number }
}

/**
 * The verified handoff, with the excerpt of the last committed turn the new conversation is given,
 * or why no new conversation can start.
 */
export type ContextHandoffVerdict =
  | { readonly handoff: ContextHandoff; readonly lastTurn: string }
  | { readonly refused: string }

/** What the drive that starts the new conversation carries (`DriverReentry`, `driver-failure`). */
export interface ContextTransition {
  /** 1-based: which context transition of this driver loop this is. */
  readonly transition: number
  readonly overflow: ContextOverflow
  readonly handoff: ContextHandoff
  /** Where the previous conversation left off: the end of its last committed answer. */
  readonly lastTurn: string
}

/**
 * How the retry loop answered a conversation that cannot continue, on that attempt's record.
 * `started`: a new conversation starts from `handoff`; the attempt is not a failure retry and
 * charges no failure bound. `refused`: the handoff is absent or unusable, and the loop stopped
 * `terminal-error`.
 * `repeated`: the conversation started at attempt `since` could not continue either before it
 * served a turn, and the loop stopped `repeated-failure`. Neither stop pauses an opted-in root: a
 * new drive would send the same conversation, or one with nothing to start from.
 */
export type ContextTransitionRecord =
  | {
      readonly outcome: 'started'
      /** 1-based: which transition of this loop this is. */
      readonly transition: number
      readonly overflow: ContextOverflow
      readonly handoff: ContextHandoff
    }
  | {
      readonly outcome: 'refused'
      /** Transitions this loop started before the refusal. */
      readonly transition: number
      readonly overflow: ContextOverflow
      readonly reason: string
    }
  | {
      readonly outcome: 'repeated'
      /** Transitions this loop started, the refused one included. */
      readonly transition: number
      readonly overflow: ContextOverflow
      /** The attempt whose failure started the conversation that then failed too. */
      readonly since: number
    }

/** The drive that was to start the new conversation found its handoff no longer holds. */
export class ContextTransitionRefusedError extends Error {
  readonly overflow: ContextOverflow

  constructor(overflow: ContextOverflow, reason: string) {
    super(`context transition refused: ${reason}`)
    this.name = 'ContextTransitionRefusedError'
    this.overflow = overflow
  }
}

function kindOf(code: string | undefined): 'too-long' | 'not-reopened' | undefined {
  if (code === NOT_REOPENED_CODE) return 'not-reopened'
  return code !== undefined && CONTEXT_OVERFLOW_CODES.has(code) ? 'too-long' : undefined
}

/** Why `error` ends its conversation, read from a producer code first and the harness's line
 *  second. */
export function contextOverflowOf(error: unknown): ContextOverflow | undefined {
  const typed = turnFailureOf(error)
  const typedKind = kindOf(typed?.code)
  if (typed !== undefined && typedKind !== undefined)
    return { kind: typedKind, code: typed.code, source: 'typed' }
  for (const link of causeChain(error)) {
    if (!(link instanceof Error) || link.name !== 'HarnessTurnFailedError') continue
    const code = ownString(link, 'errorCode')
    const status = ownNumber(link, 'statusCode')
    const kind = kindOf(code)
    if (code !== undefined && kind !== undefined)
      return { kind, code, ...(status === undefined ? {} : { status }), source: 'typed' }
    const reported = ownString(link, 'reported') ?? ''
    const [unopened] = PRINTED_NOT_REOPENED.exec(reported) ?? []
    // A failure its producer typed as something else is that, whatever its text quotes.
    if (typed === undefined && unopened !== undefined)
      return {
        kind: 'not-reopened',
        code: NOT_REOPENED_CODE,
        reason: unopened,
        source: 'printed',
      }
    const [, printedStatus, printedCode, reason] = PRINTED_REFUSAL.exec(reported) ?? []
    // Only a 400: the same code beside another status is not a length refusal.
    if (printedStatus === '400' && printedCode && CONTEXT_OVERFLOW_CODES.has(printedCode))
      return {
        kind: 'too-long',
        code: printedCode,
        status: 400,
        ...(reason === undefined ? {} : { reason: reason.trim() }),
        source: 'printed',
      }
  }
  return undefined
}

function ownString(value: object, key: string): string | undefined {
  try {
    const field: unknown = Reflect.get(value, key)
    return typeof field === 'string' ? field : undefined
  } catch {
    return undefined
  }
}

function ownNumber(value: object, key: string): number | undefined {
  try {
    const field: unknown = Reflect.get(value, key)
    return typeof field === 'number' && Number.isInteger(field) ? field : undefined
  } catch {
    return undefined
  }
}
