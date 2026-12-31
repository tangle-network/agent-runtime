import type { AgentTurnFailure } from '@tangle-network/agent-interface/environment-provider'
import { runtimeLimitCount } from '../runtime-limits'
import { causeChain } from './error-message'
import { turnFailureOf, turnFailurePolicy } from './executor-outcome'
/** Shared capacity recognition and pause policy for drivers and retained leaves. */

/** Sandbox: a create its same key gets placed by later. No host has room now, or a parked box's own
 *  host has none to resume it; or the create is paced, its existence probe failed or its box is in
 *  transfer (the SDK re-POSTs this whole family for its 150 s deploy window only); or an earlier
 *  attempt under the key is still reconciling, which Sandbox answers until its reconciler's grace
 *  ends and the SDK never retries. Acquisition and the driver both wait on these under the same
 *  key, within the run's deadline.
 *  Codes and their meaning: agent-container packages/runtime-contracts/src/error-catalog.ts. */
export const PLACEMENT_SIGNALS: ReadonlySet<string> = new Set([
  'capacity_exhausted',
  'host_pressure',
  'placement_warming',
  'provisioning_paused',
  'spare_capacity_unavailable',
  'no_hosts',
  'host_agent_restarting',
  'controller_restarting',
  'internal_create_paced',
  'internal_create_pacing_unavailable',
  'idempotent_create_probe_failed',
  'sandbox_transfer_pending',
  'sandbox_create_reconciling',
  // A parked sandbox's host has no room to start it ("host CPU admits no further box"); the
  // sandbox and its files remain and a wait clears it. An older controller answers it 500, which
  // the SDK reads as non-retryable, so the code decides before the status does.
  'host_slot_unavailable',
])

/** The cause in `error`'s chain whose own code is a placement refusal, if any. */
export const placementRefusal = (error: unknown): object | undefined =>
  causeChain(error).find((cause) =>
    PLACEMENT_SIGNALS.has(String(Reflect.get(cause, 'code')).toLowerCase()),
  )

/** The placement refusals that say only that no machine has room now. The others name a restart, a
 *  paced or paused create, or an attempt still reconciling. */
const ROOM_SIGNALS: ReadonlySet<string> = new Set([
  'capacity_exhausted',
  'host_pressure',
  'host_slot_unavailable',
  'no_hosts',
  'placement_warming',
  'spare_capacity_unavailable',
])

/** Whether `error` is a placement refusal for room and nothing else. */
export const refusedForRoom = (error: unknown): boolean => {
  const refusal = placementRefusal(error)
  return (
    refusal !== undefined && ROOM_SIGNALS.has(String(Reflect.get(refusal, 'code')).toLowerCase())
  )
}

/** Legacy capacity codes for producers without the canonical failure contract. */
export const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'provider_quota_exhausted', // router: the upstream account has no remaining quota (429)
  'provider_quota_exceeded', // router: the earlier spelling, on the 2026-09-20 fleet corpus
  'provider_rate_limit', // router: the upstream is rate limiting this model (429)
  'upstream_unavailable', // router: upstream outage or an unexplained upstream refusal (503)
  // Router: its OWN credential for the provider was refused, answered 503. An operator restores
  // it, and the agent can only wait. The caller's key refused is `invalid_api_key` at 401 and
  // stays terminal. Measured 2026-09-24 from 14:15Z: every flash request ended
  // `No provider served model "deepseek/deepseek-v4.1-flash" (provider_key_invalid)`.
  'provider_key_invalid',
  // Router: every company account for the provider is refused or paused at its spend limit, answered
  // 403. It ended two paid plays in under a minute on 2026-12-24 (disco-agent#1661).
  'provider_disabled',
  'rate_limit_exceeded', // OpenAI-shaped 429
  'rate_limit_error', // Anthropic-shaped 429
  'overloaded_error', // Anthropic-shaped 529
  ...PLACEMENT_SIGNALS,
])

/** Rate limits and overload: a wait clears them, so they never end a run as a repeated failure. */
export const RATE_LIMIT_SIGNALS: ReadonlySet<string> = new Set([
  'provider_rate_limit',
  'rate_limit_exceeded',
  'rate_limit_error',
  'overloaded_error',
  'http-529',
])

/** What a provider answers with HTTP 402 when the payer's balance or budget is too low for the call.
 *  Nothing ran. More money, or another call's hold ending, clears it; the agent cannot. */
const UNAFFORDABLE_CODES: ReadonlySet<string> = new Set([
  'balance_below_useful_answer', // router: what is left would not buy a useful answer
  'key_budget_exhausted',
  'monthly_budget_exhausted', // router: the key's own limit for this month is used up
  'budget_exceeded',
  'shielded_session_cap_exhausted',
  'payment_required',
  'insufficient_balance',
  'insufficient_credits',
])

/** The code that says the payer could not afford a call, anywhere in `error`'s chain: a 402 with a
 *  code above, on the error or as whole code tokens in the text of a harness that kept only text.
 *  A 402 with any other code stays a refused request. */
export function unaffordableSignal(error: unknown): string | undefined {
  for (const link of causeChain(error)) {
    const field = (key: string): unknown => {
      try {
        return Reflect.get(link, key)
      } catch {
        return undefined // A foreign getter carries no code.
      }
    }
    const status = field('status') ?? field('statusCode')
    if (status !== undefined && status !== 402) continue
    const named = [turnFailureOf(link)?.code, ...['errorCode', 'upstreamCode', 'code'].map(field)]
    const text = String(field('message') ?? '')
    const tokens = /\b402\b/u.test(text) ? (text.toLowerCase().match(/[a-z_]+/gu) ?? []) : []
    const code = [...named.map((value) => String(value).toLowerCase()), ...tokens].find((value) =>
      UNAFFORDABLE_CODES.has(value),
    )
    if (code !== undefined) return code
  }
  return undefined
}

/** 429 Too Many Requests, 503 Service Unavailable, and 529, which Anthropic uses for overload. */
export const UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([429, 503, 529])

/** Legacy text fallback reads whole code tokens and explicitly framed HTTP statuses. */
export function unavailableSignalInText(text: string): string | undefined {
  for (const token of text.toLowerCase().matchAll(/[a-z_]+/gu)) {
    if (UNAVAILABLE_CODES.has(token[0])) return token[0]
  }
  // Z.ai's GLM plan states its 429 only as this sentence when opencode drops the code.
  if (text.includes('您的账户已达到速率限制')) return 'provider_rate_limit'
  const status = printedStatus(text)
  return status !== undefined && UNAVAILABLE_STATUSES.has(status) ? `http-${status}` : undefined
}

/** The HTTP status a harness printed in its `status code <n>` framing, if any. */
export const printedStatus = (text: string): number | undefined => {
  const status = text.match(/\bstatus code (\d{3})\b/u)?.[1]
  return status === undefined ? undefined : Number(status)
}

/** Router's `provider_disabled` as a harness prints it: Claude Code keeps the 403 and this sentence, not the code. */
const PROVIDER_DISABLED = /\bTangle-funded \S+ inference is unavailable for "/u

/** Held room for an otherwise placeable shape is temporary capacity; oversized shapes stay refused. */
const HELD_ROOM_REFUSAL = /\bits room is held placeable\b/u

/**
 * The code or status that marks a failed turn outcome as an upstream capacity refusal, or
 * `undefined`. The outcome's own `errorCode` decides first, with Sandbox's held-room text beside its
 * code; other text is read only when no code or numeric status decided, because a harness CLI can
 * report the router's refusal as text.
 */
export function unavailableSignalOfFailure(failure: {
  readonly error: string
  readonly errorCode?: string
  readonly statusCode?: number
  readonly failure?: AgentTurnFailure
}): string | undefined {
  const typed = turnFailureOf(failure)
  if (typed)
    return turnFailurePolicy(typed).classification === 'unavailable' ? typed.code : undefined
  const code = failure.errorCode?.toLowerCase()
  if (code !== undefined && UNAVAILABLE_CODES.has(code)) return code
  if (code === 'no_host_fits_shape' && HELD_ROOM_REFUSAL.test(failure.error))
    return 'host-room-held'
  if (PROVIDER_DISABLED.test(failure.error)) return 'provider_disabled'
  if (failure.statusCode !== undefined) {
    return UNAVAILABLE_STATUSES.has(failure.statusCode) ? `http-${failure.statusCode}` : undefined
  }
  return unavailableSignalInText(failure.error)
}

/** Unchanged no-progress failures that end a node: the run's `same-cause-attempts` (default 3),
 *  except a subscription usage limit, and a rate limit or placement refusal on a run with a
 *  deadline. An authored `driverRetry.maxCauseFailures` replaces it. */
export const sameCauseLimit = (): number => runtimeLimitCount('same-cause-attempts')

/** The first wait before a failed drive, and before a turn refused for money, is sent again. */
export const DEFAULT_INITIAL_BACKOFF_MS = 2_000
/** A wait that hours may pass in: a manager without progress, a worker whose computer sleeps. */
export const LONG_PAUSE_FIRST_MS = 5 * 60_000
export const LONG_PAUSE_MAX_MS = 60 * 60_000
const DEFAULT_UNAVAILABLE_PAUSE_MS = 15_000
const DEFAULT_MAX_UNAVAILABLE_PAUSE_MS = 300_000

/** How long an agent waits after its upstream refused a turn for capacity: the codes and
 *  statuses `upstreamUnavailableSignal` reads. A pause is not a failure: a driver spends neither
 *  `maxAttempts` nor `maxConsecutiveFailures` on it. */
export interface UnavailablePausePolicy {
  /** The first pause, doubling per consecutive refusal. Default 15000ms. */
  readonly unavailablePauseMs?: number
  /** Ceiling on the doubling. Default 300000ms, so a long outage costs at most twelve turns an
   *  hour. */
  readonly maxUnavailablePauseMs?: number
}

/**
 * The pause after the `consecutive`-th refusal in a row (1-based): the first pause, doubled per
 * earlier refusal, up to the ceiling. The one rule for a driver that re-enters and a leaf that
 * continues in its environment, so an outage costs both the same number of turns.
 */
export function unavailablePauseMs(
  consecutive: number,
  policy: UnavailablePausePolicy = {},
): number {
  return cappedDoublingMs(
    consecutive,
    policy.unavailablePauseMs ?? DEFAULT_UNAVAILABLE_PAUSE_MS,
    policy.maxUnavailablePauseMs ?? DEFAULT_MAX_UNAVAILABLE_PAUSE_MS,
  )
}

/** `first` doubled per earlier consecutive wait (`consecutive` is 1-based), up to `ceiling`. */
export function cappedDoublingMs(consecutive: number, first: number, ceiling: number): number {
  const start = Math.max(0, first)
  return Math.min(Math.max(start, ceiling), start * 2 ** Math.max(0, consecutive - 1))
}

/** Read canonical reset/retry-after before legacy structured reset fields; never parse text. A
 *  typed failure that names neither falls through to a legacy field beside it (a Sandbox outcome's
 *  top-level resetAt). A string reset counts only with its zone: an unzoned time is not a deadline. */
export function reportedResetAt(error: unknown, nowMs = Date.now()): number | undefined {
  const typed = turnFailureOf(error)
  if (typed?.resetAt !== undefined) return Date.parse(typed.resetAt)
  if (typed?.retryAfterMs !== undefined) return nowMs + typed.retryAfterMs
  for (const cause of causeChain(error)) {
    let value: unknown
    try {
      value = Reflect.get(cause, 'resetAt')
    } catch {
      continue
    }
    const at =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && ZONED_TIME.test(value)
          ? Date.parse(value)
          : Number.NaN
    if (Number.isFinite(at)) return at
  }
  return undefined
}

/** An ISO time that names its zone. */
const ZONED_TIME = /(?:Z|[+-]\d\d:?\d\d)$/iu

/** A future provider reset governs its next turn. The shared sleep timer handles long waits. */
export function unavailableResumeAt(
  resetAt: number | undefined,
  nowMs: number,
): number | undefined {
  return resetAt !== undefined && Number.isFinite(resetAt) && resetAt > nowMs ? resetAt : undefined
}

/**
 * Spread a wait over `[ms / 2, ms]`. Every driver a Platform restart cut off fails within the same
 * seconds; without jitter their doubling schedules stay aligned and they all re-enter together
 * when the service returns. `random` returns a value in `[0, 1)`; 0 keeps the full wait.
 */
export function jitteredMs(ms: number, random: () => number): number {
  return ms - Math.floor((ms / 2) * Math.min(1, Math.max(0, random())))
}
