/**
 * How a manager waits: it ends its turn, and Runtime wakes it.
 *
 * A manager with nothing to do until its workers report back used to stay in its turn and call a
 * bounded wait tool again and again. Every call that came back empty was a full model turn that
 * re-read the whole cached context. 18 of 88 model
 * turns did nothing but wait.
 *
 * Now ending a turn is waiting, not completion. Only an accepted `submit_result`, or a turn that
 * ends with no open work, ends a manager's turn loop; a manager with a check is then sent back
 * by its continuation until a bound ends the run. When a turn ends with open work, Runtime
 * blocks on the coordination bus with no model turn, and starts the next turn when something
 * happens: a worker settled, a finding arrived, the lead sent a message or an answer, a tool call
 * that outlived its response fence finished, or the deadline warning came due. Everything that
 * arrived within the debounce rides one input. A heartbeat wakes a manager that heard nothing, so
 * it can reconsider.
 */

import type { ManagerWake } from '../../mcp/tools/coordination-events'

/** How Runtime wakes a manager that ended its turn with work open. */
export interface ManagerWakePolicy {
  /** Wake with no event after this long, so a waiting manager can reconsider. Default 15 min. */
  readonly heartbeatMs?: number
  /** After the first event, wait this long for more and deliver them together. Default 2 s. */
  readonly debounceMs?: number
  /** Wake once this long before the deadline and ask for the best result now. Default 15 min. */
  readonly deadlineWarningMs?: number
}

/** How long a waiting manager hears nothing before Runtime wakes it to reconsider: 15 min. */
const DEFAULT_WAKE_HEARTBEAT_MS = 15 * 60_000
/** How long a wake waits for more events after its first, while other workers still run: 2 s. */
const DEFAULT_WAKE_DEBOUNCE_MS = 2_000
/** How long before its deadline a manager is woken once to submit its best result: 15 min. */
export const DEFAULT_DEADLINE_WARNING_MS = 15 * 60_000

/** The instruction every manager receives about waiting. */
const WAIT_BY_ENDING_TURN =
  'When you are waiting for workers, end your turn. You will be woken with what happened: a ' +
  'worker settled, a finding, a message or answer from your lead, or the deadline approaching.'

interface ResolvedWakePolicy {
  readonly heartbeatMs: number
  readonly debounceMs: number
  readonly deadlineWarningMs: number
}

export function resolveWakePolicy(policy: ManagerWakePolicy | undefined): ResolvedWakePolicy {
  const pick = (value: number | undefined, fallback: number, name: string): number => {
    const resolved = value ?? fallback
    if (!Number.isSafeInteger(resolved) || resolved < 0) {
      throw new TypeError(`wake.${name} must be a nonnegative safe integer of milliseconds`)
    }
    return resolved
  }
  return {
    heartbeatMs: pick(policy?.heartbeatMs, DEFAULT_WAKE_HEARTBEAT_MS, 'heartbeatMs'),
    debounceMs: pick(policy?.debounceMs, DEFAULT_WAKE_DEBOUNCE_MS, 'debounceMs'),
    deadlineWarningMs: pick(
      policy?.deadlineWarningMs,
      DEFAULT_DEADLINE_WARNING_MS,
      'deadlineWarningMs',
    ),
  }
}

/**
 * The deadline warning, at most once per manager: the epoch ms to wake at, or undefined. The lead
 * is at most a quarter of the manager's whole time to its deadline, so a short run is not warned
 * the moment it starts.
 */
export function deadlineWarningAt(
  deadlineMs: number,
  policy: ResolvedWakePolicy,
  warned: boolean,
  startedAtMs: number,
): number | undefined {
  if (warned || deadlineMs <= 0 || policy.deadlineWarningMs <= 0) return undefined
  const lead = Math.min(policy.deadlineWarningMs, Math.max(0, deadlineMs - startedAtMs) / 4)
  return deadlineMs - lead
}

/**
 * A wake brought up to date at dispatch. A retained turn starts only after the previous turn's
 * workspace capture, which took 25.8 minutes in test-retained-root-wake-20261014c; the wake
 * composed before that wait omitted the child that settled during it and still called it running.
 * `later` is what arrived since `earlier` was taken, or undefined when no work is open.
 */
export function refreshedWake(
  earlier: ManagerWake,
  later: ManagerWake | undefined,
  heldMs: number,
): ManagerWake {
  const events = [...earlier.events, ...(later?.events ?? [])]
  return {
    reason:
      earlier.reason === 'deadline' ? 'deadline' : events.length > 0 ? 'events' : earlier.reason,
    events,
    live: later?.live ?? [],
    freeSlots: later?.freeSlots ?? earlier.freeSlots,
    idleMs: earlier.idleMs + Math.max(0, heldMs),
  }
}

/** Which workers run, and which cannot yet: those work and read nothing until they can. */
export function workerStandingLines(
  live: ReadonlyArray<{
    readonly id?: unknown
    readonly label?: unknown
    readonly status?: unknown
  }>,
): string[] {
  const named = (worker: (typeof live)[number], standing?: string) => {
    const about = [worker.label, standing].filter((text) => text !== undefined).join(', ')
    return about === '' ? String(worker.id) : `${String(worker.id)} (${about})`
  }
  const waiting = live.filter((worker) =>
    ['pending', 'queued', 'acquiring'].includes(String(worker.status)),
  )
  const running = live.filter((worker) => !waiting.includes(worker))
  return [
    `Workers running: ${running.length === 0 ? 'none' : running.map((worker) => named(worker)).join('; ')}.`,
    ...(waiting.length === 0
      ? []
      : [
          `Workers not running yet: ${waiting
            .map((worker) =>
              named(
                worker,
                worker.status === 'acquiring' ? 'no machine yet' : 'waiting for a slot',
              ),
            )
            .join('; ')}.`,
        ]),
  ]
}

/** The input a woken manager's next turn receives. */
export function composeWakeInput(
  wake: ManagerWake,
  context: {
    readonly tools?: ReadonlyArray<string>
    readonly deadlineMs?: number
    readonly now: number
  },
): string {
  const span = (ms: number) =>
    ms < 120_000 ? `${Math.max(0, Math.round(ms / 1_000))} s` : `${Math.round(ms / 60_000)} min`
  const lines: string[] = []
  const waited = `You waited ${span(wake.idleMs)} without spending a turn.`
  if (wake.reason === 'deadline') {
    const left = context.deadlineMs === undefined ? undefined : context.deadlineMs - context.now
    lines.push(
      `The run's deadline is ${left === undefined ? 'near' : `in ${span(left)}`}. ${waited}`,
      context.tools?.includes('submit_result') === true
        ? 'Submit your best result now with submit_result. A run that reaches its deadline without an accepted result delivers nothing.'
        : 'Finish now with your best result.',
    )
  } else if (wake.reason === 'heartbeat') {
    lines.push(
      `Nothing reached your inbox. ${waited} Reconsider whether the running workers still serve the objective.`,
    )
  } else {
    lines.push(
      `${wake.events.length} event${wake.events.length === 1 ? '' : 's'} arrived. ${waited}`,
    )
  }
  if (wake.events.length > 0) {
    lines.push('', '## Events', '')
    for (const event of wake.events) lines.push(`- ${JSON.stringify(event)}`)
  }
  lines.push('', ...workerStandingLines(wake.live))
  if (wake.freeSlots !== null) lines.push(`Free worker slots: ${wake.freeSlots}.`)
  lines.push('', WAIT_BY_ENDING_TURN)
  return lines.join('\n')
}
