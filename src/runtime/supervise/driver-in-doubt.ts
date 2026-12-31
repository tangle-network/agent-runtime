import { isCredentialRefusal } from './credential-refusal'
import {
  classifyDriverFailure,
  DriverAttemptsExhaustedError,
  moneyRefusal,
} from './driver-attempt-evidence'
import { RetainedExecutionPendingError } from './retained-executor'
import type { SpawnEvent } from './types'

/**
 * Whether a manager that ended with `error` still owns work whose outcome its own tree does not
 * settle, so its node stays open for a later recovery instead of settling down.
 *
 * Intent alone does not keep a definitive admission refusal pending, nor does a last own turn that
 * committed a failed result (institutional-compiler-20261031c:s9). Any other admission, accepted
 * output, or unfinished child still needs its original recovery.
 */
export function driverWorkInDoubt(
  events: readonly SpawnEvent[],
  nodeId: string,
  error: unknown,
): boolean {
  const settled = new Set(
    events.flatMap((event) =>
      event.kind === 'settled' || event.kind === 'cancelled' ? [event.id] : [],
    ),
  )
  const refused = isTerminalAdmissionRefusal(error)
  const turns = events.filter(
    (event) =>
      event.id === nodeId &&
      (event.kind === 'execution-admitted' || event.kind === 'execution-result'),
  )
  const last = turns.at(-1)
  const evidence =
    last?.kind === 'execution-result' && last.outcome?.success === false
      ? events.filter((event) => !turns.includes(event))
      : events
  return evidence.some(
    (event) =>
      (event.kind === 'execution-admitted' &&
        (event.admission.phase === 'dispatched' ||
          (event.id === nodeId && (event.admission.phase !== 'intent' || !refused)))) ||
      event.kind === 'execution-result' ||
      (event.kind === 'spawned' && event.parent !== undefined && !settled.has(event.id)),
  )
}

/** Positive pre-dispatch refusal evidence, or a same-failure streak that ended the retry loop; a
 *  missing dispatch record proves nothing by itself. */
function isTerminalAdmissionRefusal(error: unknown): boolean {
  if (
    error instanceof DriverAttemptsExhaustedError &&
    (error.stop === 'repeated-failure' ||
      (error.stop === 'budget-exhausted' && moneyRefusal(error.cause) !== undefined))
  )
    return true
  // The manager retry owner wraps its final failure once; no other wrapper establishes admission.
  const failure =
    error instanceof DriverAttemptsExhaustedError && error.stop === 'terminal-error'
      ? error.cause
      : error
  return (
    (isCredentialRefusal(failure) ||
      (failure instanceof RetainedExecutionPendingError &&
        failure.phase === 'admission' &&
        failure.pendingCause === 'request-rejected')) &&
    classifyDriverFailure(failure) === 'terminal'
  )
}
