/**
 * Re-enter a driver on the same scope, coordination server and live children. The harness owns
 * session/environment reuse; this loop owns retry, continuation, budget and deadline decisions.
 *
 * Runtime refusals and cancellation stay terminal. Canonical producer failures distinguish caller,
 * capacity, infrastructure and work; legacy transport/harness evidence remains a fallback.
 * Capacity pauses do not consume failure allowances. Three unchanged failures without progress
 * settle even an opted-in root; a different cause or progress resets that streak.
 *
 * Only idle infrastructure failures earn an outage window, still bounded by the unchanged cause.
 * Repeated deterministic failures stop sooner; work failures consume the normal attempt bounds.
 * With a declared check, progress means delivery or an improved verdict, not spend alone.
 *
 * A conversation that cannot continue is replaced by a new one in the same environment from a
 * verified handoff: a context transition, which charges no failure bound. One the provider refused
 * as longer than the model accepts is refused on every retry, so it is replaced at once; one its
 * harness could not reopen is retried once first. A handoff that does not verify stops
 * `terminal-error`; a new conversation that cannot continue before it served a turn stops
 * `repeated-failure`. The attempt's `contextTransition` record says which.
 *
 * Completed drives with an unmet contract continue with Runtime's note. Barren continuations
 * wait with increasing backoff; progress resets their streak. A resumed run first receives its
 * open workers, and counts barren drives only after a model event in this process.
 *
 * A refusal for money (HTTP 402) is a wait while the money is only held: by a call of another agent
 * at work, or by an earlier process whose refusal is read back. `readMoney` answers that for the
 * root, for every lead below it and after a reopen; money that is gone is a budget stop.
 *
 * Root stop-pauses wait on recoverable stops; they cannot reset an unchanged failure streak.
 * A spent budget pauses only while a reservation could refund it.
 * Cancellation ends the wait; a steer wakes it but grants no admission.
 */

import { ValidationError } from '../../errors'
import type { ContextHandoffVerdict, ContextOverflow, ContextTransition } from './context-overflow'
import type { ContinuationContext } from './continuation'
import type { DriverAttemptRecord, DriverAttemptStop } from './driver-attempt-evidence'
import type { DriverRetryHistory } from './driver-retry-history'
import { DriverRetryLoop, driverRetryLimits } from './driver-retry-loop'
import type { RetainedExecutionPendingError } from './retained-executor'
import type { RunMoney } from './run-money'
import { RunParkedError } from './run-parking'
import type { ScopeDeadlineExtension } from './scope-capabilities'
import type { Scope } from './types'
import type { UnavailablePausePolicy } from './upstream-unavailable'

/** The scope's live conserved-pool readout — the retry's real bound. */
export type DriverBudgetReadout = Scope<unknown>['budget']

/** Whether the declared completion check has passed; `'none'` means the caller declared no check. */
export type DriverContractState = 'met' | 'unmet' | 'none'

/** How hard the root driver is retried after a transient failure; `enabled: false` restores pre-#741 behavior. */
export interface DriverRetryPolicy extends UnavailablePausePolicy {
  /** `false` restores the historical behavior: the first driver failure ends the run. */
  readonly enabled?: boolean
  /** Consecutive failures that changed NOTHING before the run gives up. Default 3; progress resets
   *  it; not enforced on a transient streak younger than `transientOutageMs`. */
  readonly maxConsecutiveFailures?: number
  /** Ceiling on failed invocations across this driver run, regardless of progress (default none,
   *  minimum 1). Successful continuations and transient failures inside the outage window neither
   *  consume nor reset it. */
  readonly maxAttempts?: number
  /** Failed attempts one cause may spend in a node's allowance (default off, minimum 1),
   *  counting earlier processes. An operator reopen after that cause stops grants it a new allowance.
   * Other causes keep their counts. The attempt that reaches the limit stops
   *  `repeated-failure`; progress, completions, rate-limit and placement waits and seat-switch holds
   *  erase none of the count, and every attempt keeps its record, with the `cause` it counted under.
   *  A cause is the refusal's signal for a capacity refusal (every rate limit is one cause), else
   *  the producer's code, else the message with ids and times blanked. Within a deadline,
   *  re-reading a live root execution after its transport dropped stays outside it, so admitted
   *  work is still reconciled. When set, it replaces the default stop on a third unchanged
   *  failure in a row without progress, so a higher value is not cut short at three; when omitted,
   *  that default stays, and rate limits and placement refusals wait within a deadline. A context
   *  overflow counts under its cause like any failure, a transition's included, and the one that
   *  reaches the bound starts no new conversation. */
  readonly maxCauseFailures?: number
  /** Backoff before the first retry, doubling per consecutive failure. Default 2000ms. */
  readonly initialBackoffMs?: number
  /** Ceiling on the doubling. Default 30000ms. */
  readonly maxBackoffMs?: number
  /** How long a streak of transient failures that spent, settled and progressed nothing is retried
   *  as an infrastructure outage before `maxAttempts` and `maxConsecutiveFailures` apply. Default
   *  900000ms (15 minutes), longer than a routine Platform restart. */
  readonly transientOutageMs?: number
  /** `true` pauses recoverable ROOT stops; terminal errors always end it (STOP-PAUSE in the
   *  header). The policy reaches every manager in the tree, but only the root pauses its
   *  stops, so a nested manager settles `down` for its parent. A nested manager the provider
   *  refuses for money waits as its root does, within its deadline. Refused with
   *  `enabled: false`. Default off: leave it off when the run must return on its own. */
  readonly pauseRootStops?: boolean
}

/** The mark compared to decide whether an attempt moved the run TOWARD ITS DELIVERABLE (see the header). */
export interface DriverProgressMark {
  /** Monotone POOL spend in tokens: the driver's turns AND child settlements (deliberately not
   *  driver-only; the coarser signal can only bias toward rescuing a run). */
  readonly poolTokensSpent: number
  /** Monotone count of settled children. */
  readonly settledCount: number
  /** Whether an accepted deliverable exists — a submission that PASSED the completion check. */
  readonly submitted: boolean
  /** The completion check's verdict now; omit (or `'none'`) when the caller declares no check. */
  readonly contract?: DriverContractState
  /** Monotone count of settled children that PASSED the completion check. */
  readonly deliveredCount?: number
  /** The best composite any check read has scored; a rise is progress even if the check has not passed. */
  readonly composite?: number
}

/** Why the loop is entering the driver again (absent on the first attempt only). An `unmet-contract`
 *  re-entry carries Runtime's continuation note; a `driver-failure` re-entry carries none, since
 *  the failed drive may never have read the last one: re-enter with the ORIGINAL task and run state. */
export type DriverReentry =
  | {
      readonly reason: 'unmet-contract'
      /** The continuation note; the whole turn only on a backend that proves the same harness session. */
      readonly steer: string
      /** 1-based: which continuation this is. */
      readonly continuation: number
      /** Present when the barren streak had reached `maxBarren` and the loop paused before this
       *  re-entry: the re-entered drives in a row that delivered nothing, and the pause. */
      readonly barren?: { readonly streak: number; readonly pausedMs: number }
    }
  | {
      readonly reason: 'driver-failure'
      /** The failure that ended the previous drive, as recorded. */
      readonly failure: string
      /** 1-based: which failure retry this is. With `contextTransition`, the failure retries
       *  before it, 0 when none: a transition is not one. */
      readonly retry: number
      /** Present when the failure would have stopped the run and the root paused instead. */
      readonly pausedMs?: number
      /** Present when the previous drive's conversation cannot continue, being longer than the
       *  model accepts or not reopened by its harness: this drive starts a new conversation in the
       *  same environment, on the same seat and under the same budget, from the verified handoff. */
      readonly contextTransition?: ContextTransition
    }
  | {
      /** The previous turn ended with work open and Runtime woke the manager; `input` is what it waited for. */
      readonly reason: 'wake'
      /** The wake input: every event since the last turn, or the heartbeat or deadline notice. */
      readonly input: string
      /** 1-based: which wake this is. */
      readonly wake: number
    }
  | {
      /** The upstream refused the previous drive for capacity (or the check could not run); re-entered like a failure. */
      readonly reason: 'upstream-unavailable'
      /** The code or status that classified the refusal, such as `provider_quota_exhausted`. */
      readonly signal: string
      /** 1-based: which pause this is. */
      readonly pause: number
    }
  | {
      /** An earlier process drove this run and stopped without settling it; the first drive of the resuming process. */
      readonly reason: 'run-reentered'
      /** This manager's workers that were open when the previous process stopped. */
      readonly live: ReadonlyArray<string>
      /** Of `live`, the workers this process re-placed; the others are gone and their work is lost. */
      readonly replaced: ReadonlyArray<string>
    }

/** One pause before a continuation, taken because the barren streak reached `maxBarren`. */
export interface DriverBarrenPause {
  /** The completed attempt the pause follows, 1-based. */
  readonly attempt: number
  /** Re-entered drives in a row, that attempt included, that completed without progress. */
  readonly streak: number
  readonly pauseMs: number
  /** ISO 8601: when the next drive may start. */
  readonly resumeAt: string
  /** ISO 8601: when the last attempt that made progress ended, or when this loop began if none
   *  has. */
  readonly lastProgressAt: string
}

/** How a completed drive with its check unmet is re-entered; built from the manager's
 *  `ContinuationPolicy`, so no caller can veto a continuation or replace Runtime's note. */
export interface DriverContinuationPolicy {
  /** Re-entered drives in a row that may complete without progress before each further
   *  continuation waits {@link barrenPauseMs}. Minimum 1. */
  readonly maxBarren: number
  /** Epoch ms at or after which no continuation starts. Absent: no clock bounds the
   *  continuations; the check, cancellation and the budget do. */
  readonly deadlineMs?: number
  /** Write the continuation note for this re-entry. */
  readonly compose: (context: ContinuationContext) => Promise<string>
  /** True when the run is already closed (the manager's `stop`, a progress stop rule). */
  readonly closed: () => boolean
}

/** A turn that ends with work open is a wait: Runtime blocks with no model turn, then re-enters with what happened. */
interface DriverWaitPolicy {
  /** True while the manager has work it must hear back about. */
  readonly open: () => boolean
  /** Wait for the next wake of `attempt`; the wake input, or undefined when nothing is open. */
  readonly wake: (
    attempt: number,
  ) => Promise<{ readonly input: string; readonly idleMs: number } | undefined>
}

/** How an opted-in root waits where it would stop (`driverRetry.pauseRootStops`). */
export interface DriverStopPause {
  /** Resolves when a root steer is waiting, or once `signal` aborts. */
  readonly steered: (signal: AbortSignal) => Promise<void>
}

export interface DriverRetryRun {
  /** Run one attempt; rejects as the un-retried driver would. `reentry` is present on every attempt
   *  after the first and on the first of a re-entered run. */
  readonly drive: (attempt: number, reentry?: DriverReentry) => Promise<void>
  /**
   * Present for a resume: the first drive is entered with `first`. An attempt that begins while
   * `modelEvents()` is zero does not count toward `continuation.maxBarren` (it measures the
   * restart, not the root); failure bounds, deadline and budget still apply.
   */
  readonly reentered?: {
    readonly first: Extract<DriverReentry, { reason: 'run-reentered' }>
  }
  /** Model events the driver's harness streamed in this process. */
  readonly modelEvents?: () => number
  /** This node's journaled allowances and provider hold, reconstructed before dispatch. */
  readonly retryHistory?: DriverRetryHistory
  /** Read the current progress mark. Called before and after every attempt. */
  readonly progress: () => DriverProgressMark
  /** Read the live budget — the retry's real bound. */
  readonly budget: () => DriverBudgetReadout
  /** The scope's cancellation signal. An aborted scope is terminal, never retried. */
  readonly signal: AbortSignal
  /** The manager's own stop (an accepted result, `stop`, a stop rule). An `AbortError` is the run's
   *  own only when this or `signal` fired; any other is a lost stream and is retried. Once it fires,
   *  a stop stays a stop under `stopPause`. */
  readonly stopSignal?: AbortSignal
  /** Present for an opted-in root: the stops named in the header pause instead of ending the loop. */
  readonly stopPause?: DriverStopPause
  /** Tells a call refused because another agent's call holds the money from money that is gone. */
  readonly money?: RunMoney | undefined
  /** A nested manager: a same-failure streak ends it inside the outage window too. */
  readonly nested?: boolean
  /** A nested manager's deadline, which its provider pauses move later. */
  readonly deadlineExtension?: ScopeDeadlineExtension | undefined
  /** The drive's existing seat chain owns rotation and its exhausted-chain wait. */
  readonly seatChain?: boolean
  readonly policy?: DriverRetryPolicy
  /** How a COMPLETED drive with its check unmet is re-entered. Omit = never, which is correct
   *  only for a manager with no check. */
  readonly continuation?: DriverContinuationPolicy
  /** How a completed drive that left work open waits. Omit = a completed drive is the end. */
  readonly wait?: DriverWaitPolicy
  readonly onAttempt?: (record: DriverAttemptRecord) => void | Promise<void>
  /** Called as the loop waits on a provider that refused this node a machine. */
  readonly onPlacementWait?: (refusal: object, nextAttemptAt: number) => void
  /** Called as a barren pause begins, before the loop sleeps through it. */
  readonly onBarrenPause?: (pause: DriverBarrenPause) => void | Promise<void>
  /**
   * Abandon the unfinished retained invocation a failed drive left pending; answers whether it was.
   * Asked when it failed reconciliation with the same cause twice in a row or would otherwise end
   * the run (terraform-dc-tokens-20261006d repeated one on 20 drives over 16 minutes), or at once
   * when the provider refused its create key as spent. Only an `unobservable` or
   * `nested-recovery` pending, or a spent create key, is offered. Omit = never. `finalStop` is
   * given when the loop ends here whatever the answer: a confirmed retirement is then recorded with
   * that stop before the loop throws, so a process that takes over does not create again. A node that
   * stays open for other work in doubt records the retirement without it.
   */
  readonly resolvePending?: (
    failure: RetainedExecutionPendingError,
    failures: number,
    finalStop?: DriverAttemptStop,
  ) => Promise<boolean>
  /**
   * Verify the retained handoff a new conversation would start from when the drive's conversation
   * cannot continue, in the same environment and on the same seat. Answers the handoff, or why
   * there is none, which stops the loop `terminal-error`. Asked once per conversation to replace,
   * and only after the one started by the previous transition served a turn. Omit = a conversation
   * that cannot continue is an ordinary failure.
   */
  readonly contextTransition?: (overflow: ContextOverflow) => Promise<ContextHandoffVerdict>
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** The jitter source, in `[0, 1)`. Default `Math.random`. */
  readonly random?: () => number
}

function assertContinuationPolicy(continuation: DriverContinuationPolicy | undefined): void {
  if (continuation === undefined) return
  const { deadlineMs } = continuation
  if (deadlineMs !== undefined && (!Number.isFinite(deadlineMs) || deadlineMs <= 0)) {
    throw new ValidationError(
      'runDriverWithRetry: continuation.deadlineMs, when set, must be a finite positive deadline',
    )
  }
  if (!Number.isInteger(continuation.maxBarren) || continuation.maxBarren < 1) {
    throw new ValidationError('runDriverWithRetry: continuation.maxBarren must be an integer >= 1')
  }
}

/**
 * Run the driver until it completes WITH ITS CONTRACT MET, or until the budget, the deadline, an
 * abort, a terminal error, or a ceiling stops it. Transient failures are retried. A drive that
 * returns with its completion check unmet is re-entered with Runtime's continuation note until a
 * bound ends it (cancellation, the budget, or a deadline when one is set), pausing first once
 * `maxBarren` turns in a row made no progress. A failure after the run was aborted ends the loop
 * `deadline` when a deadline cut it and `aborted` otherwise, never `terminal-error`. Throws
 * `DriverAttemptsExhaustedError` (cause = the last real failure) when a FAILURE ends the loop; a
 * completed drive returns, met contract or not, because deciding what an undelivered run is worth
 * belongs to the finalizer. Root stop-pauses never override the unchanged-failure ceiling.
 */
export async function runDriverWithRetry(run: DriverRetryRun): Promise<void> {
  const limits = driverRetryLimits(run)
  assertContinuationPolicy(run.continuation)
  const loop = new DriverRetryLoop(run, limits)
  if (run.retryHistory !== undefined) await loop.restoreAdmission()
  for (let attempt = 1; ; attempt += 1) {
    const before = run.progress()
    const startedAt = limits.now()
    loop.beforeModelEvent = run.reentered !== undefined && run.modelEvents?.() === 0
    // The completed-drive arm lives OUTSIDE this try: a configuration fault deciding the re-prompt
    // is the caller's and must not be classified as a driver failure. Nothing async separates this
    // check from dispatch; it covers re-entry after onAttempt, whose observer may exhaust resources.
    const admission = loop.admission()
    if (admission === 'refused') return
    if (admission !== undefined) {
      // An opted-in root pauses where admission would stop it, then asks again for this attempt.
      await loop.pauseAdmission(admission, attempt)
      attempt -= 1
      continue
    }
    try {
      await loop.drive(attempt)
    } catch (error) {
      if (error instanceof RunParkedError) throw error
      if (await loop.afterContextOverflow(error, attempt, before, startedAt)) continue
      await loop.afterFailure(error, attempt, before, startedAt)
      continue
    }
    loop.servedTurn()
    if (!(await loop.afterCompletion(attempt, before, startedAt))) return
  }
}
