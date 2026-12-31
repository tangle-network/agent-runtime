import { harnessTypeSchema } from '@tangle-network/agent-interface'
import { ValidationError } from '../../errors'
import { RetainedIntentConflictError } from '../retained-run-intent'
import { runtimeLimitCount } from '../runtime-limits'
import { sleep } from '../util'
import {
  type ContextHandoffVerdict,
  type ContextTransitionRecord,
  ContextTransitionRefusedError,
  contextOverflowOf,
} from './context-overflow'
import { isDeadlineAbortReason } from './deadline'
import {
  abandonablePending,
  classifyDriverFailure,
  type DriverAttemptRecord,
  type DriverAttemptStop,
  DriverAttemptsExhaustedError,
  type DriverRepromptRefusal,
  HarnessTurnFailedError,
  isRecordedFailure,
  moneyRefusal,
  spentCreateKey,
  transientFailureKind,
  undispatchedCredentialExit,
  upstreamUnavailableSignal,
} from './driver-attempt-evidence'
import { budgetAdmissionStop as budgetStop, unspentTokens } from './driver-budget-guards'
import type {
  DriverBarrenPause,
  DriverBudgetReadout,
  DriverContinuationPolicy,
  DriverContractState,
  DriverProgressMark,
  DriverReentry,
  DriverRetryPolicy,
  DriverRetryRun,
  DriverStopPause,
} from './driver-retry'
import {
  type BoundaryAttempt,
  causeChain,
  errMessage,
  errorStack,
  providerTraceId,
} from './error-message'

import { turnFailureOf } from './executor-outcome'
import { RetainedExecutionPendingError, recordedSpentKeyFailure } from './retained-executor'
import { isSeatSwitchRefusal } from './seat-chain'
import {
  cappedDoublingMs,
  jitteredMs,
  PLACEMENT_SIGNALS,
  placementRefusal,
  RATE_LIMIT_SIGNALS,
  reportedResetAt,
  sameCauseLimit,
  unavailablePauseMs,
  unavailableResumeAt,
} from './upstream-unavailable'

/** The create attempts a materialization failure carries (`attempts` on the timeout error, or
 *  `createAttempts` on a refusal that ended the creates). */
function createAttemptsOf(links: readonly object[]): readonly BoundaryAttempt[] | undefined {
  for (const link of links) {
    try {
      const named: unknown =
        link instanceof Error && link.name === 'RetainedMaterializationTimeoutError'
          ? Reflect.get(link, 'attempts')
          : Reflect.get(link, 'createAttempts')
      if (Array.isArray(named) && named.length > 0) return named as BoundaryAttempt[]
    } catch {
      // An accessor that throws carries no attempts.
    }
  }
  return undefined
}

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3
const DEFAULT_MAX_ATTEMPTS = Number.POSITIVE_INFINITY
const DEFAULT_INITIAL_BACKOFF_MS = 2_000
const DEFAULT_MAX_BACKOFF_MS = 30_000
const DEFAULT_TRANSIENT_OUTAGE_MS = 900_000
const BARREN_PAUSE_FIRST_MS = 5 * 60_000
const BARREN_PAUSE_MAX_MS = 60 * 60_000

/** The recoverable stops an opted-in root pauses on (`DriverRetryRun.stopPause`). Terminal errors,
 *  completion, cancellation and a declared deadline end the run; `supervise()` refuses `driverRetry.pauseRootStops` beside `retry-disabled`. */
const PAUSED_STOPS: ReadonlySet<DriverAttemptStop> = new Set<DriverAttemptStop>([
  'no-progress',
  'max-attempts',
  'budget-exhausted',
])

/** The pause before a continuation after `streak` barren re-entries: 5 minutes at `maxBarren`,
 *  doubling per further one, 60 at most. Unjittered: one root's streak, not a shared outage. */
function barrenPauseMs(streak: number, maxBarren: number): number {
  return cappedDoublingMs(streak - maxBarren + 1, BARREN_PAUSE_FIRST_MS, BARREN_PAUSE_MAX_MS)
}

/** `deadline` when a deadline cut the run, else `aborted`. Read before classification, which calls
 *  every failure after an abort terminal: 61 of 62 `terminal-error` runs were a cut deadline. */
function abortStop(signal: AbortSignal): 'deadline' | 'aborted' {
  return isDeadlineAbortReason(signal.reason) ? 'deadline' : 'aborted'
}

/** Whether the run or its manager was stopped. A call, because the compiler would carry the
 *  answer of a direct read over an await. */
function wasStopped({
  signal,
  stopSignal,
}: Pick<DriverRetryRun, 'signal' | 'stopSignal'>): boolean {
  return signal.aborted || stopSignal?.aborted === true
}

/** A reservation can return at most its face value. When even a full refund
 *  leaves no room, waiting for settlement cannot buy another drive. */
function budgetCannotRefill(budget: DriverBudgetReadout): boolean {
  if (budget.usdStop !== undefined) return true
  if (budget.tokensCapped !== false && unspentTokens(budget) <= 0) return true
  const resources = Object.values(budget.resources ?? {})
  return resources.some((r) => !r.known || r.remaining + r.reserved <= 0)
}

/** The cause an admission or continuation refusal carries: it has no failure of its own. */
function admissionError(stop: DriverAttemptStop, budget?: DriverBudgetReadout): ValidationError {
  const limit = stop === 'budget-exhausted' ? budget?.usdStop : undefined
  return new ValidationError(`driver admission: ${stop}${limit === undefined ? '' : ` (${limit})`}`)
}

function contractOf(mark: DriverProgressMark): DriverContractState {
  return mark.contract ?? 'none'
}

/** Did this attempt move the run toward its DELIVERABLE? A delivery always counts; spend and
 *  settlements count only while no declared check is outstanding. */
function madeProgress(before: DriverProgressMark, after: DriverProgressMark): boolean {
  if (after.submitted && !before.submitted) return true
  if ((after.deliveredCount ?? 0) > (before.deliveredCount ?? 0)) return true
  if (after.composite !== undefined && after.composite > (before.composite ?? -Infinity))
    return true
  if (contractOf(before) !== 'met' && contractOf(after) === 'met') return true
  if (contractOf(after) === 'unmet') return false
  return after.poolTokensSpent > before.poolTokensSpent || after.settledCount > before.settledCount
}

async function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return
  await sleep(ms, signal, false)
}

/** The retry policy with every default applied. */
export interface DriverRetryLimits {
  readonly now: () => number
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  readonly random: () => number
  readonly policy: DriverRetryPolicy
  readonly retryEnabled: boolean
  readonly maxConsecutive: number
  readonly maxAttempts: number
  readonly maxCauseFailures: number | undefined
  readonly initialBackoff: number
  readonly maxBackoff: number
  readonly transientOutage: number
}

export function driverRetryLimits(run: DriverRetryRun): DriverRetryLimits {
  const policy = run.policy ?? {}
  const initialBackoff = Math.max(0, policy.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS)
  return {
    now: run.now ?? Date.now,
    sleep: run.sleep ?? defaultSleep,
    random: run.random ?? Math.random,
    policy,
    retryEnabled: policy.enabled !== false,
    maxConsecutive: Math.max(0, policy.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES),
    maxAttempts: Math.max(1, policy.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
    maxCauseFailures:
      policy.maxCauseFailures === undefined ? undefined : Math.max(1, policy.maxCauseFailures),
    initialBackoff,
    maxBackoff: Math.max(initialBackoff, policy.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS),
    transientOutage: Math.max(0, policy.transientOutageMs ?? DEFAULT_TRANSIENT_OUTAGE_MS),
  }
}

/** A failure's cause: text with ids and times blanked, and the code when one carried it. */
type FailureCause = { error: string; code?: string | undefined }

/** A run of alike failures. */
type Streak = FailureCause & { count: number }

/** Compare the underlying cause, excluding changing observation/reconciliation wrappers. */
function extend(streak: Streak | undefined, { error: text, code }: FailureCause): Streak {
  if (streak?.error !== text || (streak.code ?? code) !== (code ?? streak.code))
    return { error: text, code, count: 1 }
  return { ...streak, code: code ?? streak.code, count: streak.count + 1 }
}

/** The underlying cause of `error`, excluding changing observation/reconciliation wrappers. */
function causeOf(error: unknown): FailureCause {
  const chain = causeChain(error)
  const root =
    chain
      .filter(
        (cause) => cause instanceof Error && !(cause instanceof RetainedExecutionPendingError),
      )
      .at(-1) ?? error
  let code =
    turnFailureOf(error)?.code ??
    chain.find((cause) => cause instanceof HarnessTurnFailedError)?.errorCode
  if (code === undefined) {
    try {
      const value: unknown = Reflect.get(root as object, 'code')
      if (typeof value === 'string') code = value
    } catch {
      /* A foreign getter cannot prevent failure settlement. */
    }
  }
  const text = (code ? errMessage(root).replace(` (${code})`, '') : errMessage(root))
    // One failure reaches here with and without `<harness> execution failed:`, attempt by attempt.
    .replace(
      /^(\S+ harness turn ended with a failed outcome: )(\S+) execution failed: /u,
      (framed, start, name) => (harnessTypeSchema.safeParse(name).success ? start : framed),
    )
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/gu, '<time>')
    .replace(/\b(?=[\da-f-]*\d)[\da-f]{8,}(?:-[\da-f]{4,})*\b/giu, '<id>')
    .replace(/\d{6,}/gu, '<n>')
  return { error: text, code }
}

/** The cause `maxCauseFailures` counts: a capacity refusal's signal, every rate limit as one,
 *  else the producer's code, else the text with ids and times blanked. */
function runCauseOf(
  classification: ReturnType<typeof classifyDriverFailure>,
  refusal: string,
  cause: FailureCause,
): string {
  if (classification === 'unavailable' && refusal !== '')
    return RATE_LIMIT_SIGNALS.has(refusal) ? 'rate-limit' : refusal
  return cause.code ?? cause.error
}

/** The provider's permission to retry, as recorded when this node last waited. */
function journaledProviderReset(record: DriverAttemptRecord | undefined): number | undefined {
  if (!record?.resumeAt || record.retryInMs === undefined) return undefined
  const wakeAt = Date.parse(record.resumeAt)
  if (record.seatSwitch === 'refused') return wakeAt
  if (record.classification !== 'unavailable') return undefined
  if (record.failure?.resetAt !== undefined) return Date.parse(record.failure.resetAt)
  if (record.failure?.retryAfterMs !== undefined) {
    // Older journals sometimes scheduled an hourly probe. Recover the original relative hold.
    return wakeAt - record.retryInMs + record.failure.retryAfterMs
  }
  // A legacy provider reset also produced a wake time. Budget and credential backoffs have one
  // of their own, and do not establish a provider reset.
  return record.replacesStop === undefined && record.exitCode === undefined ? wakeAt : undefined
}

/** The wait for a declared reset: until it, never past a set deadline, and at least one second. */
function declaredResetWaitMs(resetAt: number, deadlineMs: number, now: number): number {
  return Math.max(1_000, Math.min(resetAt, deadlineMs > 0 ? deadlineMs : resetAt) - now)
}

/** One failed drive, as the loop read it the moment it failed. */
interface DriverFailure {
  readonly error: unknown
  readonly attempt: number
  readonly startedAt: number
  readonly durationMs: number
  readonly classification: ReturnType<typeof classifyDriverFailure>
  readonly before: DriverProgressMark
  readonly after: DriverProgressMark
  readonly progressed: boolean
  readonly pending: ReturnType<typeof abandonablePending>
  /** The cause `maxCauseFailures` counts this failure under, when that bound is set. */
  readonly cause?: string
}

/** The retry loop's streaks and counters, and the decision each drive's outcome makes with them. */
export class DriverRetryLoop {
  readonly attempts: DriverAttemptRecord[] = []
  private consecutiveBarren = 0
  // Re-entered drives, in a row, that completed without a delivery. Reset by any progress, on a
  // failed drive as well as a completed one; never by a completion alone.
  private barrenReentries = 0
  private failures = 0
  // Failures charged against `maxAttempts`: every failure except a transient one inside an outage.
  private chargedFailures = 0
  // When the current streak of transient failures in which nothing ran began. Cleared by any
  // attempt that did work, failed or completed.
  private outageSince: number | undefined
  // Consecutive `unavailable` attempts, for the pause doubling only. Any other outcome, or an
  // unavailable attempt that still made progress, resets it: the upstream served in between.
  private consecutivePauses = 0
  // Refusals in a row because the payer could not afford the call, and those of them that came while
  // no other agent of the run was at work.
  private moneyRefusals = 0
  private emptyRefusals = 0
  // Reads of the current pending invocation; reset when it is abandoned.
  private pendingTries = 0
  // Unchanged failures without progress, across capacity waits and recoverable root stops.
  private sameIdle: Streak | undefined
  // Failures per cause in the current authored allowance, restored from the journal. The streak
  // above never bound two alternating causes (elliptic-grh-open-20261126a's root alternated a 429
  // and a 501 for attempts 1-26 with no progress, spawn journal rows 130-300).
  private readonly runCauseFailures: Map<string, number>
  // The declared reset of the usage limit the previous attempt asked the seat chain to rotate off.
  private rotatedFrom: number | undefined
  private abandonments = 0
  // Stop-pauses in a row since the last attempt that made progress, for the stop-pause ladder.
  private stopPauses = 0
  // Every pause this loop took, for the re-entry it names.
  private pauses = 0
  private continuations = 0
  private wakes = 0
  reentry: DriverReentry | undefined
  /** Whether the current attempt began before the re-entered root's first model event. */
  beforeModelEvent = false
  // When the last attempt that made progress ended, for the barren-pause record.
  private lastProgressAt: number

  constructor(
    private readonly run: DriverRetryRun,
    private readonly limits: DriverRetryLimits,
  ) {
    this.reentry = run.reentered?.first
    this.lastProgressAt = limits.now()
    this.runCauseFailures = new Map(run.retryHistory?.counts)
  }

  /** Drive once. The drive can hold the run's money. One that follows a refusal for money holds none
   *  until its model answers. */
  async drive(attempt: number): Promise<void> {
    const { run } = this
    const before = run.modelEvents?.() ?? 0
    const leave = run.money?.join(
      () => this.moneyRefusals === 0 || (run.modelEvents?.() ?? 0) > before,
    )
    try {
      await run.drive(attempt, this.reentry)
      this.moneyRefusals = this.emptyRefusals = 0
    } finally {
      leave?.(this.moneyRefusals === 0)
    }
  }

  /** A process restart carries the authored stop and any provider hold into its first admission. */
  async restoreAdmission(): Promise<void> {
    const { run, limits } = this
    if (run.signal.aborted) return
    const stopped = run.retryHistory?.stopped
    // A process bound applies only while it is authored; a confirmed spent key stays spent.
    if (stopped?.refusal !== undefined) {
      const failure = recordedSpentKeyFailure(stopped.refusal)
      throw new DriverAttemptsExhaustedError(failure, this.attempts, stopped.stop)
    }
    if (limits.maxCauseFailures !== undefined && stopped !== undefined) {
      throw new DriverAttemptsExhaustedError(new Error(stopped.error), this.attempts, stopped.stop)
    }
    const prior = run.retryHistory?.lastAttempt
    const now = limits.now()
    const reset = unavailableResumeAt(journaledProviderReset(prior), now)
    if (reset === undefined) return
    const stop = budgetStop(run.budget(), now)
    if (stop !== undefined && !this.pausesStop(stop)) return
    if (reset >= this.deadlineAt()) {
      throw new DriverAttemptsExhaustedError(admissionError('deadline'), this.attempts, 'deadline')
    }
    await limits.sleep(reset - now, run.signal)
  }

  private async emit(record: DriverAttemptRecord): Promise<void> {
    const entered = this.reentry === undefined ? {} : { reentry: this.reentry.reason }
    const limit = record.stop === undefined ? undefined : this.run.budget().usdStop
    const stamped = {
      ...record,
      ...entered,
      ...(this.beforeModelEvent ? { beforeModelEvent: true as const } : {}),
      ...(limit === undefined ? {} : { dollarLimit: limit }),
    }
    this.attempts.push(stamped)
    await this.run.onAttempt?.(stamped)
  }

  /**
   * Whether the next attempt may run: `undefined` admits it, `'refused'` returns before it, and a
   * stop is one an opted-in root pauses on before asking again. Throws when no attempt ever
   * completed. Synchronous, so nothing separates an admitted attempt from its dispatch.
   */
  admission(): 'refused' | DriverAttemptStop | undefined {
    const { run } = this
    const admissionStop = run.signal.aborted
      ? abortStop(run.signal)
      : budgetStop(run.budget(), this.limits.now())
    if (admissionStop === undefined) return undefined
    if (this.pausesStop(admissionStop)) return admissionStop
    // A completed-but-unmet invocation remains completed; its finalizer owns acceptance.
    if (this.attempts.length > 0) return 'refused'
    throw new DriverAttemptsExhaustedError(
      run.signal.aborted ? run.signal.reason : admissionError(admissionStop, run.budget()),
      this.attempts,
      admissionStop,
    )
  }

  /** Pause an opted-in root where admission would have stopped it; the re-entry is kept. */
  async pauseAdmission(stop: DriverAttemptStop, attempt: number): Promise<void> {
    await this.stopPause(admissionError(stop), stop, {
      attempt,
      durationMs: 0,
      madeProgress: false,
    })
  }

  /** True when `stop` becomes a pause: the caller opted in, the stop is one the header names, a
   *  spent budget could still be refunded, and neither the run nor the manager's own stop has fired. */
  private pausesStop(stop: DriverAttemptStop): boolean {
    const { run } = this
    return (
      run.stopPause !== undefined &&
      PAUSED_STOPS.has(stop) &&
      !(stop === 'budget-exhausted' && budgetCannotRefill(run.budget())) &&
      !wasStopped(run)
    )
  }

  /** End the loop on `stop` with `record` (when the stop has one), or pause an opted-in root. */
  private async stopOrPause(
    error: unknown,
    stop: DriverAttemptStop,
    record: DriverAttemptRecord,
    providerResetAt?: number,
    firstPauseMs?: number,
  ): Promise<void> {
    if (!this.pausesStop(stop)) {
      await this.emit({ ...record, stop })
      throw new DriverAttemptsExhaustedError(error, this.attempts, stop)
    }
    await this.stopPause(error, stop, record, providerResetAt, firstPauseMs)
  }

  /** The earlier of the continuation deadline and the budget's deadline; infinite when neither is set. */
  private deadlineAt(): number {
    const budgetDeadline = this.run.budget().deadlineMs
    return Math.min(
      this.run.continuation?.deadlineMs ?? Number.POSITIVE_INFINITY,
      budgetDeadline > 0 ? budgetDeadline : Number.POSITIVE_INFINITY,
    )
  }

  /**
   * The wait an opted-in root takes where it would stop (STOP-PAUSE in `./driver-retry.ts`). Emits
   * one record carrying `replacesStop`, honors a declared provider reset, then accepts a steer or
   * waits for the remaining budget pause. A completed wait resets the per-window counters.
   * Cancellation and the run deadline still end the wait. A failure re-enters as `driver-failure`.
   */
  private async stopPause(
    error: unknown,
    stop: DriverAttemptStop,
    record: DriverAttemptRecord,
    providerResetAt?: number,
    firstPauseMs = BARREN_PAUSE_FIRST_MS,
  ): Promise<void> {
    const { run, limits } = this
    const steering = run.stopPause
    if (steering === undefined) throw new DriverAttemptsExhaustedError(error, this.attempts, stop)
    this.stopPauses += 1
    const pausedAt = limits.now()
    const deadlineAt = this.deadlineAt()
    const resetAt =
      providerResetAt !== undefined &&
      Number.isFinite(providerResetAt) &&
      providerResetAt > pausedAt
        ? Math.min(providerResetAt, deadlineAt)
        : pausedAt
    const budgetWakeAt =
      pausedAt + cappedDoublingMs(this.stopPauses, firstPauseMs, BARREN_PAUSE_MAX_MS)
    const resumeAt = Math.max(pausedAt, Math.min(deadlineAt, Math.max(budgetWakeAt, resetAt)))
    const pauseMs = resumeAt - pausedAt
    // Money another agent's call held can come back before the pause ends.
    const money = this.moneyRefusals > 0 ? run.money : undefined
    const ends = money?.ends ?? 0
    await this.emit({
      ...record,
      replacesStop: stop,
      stopPauseStreak: this.stopPauses,
      retryInMs: pauseMs,
      resumeAt: new Date(resumeAt).toISOString(),
    })
    // A refund or a steer can wake the budget wait. The provider still owns its reset.
    if (resetAt > pausedAt) {
      await limits.sleep(Math.max(0, resetAt - limits.now()), run.signal)
    }
    const remaining = resumeAt - limits.now()
    const woken = {
      steered: (signal: AbortSignal) =>
        money === undefined
          ? steering.steered(signal)
          : Promise.race([steering.steered(signal), money.returned(signal, ends)]),
    }
    if (!run.signal.aborted && remaining > 0) await this.sleepUntilSteered(woken, remaining)
    const ended = run.signal.aborted
      ? abortStop(run.signal)
      : limits.now() >= this.deadlineAt()
        ? 'deadline'
        : undefined
    if (ended !== undefined) {
      await this.emit({ attempt: record.attempt, durationMs: 0, madeProgress: false, stop: ended })
      throw new DriverAttemptsExhaustedError(error, this.attempts, ended)
    }
    this.chargedFailures = 0
    this.consecutiveBarren = 0
    this.pendingTries = 0
    this.abandonments = 0
    this.outageSince = undefined
    // The same rule as a failure retry: the failed drive may never have read a re-prompt.
    if (record.error !== undefined) {
      this.reentry = {
        reason: 'driver-failure',
        failure: errMessage(error),
        retry: this.failures,
        pausedMs: pauseMs,
      }
    }
  }

  private failureRecord(failure: DriverFailure) {
    const producerFailure = turnFailureOf(failure.error)
    const links = causeChain(failure.error)
    const traceId = providerTraceId(links)
    const stack = errorStack(links)
    const createAttempts = createAttemptsOf(links)
    return {
      attempt: failure.attempt,
      durationMs: failure.durationMs,
      error: errMessage(failure.error),
      ...(stack === undefined ? {} : { errorStack: stack }),
      ...(traceId === undefined ? {} : { providerTraceId: traceId }),
      ...(createAttempts === undefined ? {} : { createAttempts }),
      ...(producerFailure === undefined ? {} : { failure: producerFailure }),
      classification: failure.classification,
      ...(failure.classification === 'transient'
        ? { failureKind: transientFailureKind(failure.error) }
        : {}),
      ...(failure.cause === undefined ? {} : { cause: failure.cause }),
      madeProgress: failure.progressed,
    }
  }

  private throwIfRetryBoundsReached(error: unknown): void {
    const { run } = this
    if (run.signal.aborted) {
      throw new DriverAttemptsExhaustedError(error, this.attempts, abortStop(run.signal))
    }
    const afterWait = budgetStop(run.budget(), this.limits.now())
    // A stop an opted-in root pauses on is left to the next admission, which pauses with the
    // re-entry this wait set.
    if (afterWait && !this.pausesStop(afterWait)) {
      throw new DriverAttemptsExhaustedError(error, this.attempts, afterWait)
    }
  }

  /** Read a failed drive, then pause or retry it, or throw the stop that ends the loop. */
  async afterFailure(
    error: unknown,
    attempt: number,
    before: DriverProgressMark,
    startedAt: number,
  ): Promise<void> {
    const durationMs = this.limits.now() - startedAt
    const refusal = (upstreamUnavailableSignal(error) ?? '').toLowerCase()
    // A deadline that cut a wait for placement ends as that wait: an unavailable stop, typed.
    const classification =
      PLACEMENT_SIGNALS.has(refusal) && isDeadlineAbortReason(this.run.signal.reason)
        ? 'unavailable'
        : classifyDriverFailure(error, this.run.signal, this.run.stopSignal)
    const after = this.run.progress()
    // Progress is read run-wide. A replay that conflicts with its journaled request moved nothing and
    // never will, whatever the rest of the run spent meanwhile: two helpers of one play met the same
    // conflict 19 and 21 times over an hour because their siblings' tokens reset every bound here.
    const conflicted = causeChain(error).some((link) => link instanceof RetainedIntentConflictError)
    const progressed = !conflicted && madeProgress(before, after)
    if (progressed) {
      this.abandonments = 0
      this.stopPauses = 0
      this.lastProgressAt = this.limits.now()
    }
    const pending = abandonablePending(error)
    const cause = causeOf(error)
    const { maxCauseFailures } = this.limits
    // A subscription usage limit is a pause, never a failure (Drew: a quota is a pause), and it
    // counts toward no same-cause stop, authored or default. The model is never redriven blind:
    // a seat chain asks its seat service, which grants an eligible seat or names when one can
    // start; a typed reset is waited out; with neither, the node stops after this one turn.
    // A typed seat quota (Sandbox's provider_quota_exhausted and kin) reads as this signal; a
    // Router's text `(provider_quota_exhausted)` is its upstream provider's, not a seat's.
    const usageLimit = classification === 'unavailable' && refusal === 'subscription-usage-limit'
    // So is a refusal for money: `pause` decides with the run whether the money is gone or held.
    const unaffordable = moneyRefusal(error) !== undefined
    if (!unaffordable) this.moneyRefusals = this.emptyRefusals = 0
    const runCause =
      maxCauseFailures === undefined || usageLimit || unaffordable
        ? undefined
        : runCauseOf(classification, refusal, cause)
    const failure: DriverFailure = {
      error,
      attempt,
      startedAt,
      durationMs,
      classification,
      before,
      after,
      progressed,
      pending,
      ...(runCause === undefined ? {} : { cause: runCause }),
    }
    this.sameIdle = progressed ? undefined : extend(this.sameIdle, cause)
    // The usage limit the previous attempt rotated off, read once: only the attempt right after the
    // rotation can be its refused switch.
    const rotatedFrom = this.rotatedFrom
    this.rotatedFrom = undefined
    // Repeated reads of an admitted root's provider execution can return the same gateway error
    // while it and its children still work. The ordinary outage, retry and budget limits apply.
    const observingRoot =
      !this.run.nested &&
      classification === 'transient' &&
      error instanceof RetainedExecutionPendingError &&
      error.phase === 'execution' &&
      error.pendingCause === 'transport'
    // A named rate limit, overload or placement refusal also waits within a declared deadline.
    const waitingForCapacity =
      classification === 'unavailable' &&
      pending === undefined &&
      (RATE_LIMIT_SIGNALS.has(refusal) || PLACEMENT_SIGNALS.has(refusal))
    // `maxCauseFailures` counts a cause in its allowance, including earlier processes' attempts:
    // progress erases none of it. When it is set, it alone bounds a cause; the unchanged streak's
    // own limit applies only when it is not.
    if (
      usageLimit &&
      this.run.seatChain !== true &&
      !this.run.signal.aborted &&
      unavailableResumeAt(reportedResetAt(error, this.limits.now()), this.limits.now()) ===
        undefined
    ) {
      // Nothing can say when this seat serves again: Codex names its reset only in unzoned text
      // (real-work-benchmark-20261204a), which is never read as a deadline.
      await this.emit({
        ...this.failureRecord(failure),
        unavailableSignal: upstreamUnavailableSignal(error) ?? refusal,
        stop: 'terminal-error',
      })
      throw new DriverAttemptsExhaustedError(error, this.attempts, 'terminal-error')
    }
    const runCauseFailures =
      runCause === undefined ? 0 : (this.runCauseFailures.get(runCause) ?? 0) + 1
    if (runCause !== undefined) this.runCauseFailures.set(runCause, runCauseFailures)
    const deadline = this.run.budget().deadlineMs > 0
    const causeCapped =
      !usageLimit &&
      !unaffordable &&
      (maxCauseFailures === undefined
        ? !(deadline && (observingRoot || waitingForCapacity)) &&
          (this.sameIdle?.count ?? 0) >= sameCauseLimit()
        : !(deadline && observingRoot) && runCauseFailures >= maxCauseFailures)
    if (
      (classification !== 'terminal' || spentCreateKey(pending)) &&
      !this.run.signal.aborted &&
      budgetStop(this.run.budget(), this.limits.now()) === undefined &&
      causeCapped
    ) {
      const stop =
        pending === undefined || spentCreateKey(pending) || classification === 'unavailable'
          ? 'repeated-failure'
          : 'pending-unresolved'
      if (spentCreateKey(pending)) await this.run.resolvePending?.(pending, 1, stop)
      await this.emit({
        ...this.failureRecord(failure),
        stop,
        ...(maxCauseFailures === undefined ? {} : { causeFailures: runCauseFailures }),
        ...(error instanceof RetainedExecutionPendingError
          ? { pendingCause: error.pendingCause }
          : {}),
      })
      throw new DriverAttemptsExhaustedError(error, this.attempts, stop)
    }
    // Count reads of this invocation; the unchanged-cause streak survives its replacement.
    if (progressed) this.pendingTries = 0
    else if (pending !== undefined && classification === 'transient') {
      this.pendingTries = this.sameIdle?.count === 1 ? 1 : this.pendingTries + 1
    }
    if (
      rotatedFrom !== undefined &&
      !progressed &&
      this.limits.retryEnabled &&
      !this.run.signal.aborted &&
      isSeatSwitchRefusal(error)
    )
      await this.holdRefusedSwitch(failure, rotatedFrom)
    else if (classification === 'unavailable') await this.pause(failure)
    else await this.retry(failure)
  }

  /**
   * The seat chain refused to move off the seat a usage limit ended, and the node keeps that seat.
   * The seat cannot serve before the limit's declared reset, so the loop waits until then (never
   * past the run's deadline) and re-enters on the same seat; a reset at or after the deadline is a
   * `deadline` stop now. The refusal itself is recorded as it was thrown, with `seatSwitch`.
   */
  private async holdRefusedSwitch(failure: DriverFailure, resetAt: number): Promise<void> {
    const { run, limits } = this
    const { error } = failure
    this.consecutivePauses = 0
    this.failures += 1
    const record = { ...this.failureRecord(failure), seatSwitch: 'refused' as const }
    const deadline = run.budget().deadlineMs
    const stop =
      budgetStop(run.budget(), limits.now()) ??
      (deadline > 0 && resetAt >= deadline ? 'deadline' : undefined)
    if (stop !== undefined) {
      await this.stopOrPause(error, stop, record, resetAt)
      return
    }
    const heldAt = limits.now()
    const hold = declaredResetWaitMs(resetAt, deadline, heldAt)
    await this.emit({
      ...record,
      retryInMs: hold,
      resumeAt: new Date(heldAt + hold).toISOString(),
    })
    // Re-enter as a failure retry: the session drives the seat it kept, now past its reset.
    this.reentry = { reason: 'driver-failure', failure: errMessage(error), retry: this.failures }
    await limits.sleep(hold, run.signal)
    // A hold for a declared reset is not transient outage time, as with a capacity wait.
    if (this.outageSince !== undefined) this.outageSince += limits.now() - failure.startedAt
    this.throwIfRetryBoundsReached(error)
  }

  /**
   * What a refusal for money says about the money: the one answer for a root, a lead below it and a
   * reopened run. `recorded` is an earlier process's refusal, which says nothing about now: ask the
   * provider again at once. `held` waits while another agent of the run is at work, whose call can
   * hold the money; a lead in a run that pauses for money waits with its root instead of ending.
   * `gone` is a budget stop: the refusals repeat and nobody else is at work. An opted-in root reads
   * every refusal as one, because its stop is a pause that a steer or returned money ends.
   */
  private readMoney({ error, progressed }: DriverFailure): 'recorded' | 'held' | 'gone' {
    if (isRecordedFailure(error)) return 'recorded'
    const { run, limits } = this
    const held = run.money?.held() === true
    this.moneyRefusals = progressed ? 1 : this.moneyRefusals + 1
    this.emptyRefusals = held ? 0 : progressed ? 1 : this.emptyRefusals + 1
    if (run.stopPause !== undefined) return 'gone'
    if (held || limits.policy.pauseRootStops === true) return 'held'
    // The provider can give an ended call's money back a moment late, so one refusal is no answer.
    return this.emptyRefusals >= Math.max(2, limits.maxCauseFailures ?? sameCauseLimit())
      ? 'gone'
      : 'held'
  }

  // Capacity waits charge no failure allowance; rate limits and placement skip the cause ceiling.
  private async pause(failure: DriverFailure): Promise<void> {
    const { run, limits } = this
    const { error, progressed } = failure
    const unavailableSignal = upstreamUnavailableSignal(error) ?? 'unavailable'
    const rotatingSeat = run.seatChain === true && unavailableSignal === 'subscription-usage-limit'
    if (progressed) this.barrenReentries = 0
    const ends = run.money?.ends ?? 0
    const money = moneyRefusal(error) === undefined ? undefined : this.readMoney(failure)
    const stop = ((): DriverAttemptStop | undefined => {
      if (run.signal.aborted) return abortStop(run.signal)
      if (!limits.retryEnabled) return 'retry-disabled'
      const byBudget = budgetStop(run.budget(), limits.now())
      if (byBudget) return byBudget
      // A reset after the deadline is a refusal now, so the parent acts instead of a child that
      // holds its slot for days (zro-w4a16-hopper-20261104b s4 paused toward 2026-11-10). A nested
      // manager's pause moves its deadline, so its reset is judged against how far it can move.
      const deadline = run.deadlineExtension?.ceilingAtMs() ?? run.budget().deadlineMs
      return !rotatingSeat &&
        deadline > 0 &&
        (reportedResetAt(error, limits.now()) ?? 0) >= deadline
        ? 'deadline'
        : money === 'gone'
          ? 'budget-exhausted'
          : undefined
    })()
    if (stop !== undefined) {
      await this.stopOrPause(
        error,
        stop,
        { ...this.failureRecord(failure), unavailableSignal },
        reportedResetAt(error, limits.now()),
        // Money can come back at any moment, so the first pauses for it are short.
        money === undefined ? undefined : limits.initialBackoff,
      )
      return
    }
    this.pauses += 1
    this.consecutivePauses = progressed ? 1 : this.consecutivePauses + 1
    // A refusal that names its reset holds until then, never past the run's deadline: probing a
    // 5-hour plan window every 300 s spent 219 of magnetar-rust-20261018b's 324 attempts.
    const pausedAt = limits.now()
    const resetAt = rotatingSeat
      ? undefined
      : unavailableResumeAt(reportedResetAt(error, limits.now()), pausedAt)
    const deadlineMs = run.deadlineExtension?.ceilingAtMs() ?? run.budget().deadlineMs
    const pause =
      rotatingSeat || money === 'recorded'
        ? 0
        : resetAt !== undefined
          ? declaredResetWaitMs(resetAt, deadlineMs, pausedAt)
          : jitteredMs(
              money === undefined
                ? unavailablePauseMs(this.consecutivePauses, limits.policy)
                : // With nobody else at work the wait is for a late refund, so it starts short.
                  unavailablePauseMs(this.emptyRefusals || this.moneyRefusals, {
                    ...limits.policy,
                    unavailablePauseMs: limits.initialBackoff,
                  }),
              limits.random,
            )
    const exitCode = undispatchedCredentialExit(error)
    const resumeAt = resetAt ?? (exitCode === undefined ? undefined : pausedAt + pause)
    // The pause is not working time: the deadline moves later by it before the wait begins, so
    // the parent's timer does not fire while the child cannot act. The record carries the moved
    // deadline: sample-compression-vc2-20261214d s3 paused 8.7 min and no record showed its clock.
    const deadlineAt = run.deadlineExtension?.extend(pause)
    await this.emit({
      ...this.failureRecord(failure),
      unavailableSignal,
      ...(exitCode === undefined ? {} : { exitCode }),
      retryInMs: pause,
      ...(resumeAt === undefined ? {} : { resumeAt: new Date(resumeAt).toISOString() }),
      ...(deadlineAt === undefined ? {} : { deadlineAt: new Date(deadlineAt).toISOString() }),
    })
    // Re-enter with the ORIGINAL task, as a failure retry does.
    this.reentry = { reason: 'upstream-unavailable', signal: unavailableSignal, pause: this.pauses }
    // A rotation keeps the reset it skipped, for the next attempt in case the switch is refused.
    if (rotatingSeat) {
      this.rotatedFrom = unavailableResumeAt(reportedResetAt(error, pausedAt), pausedAt)
    }
    const refusal =
      placementRefusal(error) ??
      (money !== undefined && error instanceof RetainedExecutionPendingError ? error : undefined)
    if (refusal !== undefined) run.onPlacementWait?.(refusal, pausedAt + pause)
    const returned = money === undefined ? undefined : run.money
    if (returned === undefined) await limits.sleep(pause, run.signal)
    else
      await this.sleepUntilSteered({ steered: (signal) => returned.returned(signal, ends) }, pause)
    // Waiting for capacity is not transient outage time: a streak begun before it keeps its age
    // (terraform-dc-tokens-20261006d's root waited out 16 minutes of capacity refusals).
    if (this.outageSince !== undefined) this.outageSince += limits.now() - failure.startedAt
    this.throwIfRetryBoundsReached(error)
  }

  private async retry(failure: DriverFailure): Promise<void> {
    const { run, limits } = this
    const { error, progressed } = failure
    const retainedFailure = error instanceof RetainedExecutionPendingError ? error : undefined
    this.consecutivePauses = 0
    this.failures += 1
    const failedAt = limits.now()
    const stop = this.failureStop(failure, failedAt)
    const abandoned = await this.abandonPending(failure, stop)
    const retryStop = abandoned
      ? undefined
      : failure.pending && stop === 'no-progress'
        ? 'pending-unresolved'
        : stop

    if (progressed) this.barrenReentries = 0
    if (retryStop !== undefined) {
      await this.stopOrPause(error, retryStop, {
        ...this.failureRecord(failure),
        ...(retainedFailure === undefined ? {} : { pendingCause: retainedFailure.pendingCause }),
      })
      return
    }

    if (!abandoned) this.consecutiveBarren = progressed ? 0 : this.consecutiveBarren + 1
    const backoff = jitteredMs(
      cappedDoublingMs(this.consecutiveBarren, limits.initialBackoff, limits.maxBackoff),
      limits.random,
    )
    await this.emit({
      ...this.failureRecord(failure),
      ...(abandoned ? { abandoned: true } : {}),
      retryInMs: backoff,
    })
    // Re-enter with the ORIGINAL task (the failed drive may never have read a re-prompt) and why.
    this.reentry = { reason: 'driver-failure', failure: errMessage(error), retry: this.failures }
    await limits.sleep(backoff, run.signal)
    // The wait is where an abort or a deadline most often lands; re-ask before re-entering.
    this.throwIfRetryBoundsReached(error)
  }

  /** Advance the failure streaks with this failure, and read the stop they reach, if any. */
  private failureStop(failure: DriverFailure, failedAt: number): DriverAttemptStop | undefined {
    const { run, limits } = this
    const { error, classification, progressed, before, after } = failure
    const kind = classification === 'transient' ? transientFailureKind(error) : undefined
    const idle =
      kind === 'infra' &&
      !progressed &&
      after.poolTokensSpent === before.poolTokensSpent &&
      after.settledCount === before.settledCount
    if (!idle) this.outageSince = undefined
    else this.outageSince ??= failedAt
    // A transient streak in which nothing ran is an outage while it is young: it is retried like
    // a pause, and the failure bounds apply only once it outlasts `transientOutageMs`.
    const inOutage = idle && failedAt - (this.outageSince ?? failedAt) < limits.transientOutage
    if (!inOutage) this.chargedFailures += 1
    // An aborted run failed because it was stopped, so the abort names the stop, not the failure.
    if (run.signal.aborted) return abortStop(run.signal)
    if (classification === 'terminal') return 'terminal-error'
    if (!limits.retryEnabled) return 'retry-disabled'
    const byBudget = budgetStop(run.budget(), failedAt)
    if (byBudget) return byBudget
    if (
      kind === 'deterministic' &&
      failure.pending === undefined &&
      (this.sameIdle?.count ?? 0) >= runtimeLimitCount('same-deterministic-attempts')
    )
      return 'repeated-failure'
    if (inOutage) return undefined
    if (this.chargedFailures >= limits.maxAttempts) return 'max-attempts'
    // Progress resets the barren counter: a driver that is doing real work between crashes
    // has earned another attempt, and the budget remains the bound on how many. Progress is
    // read run-wide, so an attempt that dies on arrival with the same error is bounded here.
    if (progressed) return undefined
    return this.consecutiveBarren + 1 >= limits.maxConsecutive ? 'no-progress' : undefined
  }

  // A pending invocation that failed reconciliation the same way twice, or that would now end the
  // run, is abandoned instead of retried (recording what the provider confirmed), and the next
  // drive starts a new invocation. A spent create key is abandoned at its first refusal: it can
  // never create again, and one the loop cannot retry is recorded with the stop that ends it.
  // Abandonments in a row without progress are bounded too.
  private async abandonPending(
    failure: DriverFailure,
    stop: DriverAttemptStop | undefined,
  ): Promise<boolean> {
    const { run, limits } = this
    const { pending } = failure
    if (pending === undefined || run.resolvePending === undefined || run.signal.aborted)
      return false
    // A spent key's refusal is final at once, so its one failure is the whole streak.
    const spent = spentCreateKey(pending)
    const bounded = !limits.retryEnabled || this.abandonments >= limits.maxConsecutive
    if (
      spent &&
      (bounded ||
        this.chargedFailures >= limits.maxAttempts ||
        run.stopSignal?.aborted ||
        budgetStop(run.budget(), limits.now()) !== undefined)
    ) {
      // A root that pauses here goes on afterwards, so its retirement is not the driver's end.
      const ends = stop ?? 'terminal-error'
      await run.resolvePending(pending, 1, this.pausesStop(ends) ? undefined : ends)
      return false
    }
    if (bounded) return false
    if (
      !spent &&
      (this.sameIdle === undefined ||
        !(
          stop === 'no-progress' ||
          (stop === undefined && this.pendingTries >= runtimeLimitCount('same-pending-attempts'))
        ))
    ) {
      return false
    }
    const abandoned = await run.resolvePending(pending, spent ? 1 : this.pendingTries)
    if (abandoned) {
      this.abandonments += 1
      this.pendingTries = 0
      this.consecutiveBarren = 0
      this.outageSince = undefined
    }
    return abandoned
  }

  /** Decide what a completed drive with its check unmet does next, under every failure-path bound,
   *  read again after the note is composed (composing may run the question panel). */
  private async decideContinuation(
    policy: DriverContinuationPolicy,
    attempt: number,
    after: DriverProgressMark,
  ): Promise<
    | { steer: string; barren?: { streak: number; pausedMs: number } }
    | { refusedBy: DriverRepromptRefusal }
  > {
    const { run } = this
    const now = this.limits.now
    const bounds = (): DriverRepromptRefusal | undefined => {
      if (policy.closed()) return 'closed'
      if (run.signal.aborted) return abortStop(run.signal)
      if (policy.deadlineMs !== undefined && now() >= policy.deadlineMs) return 'deadline'
      const byBudget = budgetStop(run.budget(), now())
      return byBudget === 'deadline' || byBudget === 'budget-exhausted' ? byBudget : undefined
    }
    const before = bounds()
    if (before !== undefined) return { refusedBy: before }
    const barren = await this.barrenPause(policy, attempt)
    if (barren !== undefined) {
      const afterPause = bounds()
      if (afterPause !== undefined) return { refusedBy: afterPause }
    }
    const steer = (
      await policy.compose({
        attempt,
        continuations: this.continuations,
        progress: after,
        budget: run.budget(),
        barrenReentries: this.barrenReentries,
        signal: run.signal,
      })
    ).trim()
    const afterCompose = bounds()
    if (afterCompose !== undefined) return { refusedBy: afterCompose }
    if (steer.length === 0) {
      throw new ValidationError('runDriverWithRetry: the continuation note is empty')
    }
    return barren === undefined ? { steer } : { steer, barren }
  }

  /**
   * Sleep through a pause that a cancel or a root steer ends early; true when a steer ended it. A
   * steer ends a budget or barren pause once any provider reset has passed. `steered` answers each
   * steer once, so a pool still spent pauses again on its ladder.
   */
  private async sleepUntilSteered(steering: DriverStopPause, pauseMs: number): Promise<boolean> {
    const steered = new AbortController()
    const wait = AbortSignal.any([this.run.signal, steered.signal])
    void steering.steered(wait).then(() => steered.abort())
    try {
      await this.limits.sleep(pauseMs, wait)
      return steered.signal.aborted && !this.run.signal.aborted
    } finally {
      steered.abort()
    }
  }

  /** A barren streak at `maxBarren` paces the run and never ends it: journal the pause and sleep
   *  through it, never past the earlier deadline; the caller reads the bounds again after. An
   *  opted-in root's steer ends the pause, and the next turn is told the time it actually waited. */
  private async barrenPause(
    policy: DriverContinuationPolicy,
    attempt: number,
  ): Promise<{ streak: number; pausedMs: number } | undefined> {
    if (this.barrenReentries < policy.maxBarren) return undefined
    const { run } = this
    const pausedAt = this.limits.now()
    const pauseMs = Math.max(
      0,
      Math.min(barrenPauseMs(this.barrenReentries, policy.maxBarren), this.deadlineAt() - pausedAt),
    )
    const pause: DriverBarrenPause = {
      attempt,
      streak: this.barrenReentries,
      pauseMs,
      resumeAt: new Date(pausedAt + pauseMs).toISOString(),
      lastProgressAt: new Date(this.lastProgressAt).toISOString(),
    }
    await run.onBarrenPause?.(pause)
    if (run.stopPause === undefined) {
      await this.limits.sleep(pauseMs, run.signal)
      return { streak: this.barrenReentries, pausedMs: pauseMs }
    }
    const steered = await this.sleepUntilSteered(run.stopPause, pauseMs)
    const pausedMs = steered ? Math.max(0, this.limits.now() - pausedAt) : pauseMs
    return { streak: this.barrenReentries, pausedMs }
  }

  /** Read a completed drive: wait, continue, or end the loop. True re-enters the driver. */
  async afterCompletion(
    attempt: number,
    before: DriverProgressMark,
    startedAt: number,
  ): Promise<boolean> {
    const { run } = this
    const { continuation } = run
    // A completed invocation ends every failure streak, even with the check unmet; the barren
    // re-entry count is a different fact and a completion alone never resets it.
    this.consecutiveBarren = 0
    this.consecutivePauses = 0
    this.outageSince = undefined
    this.pendingTries = 0
    this.sameIdle = undefined
    this.rotatedFrom = undefined
    this.abandonments = 0
    const durationMs = this.limits.now() - startedAt
    let after = run.progress()
    const progressed = madeProgress(before, after)
    let contract = contractOf(after)
    let completed = {
      attempt,
      durationMs,
      madeProgress: progressed,
      ...(contract === 'none' ? {} : { contract }),
    }
    if (progressed) {
      this.barrenReentries = 0
      this.stopPauses = 0
      this.lastProgressAt = this.limits.now()
    } else if (
      !this.beforeModelEvent &&
      this.reentry !== undefined &&
      this.reentry.reason !== 'wake' &&
      contract === 'unmet'
    ) {
      this.barrenReentries += 1
    }
    if (run.wait !== undefined && contract !== 'met') {
      const waited = await this.wake(attempt, completed, after)
      if (waited.reentered) return true
      after = waited.progress
      contract = contractOf(after)
      completed = {
        attempt,
        durationMs,
        madeProgress: madeProgress(before, after),
        ...(contract === 'none' ? {} : { contract }),
      }
    }
    if (contract === 'unmet' && continuation !== undefined) {
      let decision = await this.decideContinuation(continuation, attempt, after)
      // An opted-in root pauses on a spent budget and reads the bounds again once it ends.
      while ('refusedBy' in decision && decision.refusedBy === 'budget-exhausted') {
        if (!this.pausesStop('budget-exhausted')) break
        await this.stopPause(admissionError('budget-exhausted'), 'budget-exhausted', {
          attempt,
          durationMs,
          madeProgress: false,
        })
        decision = await this.decideContinuation(continuation, attempt, after)
      }
      if ('steer' in decision) {
        this.continuations += 1
        // No failure backoff: the driver is not failing, it finished early. A barren pause, when
        // the streak called for one, was taken before the note was composed.
        await this.emit({
          ...completed,
          reprompted: true,
          retryInMs: 0,
          ...(decision.barren === undefined ? {} : { barrenPauseMs: decision.barren.pausedMs }),
        })
        this.reentry = {
          reason: 'unmet-contract',
          steer: decision.steer,
          continuation: this.continuations,
          ...(decision.barren === undefined ? {} : { barren: decision.barren }),
        }
        return true
      }
      await this.emit({ ...completed, repromptRefusedBy: decision.refusedBy, stop: 'completed' })
      return false
    }
    await this.emit({ ...completed, stop: 'completed' })
    return false
  }

  // A turn that ends with work open is a wait. The bounds the failure path applies hold here
  // too; a closed run (accepted, stopped, blocked) never waits.
  private async wake(
    attempt: number,
    completed: Pick<DriverAttemptRecord, 'attempt' | 'durationMs' | 'madeProgress' | 'contract'>,
    beforeWait: DriverProgressMark,
    held?: { readonly input: string; readonly idleMs: number },
  ): Promise<{ readonly reentered: boolean; readonly progress: DriverProgressMark }> {
    const { run } = this
    const wait = run.wait
    if (
      wait === undefined ||
      (run.continuation?.closed() ?? false) ||
      run.signal.aborted ||
      !wait.open()
    ) {
      return { reentered: false, progress: beforeWait }
    }
    const budget = run.budget()
    const stop = budgetStop(budget, this.limits.now())
    // A spent pool goes straight to the opted-in root's continuation decision. It can
    // pause for a refund or finish. Falling through to a worker wake would wait until
    // the deadline when no refund could ever pay for another turn. A closed dollar limit is
    // never refunded: there the running workers finish first, and then the root settles.
    const pauses = run.stopPause !== undefined && budget.usdStop === undefined
    if (stop === 'deadline' || (stop !== undefined && pauses))
      return { reentered: false, progress: beforeWait }
    const woken = await wait.wake(attempt + 1)
    const afterWait = run.progress()
    // Coordination can deliver checked work while the manager waits between native turns.
    if (madeProgress(beforeWait, afterWait)) {
      completed = { ...completed, madeProgress: true }
      this.barrenReentries = 0
      this.stopPauses = 0
      this.lastProgressAt = this.limits.now()
    }
    if (woken === undefined || run.signal.aborted) return { reentered: false, progress: afterWait }
    const input = held ? `${held.input}\n\n${woken.input}` : woken.input
    const idleMs = woken.idleMs + (held?.idleMs ?? 0)
    // A spent pool buys no turn, but a wait spends nothing: the running workers hold reservations
    // the pool granted, so hold until a refund buys the turn, which then reads what arrived.
    if (budgetStop(run.budget(), this.limits.now()) !== undefined)
      return this.wake(attempt, completed, afterWait, { input, idleMs })
    this.wakes += 1
    await this.emit({ ...completed, waitedMs: idleMs, retryInMs: 0 })
    this.reentry = { reason: 'wake', input, wake: this.wakes }
    return { reentered: true, progress: afterWait }
  }

  // Context transitions started by this loop (`DriverRetryRun.contextTransition`).
  private contextTransitions = 0
  // The attempt whose failure started the current conversation, until that conversation serves a
  // turn: one that cannot continue before then would be replaced for ever, so the loop stops.
  private unservedTransition: number | undefined
  // Times the current conversation could not be reopened since it last served a turn. Counted apart
  // from `sameIdle`, which the workers' spend resets.
  private unopened = 0

  /** A drive completed: the conversation it ran in served a turn. */
  servedTurn(): void {
    this.unservedTransition = undefined
    this.unopened = 0
  }

  /**
   * Read a failed drive for a conversation that cannot continue; true when it was answered here. A
   * verified handoff makes the next drive a new conversation, with no failure charged and no wait.
   * A handoff that does not verify stops the loop `terminal-error`, and a new conversation that
   * cannot continue before it served a turn stops it `repeated-failure`, each with the transition
   * on the record and without a root pause. Anything else, such a failure after an abort or a spent
   * budget included, is left to `afterFailure`, as is the one that reaches an authored
   * `maxCauseFailures`, and the first time a conversation is not reopened.
   */
  async afterContextOverflow(
    error: unknown,
    attempt: number,
    before: DriverProgressMark,
    startedAt: number,
  ): Promise<boolean> {
    const { run, limits } = this
    const after = run.progress()
    const progressed = madeProgress(before, after)
    const refused = error instanceof ContextTransitionRefusedError ? error : undefined
    const overflow = refused?.overflow ?? contextOverflowOf(error)
    const unopened = overflow?.kind === 'not-reopened'
    // A failed drive that still moved the run was served by its conversation, unless that never
    // opened: then its workers moved it.
    if (progressed && !unopened) this.unservedTransition = undefined
    if (
      overflow === undefined ||
      run.contextTransition === undefined ||
      !limits.retryEnabled ||
      wasStopped(run) ||
      budgetStop(run.budget(), limits.now()) !== undefined
    )
      return false
    if (unopened && this.unservedTransition === undefined) {
      this.unopened += 1
      if (this.unopened === 1) return false
    }
    const classification = classifyDriverFailure(error, run.signal, run.stopSignal)
    // An authored `maxCauseFailures` counts an overflow under its cause as `afterFailure` reads
    // it, across transitions, progress and earlier processes. The overflow that reaches the bound
    // starts no new conversation: `afterFailure` counts it and stops the loop as the bound does.
    const { maxCauseFailures } = limits
    let cause: string | undefined
    let causeFailures = 0
    if (maxCauseFailures !== undefined) {
      const signal = (upstreamUnavailableSignal(error) ?? '').toLowerCase()
      cause = runCauseOf(classification, signal, causeOf(error))
      causeFailures = (this.runCauseFailures.get(cause) ?? 0) + 1
      if (causeFailures >= maxCauseFailures) return false
    }
    const record = this.failureRecord({
      error,
      attempt,
      startedAt,
      durationMs: limits.now() - startedAt,
      classification,
      before,
      after,
      progressed,
      pending: abandonablePending(error),
      ...(cause === undefined ? {} : { cause }),
    })
    const charge = () => {
      if (cause !== undefined) this.runCauseFailures.set(cause, causeFailures)
    }
    const stop = async (contextTransition: ContextTransitionRecord): Promise<never> => {
      const ended = contextTransition.outcome === 'repeated' ? 'repeated-failure' : 'terminal-error'
      charge()
      await this.emit({ ...record, stop: ended, contextTransition })
      throw new DriverAttemptsExhaustedError(error, this.attempts, ended)
    }
    const transition = this.contextTransitions
    if (refused !== undefined)
      return stop({ outcome: 'refused', transition, overflow, reason: refused.message })
    if (this.unservedTransition !== undefined)
      return stop({ outcome: 'repeated', transition, overflow, since: this.unservedTransition })
    let verdict: ContextHandoffVerdict
    try {
      verdict = await run.contextTransition(overflow)
    } catch (verification) {
      verdict = { refused: `the handoff could not be verified: ${errMessage(verification)}` }
    }
    // A cancel or a stop during verification ends the run as such, and starts no conversation.
    if (wasStopped(run)) return false
    if ('refused' in verdict)
      return stop({ outcome: 'refused', transition, overflow, reason: verdict.refused })
    charge()
    this.contextTransitions += 1
    this.unservedTransition = attempt
    this.unopened = 0
    await this.emit({
      ...record,
      contextTransition: {
        outcome: 'started',
        transition: this.contextTransitions,
        overflow,
        handoff: verdict.handoff,
      },
      retryInMs: 0,
    })
    this.reentry = {
      reason: 'driver-failure',
      failure: errMessage(error),
      retry: this.failures,
      contextTransition: {
        transition: this.contextTransitions,
        overflow,
        handoff: verdict.handoff,
        lastTurn: verdict.lastTurn,
      },
    }
    return true
  }
}
