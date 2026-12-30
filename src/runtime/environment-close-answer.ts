import { recordValue } from '../record-value'

/** The phrase a teardown detail carries when an agent may outlive what was released. */
export const NATIVE_STOP_UNCONFIRMED = 'it may still be running'

/**
 * Why a provider's answer to `environment.destroy()` leaves the environment unproven, or undefined
 * when it proves the environment gone.
 *
 * `destroy()` first answered nothing, and nothing still means gone. A provider that closed the
 * environment without proof that every agent in it stopped names those runs in
 * `agentMayStillBeRunning`. Published providers and Runtime are released apart, so the answer is
 * read here by shape, and an answer Runtime does not know proves nothing.
 */
export function unprovenClose(answer: unknown): string | undefined {
  if (answer === undefined || answer === null) return undefined
  const runs = recordValue(answer)?.agentMayStillBeRunning
  if (!Array.isArray(runs))
    return `the provider answered the close with something Runtime does not know, so its agent is unconfirmed; ${NATIVE_STOP_UNCONFIRMED}`
  if (runs.length === 0) return undefined
  const ids = runs.map((run) => {
    const runId = recordValue(run)?.runId
    return typeof runId === 'string' ? runId : 'unnamed run'
  })
  return `the provider closed the environment without proof that its agent stopped (${ids.join(', ')}); ${NATIVE_STOP_UNCONFIRMED}`
}

/** Thrown where a close can only succeed or fail: the environment answered, its agent is unproven. */
export class UnprovenCloseError extends Error {
  override readonly name = 'UnprovenCloseError'
}

/** For callers whose own contract has no third answer. */
export function assertProvenClose(answer: unknown): void {
  const reason = unprovenClose(answer)
  if (reason !== undefined) throw new UnprovenCloseError(reason)
}
