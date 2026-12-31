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

/** Thrown for a close that answered: the environment is closed, its agent is unproven. */
export class UnprovenCloseError extends Error {
  override readonly name = 'UnprovenCloseError'
}

/** What names an environment. A lookup builds a new object for the same one. */
type EnvironmentName = { readonly provider: string; readonly id: string }

/**
 * The environments whose last word was "an agent may still be running". The run's journal is the
 * source: `restoreUnprovenClose` puts back what an earlier process recorded there. That an
 * environment can no longer be found does not prove that its agent stopped, and a provider that
 * builds the environment again from its id no longer knows which runs were in it, so it answers
 * nothing. Neither clears the entry; only an answer that says no run is left does.
 */
const unprovenCloses = new Map<string, { readonly reason: string; readonly since: number }>()
const nameKey = ({ provider, id }: EnvironmentName): string => `${provider}\0${id}`

/** Why this environment's agent is still unproven after an earlier close, or undefined. */
export function unprovenCloseOf(environment: EnvironmentName): string | undefined {
  return unprovenCloses.get(nameKey(environment))?.reason
}

/** Take over what an earlier process recorded. What this process learnt since stands. */
export function restoreUnprovenClose(
  environment: EnvironmentName,
  reason: string,
  since: number,
): void {
  const key = nameKey(environment)
  if (!unprovenCloses.has(key)) unprovenCloses.set(key, { reason, since })
}

/** How long an agent gets to stop after its first unproven close: a run's end asks again at once. */
const UNPROVEN_STOP_GRACE_MS = 15_000

/** Whether the first unproven close is old enough that one more unproven answer is the last word. */
export function unprovenCloseIsFinal(environment: EnvironmentName): boolean {
  const since = unprovenCloses.get(nameKey(environment))?.since
  return since !== undefined && Date.now() - since >= UNPROVEN_STOP_GRACE_MS
}

/** Before a missing environment is read as gone: its last close must not have left an agent unproven. */
export function assertNoUnprovenClose(environment: EnvironmentName): void {
  const reason = unprovenCloseOf(environment)
  if (reason !== undefined) throw new UnprovenCloseError(reason)
}

/** Take a provider's answer to one close. It returns when the environment and its agents are gone. */
export function assertProvenClose(environment: EnvironmentName, answer: unknown): void {
  const reason = unprovenClose(answer)
  const key = nameKey(environment)
  if (reason !== undefined)
    unprovenCloses.set(key, { reason, since: unprovenCloses.get(key)?.since ?? Date.now() })
  else if (answer !== undefined && answer !== null) unprovenCloses.delete(key)
  assertNoUnprovenClose(environment)
}
