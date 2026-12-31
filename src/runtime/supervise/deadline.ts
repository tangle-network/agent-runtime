import { ValidationError } from '../../errors'
import { RUNTIME_LIMIT_DEFAULTS, runtimeLimitMs } from '../runtime-limits'
import { RunCancellationReason, workerCancelSources } from './abortable'
import type { Executor } from './types'

// Node clamps larger delays to 1 ms instead of waiting, so long budgets must be armed in chunks.
const MAX_TIMER_DELAY_MS = 2_147_483_647

export const DEFAULT_SUCCESSFUL_SHUTDOWN_MS =
  RUNTIME_LIMIT_DEFAULTS['successful-shutdown-seconds'] * 1000

/** The teardown grace after a completed attempt: the run's `successful-shutdown-seconds`. */
export function successfulShutdownGrace(): number | 'infinity' {
  const ms = runtimeLimitMs('successful-shutdown-seconds')
  return Number.isFinite(ms) ? ms : 'infinity'
}

/** The abort reason a child's own deadline carries. */
export const CHILD_DEADLINE_REASON = 'child deadline exceeded'
/** The abort reason the root's budget deadline cascades to every node. */
export const ROOT_DEADLINE_REASON = 'root budget deadline exceeded'

/**
 * What a steerable child's own time box does: a check-in, not a kill. At the child's deadline its
 * lead's scope delivers `DEADLINE_CHECK_IN_MESSAGE` to the child's inbox and keeps it
 * running; the child is stopped (reason `child deadline exceeded`) only once it then makes no
 * progress for `idleMs`. The run's own deadline, the budgets and cancellation still stop it at once.
 * `false` restores the hard kill at the time box. A child that exposes no inbox cannot be told,
 * so it is stopped at its time box as before.
 *
 * Four of 42 directors
 * were killed at the 90-minute boxes their root set, three of them mid-turn, losing 27, 6 and 91
 * minutes since their last recorded page, and each successor spent 12 to 19 minutes re-reading
 * before its first page.
 */
export type DeadlineCheckIn = false | { readonly idleMs?: number }

/** How long a checked-in child may go without progress before it is stopped: 30 min. */
export const DEFAULT_CHECK_IN_IDLE_MS = 30 * 60_000

/** The check-in a child receives at its own time box. */
export const DEADLINE_CHECK_IN_MESSAGE =
  'Check-in: your time box has ended. This is not a stop. Finish the step you are on and start ' +
  'nothing new. Record your current state and every result you have not recorded yet, then call ' +
  'submit_result with what you have now; if the work is not done, mark it incomplete and name ' +
  'what remains. Your lead decides whether to continue you or hand the work on. You keep running ' +
  'while you make progress.'

const HAND_IN_STEPS =
  'Finish the step you are on and start nothing new. Record every result you have not recorded ' +
  'yet, then hand in: call submit_result with what you have now (without that tool, end your ' +
  'turn with your report). If the work is not done, mark it incomplete and name what remains.'

/**
 * Tokens left in a worker's grant at which it is told to hand in: a tenth of the grant, or the
 * smaller of 20,000 tokens and a quarter of it when that is more. At the grant its turn is
 * cancelled mid-stream, and what it has not submitted never reaches its lead: all 15 workers of
 * e63-csv-repair-jev-20261212b were cut at their grant and handed nothing in.
 */
export function handInTokensAt(grantTokens: number): number {
  if (!Number.isFinite(grantTokens) || grantTokens <= 0) return 0
  return Math.max(Math.round(grantTokens * 0.1), Math.min(20_000, Math.round(grantTokens * 0.25)))
}

/** What a worker near its token grant is told. */
export function budgetHandInMessage(tokensLeft: number, grantTokens: number): string {
  return (
    `Check-in: your token budget is nearly spent (${Math.max(0, Math.round(tokensLeft))} of ` +
    `${Math.round(grantTokens)} tokens left). ${HAND_IN_STEPS} At the budget your turn is cut off, ` +
    'and anything you have not handed in is lost.'
  )
}

/**
 * How long before its time box ends a child is told to hand in: a quarter of the time left when
 * the box is armed, at most 15 minutes. The check-in at the box itself comes too late when the
 * child's deadline is its root's, or when the child is paused and cannot be told then.
 */
export function deadlineHandInLeadMs(remainingMs: number): number {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 0
  return Math.min(15 * 60_000, Math.floor(remainingMs / 4))
}

/** What a child is told when its time box is about to end. */
export function deadlineHandInMessage(msLeft: number): string {
  const minutes = Math.round(msLeft / 60_000)
  const when =
    minutes < 1 ? 'in under a minute' : `in about ${minutes} minute${minutes === 1 ? '' : 's'}`
  return (
    `Check-in: your time box ends ${when}. ` +
    `${HAND_IN_STEPS} When the time box ends you may be stopped, and anything you have not ` +
    'handed in is lost.'
  )
}

/** The idle bound a check-in policy sets, or undefined when time boxes are hard kills. */
export function checkInIdleMs(policy: DeadlineCheckIn | undefined): number | undefined {
  if (policy === false) return undefined
  const idleMs = policy?.idleMs ?? DEFAULT_CHECK_IN_IDLE_MS
  if (!Number.isSafeInteger(idleMs) || idleMs <= 0) {
    throw new ValidationError(
      'deadlineCheckIn.idleMs must be a positive safe integer of milliseconds',
    )
  }
  return idleMs
}

/** How long a manager whose result was accepted has to end the turn that submitted it before an
 *  abort, or Runtime's cancel of its retained run, stops its harness: the turn's end meters its
 *  usage and commits its result; its workspace capture runs after, in the manager's owner. */
export const ACCEPTED_RESULT_GRACE_MS =
  RUNTIME_LIMIT_DEFAULTS['accepted-result-silence-seconds'] * 1000

/**
 * Arm a silence bound: `onSilent` runs once `silenceMs` passes with no progress newer than
 * `lastProgressAt()` (epoch ms) or the arming itself. A caller whose call reports no progress
 * passes `() => undefined`, which makes the bound a total one. Unlimited arms nothing. Returns
 * its clear.
 */
export function armSilenceTimer(
  silenceMs: number,
  lastProgressAt: () => number | undefined,
  onSilent: () => void,
): () => void {
  if (!Number.isFinite(silenceMs)) return () => {}
  const armedAt = Date.now()
  let clear = (): void => {}
  let cleared = false
  const check = (): void => {
    if (cleared) return
    const since = Math.max(armedAt, lastProgressAt() ?? 0)
    const remaining = since + silenceMs - Date.now()
    if (remaining <= 0) onSilent()
    else clear = armDeadlineTimer(remaining, check)
  }
  clear = armDeadlineTimer(silenceMs, check)
  return () => {
    cleared = true
    clear()
  }
}

/** The newest activity an agent or executor reports, epoch ms; undefined when it reports none. */
export function lastReportedActivityAt(
  progress: { readonly recentActivity?: ReadonlyArray<{ readonly at: number }> } | undefined,
): number | undefined {
  return progress?.recentActivity?.at(-1)?.at
}

/** Arm the accepted-result grace: a silence bound (`accepted-result-silence-seconds`) over the
 *  submitting turn's reported activity. Unlimited arms nothing. */
export function armAcceptedResultGrace(
  lastProgressAt: () => number | undefined,
  onGraceEnd: () => void,
): () => void {
  return armSilenceTimer(
    runtimeLimitMs('accepted-result-silence-seconds'),
    lastProgressAt,
    onGraceEnd,
  )
}

/** Whether an abort reason is a deadline: the child's own or the root budget's. */
export function isDeadlineAbortReason(reason: unknown): boolean {
  return reason === CHILD_DEADLINE_REASON || reason === ROOT_DEADLINE_REASON
}

/** Whether an abort stops a worker only because its whole run stops, so that a resume of the run
 *  goes on with it. */
export function endsWithItsRun(reason: unknown): boolean {
  if (reason instanceof RunCancellationReason) return !workerCancelSources.has(reason.source)
  return !isDeadlineAbortReason(reason)
}

const TEARDOWN_ACKNOWLEDGEMENT_MS = 250

/** Arm a finite wall-clock deadline in safe chunks. Resource deadlines unref by default;
 * a standalone wait opts into keeping the process alive until it settles or is cancelled. */
export function armDeadlineTimer(
  delayMs: number,
  onDeadline: () => void,
  keepAlive = false,
): () => void {
  const deadlineAtMs = Date.now() + Math.max(0, delayMs)
  if (!Number.isFinite(delayMs) || !Number.isSafeInteger(Math.ceil(deadlineAtMs))) {
    throw new ValidationError('timer delay must produce a finite safe deadline')
  }
  let cleared = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const arm = (): void => {
    if (cleared) return
    const remainingMs = Math.max(0, deadlineAtMs - Date.now())
    timer = setTimeout(
      () => {
        if (cleared) return
        if (Date.now() >= deadlineAtMs) onDeadline()
        else arm()
      },
      Math.min(remainingMs, MAX_TIMER_DELAY_MS),
    )
    if (!keepAlive && typeof timer.unref === 'function') timer.unref()
  }

  arm()
  return () => {
    cleared = true
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Resolve a spawned child's duration into one absolute cutoff. An omitted child deadline inherits
 * the parent cutoff; an explicit child duration may shorten, but never extend, that cutoff.
 */
export function boundedChildDeadlineAt(
  parentDeadlineAtMs: number,
  childDeadlineMs: number | undefined,
  nowMs: number,
): number | undefined {
  const parent = parentDeadlineAtMs > 0 ? parentDeadlineAtMs : undefined
  const child = childDeadlineMs === undefined ? undefined : nowMs + childDeadlineMs
  if (parent === undefined) return child
  if (child === undefined) return parent
  return Math.min(parent, child)
}

/**
 * The cutoff of a child recovered from its recorded grant. One that inherited its parent's cutoff
 * follows it when an operator gave the run more time; a time box of its own stays where it was.
 */
export function recoveredChildDeadlineAt(
  parentDeadlineAtMs: number,
  childDeadlineMs: number | undefined,
  granted: { readonly deadlineArmedAt: string; readonly deadlineAt?: string },
): number | undefined {
  if (granted.deadlineAt === undefined) return undefined
  const recorded = Date.parse(granted.deadlineAt)
  const current = boundedChildDeadlineAt(
    parentDeadlineAtMs,
    childDeadlineMs,
    Date.parse(granted.deadlineArmedAt),
  )
  return current === undefined ? undefined : Math.max(recorded, current)
}

/** One answer from `Executor.teardown`. */
export type TeardownAnswer = Awaited<ReturnType<Executor<unknown>['teardown']>>

/** A teardown that answered, and did not confirm. */
class TeardownUnconfirmedError extends ValidationError {
  constructor(readonly answer: TeardownAnswer) {
    super(`executor teardown reported destroyed=false${answer.detail ? `: ${answer.detail}` : ''}`)
  }
}

/** The answer of a teardown that left only the stop of an agent without proof. It is no verdict on
 *  a turn that had completed. */
export function unprovenStopOf(error: unknown): TeardownAnswer | undefined {
  return error instanceof TeardownUnconfirmedError && error.answer.stopUnproven === true
    ? error.answer
    : undefined
}

/** Invoke teardown once and bound how long the runtime waits for its acknowledgement. A hard
 * execution deadline always wins; without one, numeric grace gets a short acknowledgement
 * allowance and a brutal kill gets only that allowance. Explicit `infinity` remains unbounded
 * only when no execution deadline exists. The losing promise stays observed. `ask` issues the
 * request; a scope passes its per-child single-flight asker (see `singleFlightTeardown`). */
export async function teardownExecutor<Out>(
  executor: Executor<Out>,
  grace: number | 'brutalKill' | 'infinity',
  deadlineAtMs: number | undefined,
  now: () => number,
  ask: (grace: number | 'brutalKill' | 'infinity') => Promise<TeardownAnswer> = (requested) =>
    Promise.resolve(executor.teardown(requested)),
): Promise<void> {
  const work = Promise.resolve(ask(grace))

  const requestedWaitMs =
    grace === 'infinity'
      ? undefined
      : grace === 'brutalKill'
        ? (executor.teardownTimeoutMs ?? TEARDOWN_ACKNOWLEDGEMENT_MS)
        : grace + TEARDOWN_ACKNOWLEDGEMENT_MS
  // The execution cutoff stops new work; cleanup still gets a small, bounded acknowledgement
  // window after that cutoff. Otherwise an already-resolved brutal kill invoked exactly at the
  // deadline would be mislabeled as a cleanup failure without receiving one microtask.
  const deadlineWaitMs =
    deadlineAtMs === undefined
      ? undefined
      : Math.max(0, deadlineAtMs - now()) + TEARDOWN_ACKNOWLEDGEMENT_MS
  const waitMs =
    requestedWaitMs === undefined
      ? deadlineWaitMs
      : deadlineWaitMs === undefined
        ? requestedWaitMs
        : Math.min(requestedWaitMs, deadlineWaitMs)

  let receipt: TeardownAnswer
  if (waitMs === undefined) {
    receipt = await work
  } else if (waitMs <= 0) {
    void work.catch(() => undefined)
    throw new ValidationError('executor teardown did not acknowledge before its deadline')
  } else {
    let clearTimer: (() => void) | undefined
    const timedOut = new Promise<never>((_resolve, reject) => {
      clearTimer = armDeadlineTimer(
        waitMs,
        () =>
          reject(new ValidationError(`executor teardown did not acknowledge within ${waitMs}ms`)),
        true,
      )
    })
    try {
      receipt = await Promise.race([work, timedOut])
    } finally {
      clearTimer?.()
    }
  }

  if (!receipt.destroyed) throw new TeardownUnconfirmedError(receipt)
}

/**
 * The optional teardown surfaces a wrapping executor forwards, so wrapping never changes how a
 * child is released: the acknowledgement window a remote teardown needs, the release of a
 * retained execution at root settlement, the environments an unconfirmed teardown names for a
 * sweeper, and whether the work inside them has stopped. A wrapper that dropped `releaseRetained`
 * left every retained child it wrapped running after settlement. Each surface is present only when
 * the inner executor implements it.
 */
export function teardownSurfaces(
  inner: Executor<unknown>,
): Pick<
  Executor<unknown>,
  | 'teardownTimeoutMs'
  | 'releaseRetained'
  | 'heldEnvironments'
  | 'executionStopped'
  | 'heldForContinuation'
> {
  return {
    ...(inner.teardownTimeoutMs === undefined
      ? {}
      : { teardownTimeoutMs: inner.teardownTimeoutMs }),
    ...(inner.releaseRetained === undefined
      ? {}
      : { releaseRetained: (signal: AbortSignal) => inner.releaseRetained!(signal) }),
    ...(inner.heldEnvironments === undefined
      ? {}
      : { heldEnvironments: () => inner.heldEnvironments!() }),
    ...(inner.executionStopped === undefined
      ? {}
      : { executionStopped: () => inner.executionStopped!() }),
    ...(inner.heldForContinuation === undefined
      ? {}
      : { heldForContinuation: () => inner.heldForContinuation!() }),
  }
}

/**
 * An asker that sends an executor at most one teardown at a time. While a request is still
 * running, every later ask returns that same request instead of sending another beside it.
 *
 * A settlement's own teardown has a short acknowledgement window, and a request that misses it
 * keeps running. Without this, the first settlement retry sent a second teardown next to the
 * first. An executor that does not deduplicate internally, such as one that re-issues its
 * cancels, then ran two teardowns at once. `onRequest` runs once for each request actually sent.
 */
export function singleFlightTeardown<Out>(
  executor: Executor<Out>,
  onRequest: () => void,
): (grace: number | 'brutalKill' | 'infinity') => Promise<TeardownAnswer> {
  let inFlight: Promise<TeardownAnswer> | undefined
  return (grace) => {
    if (inFlight !== undefined) return inFlight
    onRequest()
    let request: Promise<TeardownAnswer>
    try {
      request = Promise.resolve(executor.teardown(grace))
    } catch (error) {
      request = Promise.reject(error)
    }
    inFlight = request
    const settle = (): void => {
      if (inFlight === request) inFlight = undefined
    }
    request.then(settle, settle)
    return request
  }
}
