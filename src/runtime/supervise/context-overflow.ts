/**
 * A harness conversation that grew past its model's context window, and the transition that
 * replaces it with a new conversation in the same environment.
 *
 * elliptic-grh-open-20261126a's root ran 117 executions in one native session of one box for six
 * hours. Its next request was refused as too long (spawn journal row 2261: APIError 400, upstream
 * code 1261, "Prompt 超长"); the retry sent the same session again and was refused the same way
 * (row 2272), which ended the run `repeated-failure`. A conversation refused for its length is
 * refused on every retry, so the retry loop starts a new one instead, from a handoff the run
 * retained and verified, and counts it as a context transition rather than a failed attempt.
 */

import { CONTEXT_OVERFLOW_CODES } from '../../tool-loop-core'
import { causeChain } from './error-message'
import { turnFailureOf } from './executor-outcome'

/** How agent-container's OpenCode adapter prints a refused turn when no code field survives:
 *  `(<name> <status>) (upstream code <code>)[: <provider reason>]` (sdk-provider-opencode,
 *  `nativeTurnFailure`). Row 2261's outcome carried only this line. */
const PRINTED_REFUSAL =
  /\([A-Za-z][A-Za-z0-9_]{0,63} (\d{3})\) \(upstream code ([0-9a-z_]{1,48})\)(?::\s*([^\n]{1,300}))?/u

/** Sandbox's code for a turn that ended because the model provider's safeguards flagged a request
 *  in it and no other model took over. The conversation still holds what was flagged, so a retry
 *  sends it again; a new one starts from the work in the environment, on the same model. */
export const MODEL_REQUEST_FLAGGED = 'model_request_flagged'

/** The typed codes a retry of the same conversation meets again. */
const CONVERSATION_REFUSED_CODES: ReadonlySet<string> = new Set([
  ...CONTEXT_OVERFLOW_CODES,
  MODEL_REQUEST_FLAGGED,
])

/** A confirmed refusal of a conversation that every retry of it would meet again: a request
 *  longer than the model accepts, or one the provider's safeguards flagged. */
export interface ContextOverflow {
  /** The provider's code: `1261`, `context_length_exceeded` or `model_request_flagged`. */
  readonly code: string
  /** The HTTP status the refusal carried, when it carried one. */
  readonly status?: number
  /** The provider's own reason, bounded. */
  readonly reason?: string
  /** `typed`: a code field named it. `printed`: only the harness's failure line did. */
  readonly source: 'typed' | 'printed'
}

/**
 * What a new conversation starts from after its predecessor overflowed. Every part is retained by
 * the run and was verified before the new conversation started: the provider confirmed it still
 * holds the environment, and each ref was read back and matched its content address.
 */
export interface ContextHandoff {
  /** The environment both conversations run in. */
  readonly environmentId: string
  /** The overflowed conversation: its native session, the execution the provider refused, that
   *  refusal's committed result, and the profile digest the turn was admitted under. The new
   *  conversation's own admission names the same profile: the same instructions, tools and seat. */
  readonly from: {
    readonly sessionId: string
    readonly executionId: string
    readonly resultRef: string
    readonly profileDigest?: string
  }
  /** The last turn this node committed, where the new conversation is told it left off. Before
   *  any turn completed, a flagged turn is its own: the work it did stands in the environment. */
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
 * How the retry loop answered a confirmed overflow, on that attempt's record. `started`: a new
 * conversation starts from `handoff`; the attempt is not a failure retry and charges no failure
 * bound. `refused`: the handoff is absent or unusable, and the loop stopped `terminal-error`.
 * `repeated`: the conversation started at attempt `since` was refused for its length before it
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
      /** The attempt whose overflow started the conversation that was refused again. */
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

/** The overflow `error` confirms, read from a producer code first and the harness's line second. */
export function contextOverflowOf(error: unknown): ContextOverflow | undefined {
  const typed = turnFailureOf(error)
  if (typed !== undefined && CONVERSATION_REFUSED_CODES.has(typed.code))
    return { code: typed.code, source: 'typed' }
  for (const link of causeChain(error)) {
    if (!(link instanceof Error) || link.name !== 'HarnessTurnFailedError') continue
    const code = ownString(link, 'errorCode')
    const status = ownNumber(link, 'statusCode')
    if (code !== undefined && CONVERSATION_REFUSED_CODES.has(code))
      return { code, ...(status === undefined ? {} : { status }), source: 'typed' }
    const [, printedStatus, printedCode, reason] =
      PRINTED_REFUSAL.exec(ownString(link, 'reported') ?? '') ?? []
    // Only a 400: the same code beside another status is not a length refusal.
    if (printedStatus === '400' && printedCode && CONTEXT_OVERFLOW_CODES.has(printedCode))
      return {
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
