/**
 * Whether a worker has a machine to run on yet, and who hears when that changes.
 *
 * A provider that has no room refuses the create, and the execution waits and asks again. The
 * worker's node was `running` and steerable through that whole wait, so its lead read a worker at
 * work and gave up on it an hour later without knowing why it said nothing. The source that places
 * the worker now reports the wait here; the lead's view, its steers and its next wake read it.
 */

import { defaultRedactor } from '../../redact'
import { errMessage } from './error-message'
import { isLiveNodeStatus } from './node-status'
import type { MachineWait } from './progress'
import type { LiveChild } from './scope-contract'
import type { NodeId } from './types'

/** What the source that places an execution on a machine says about it. */
export type MachineReport =
  | { readonly state: 'acquiring' }
  /** The provider refused capacity. For a returned worker, the retry time is shared and the deadline is its own. */
  | {
      readonly state: 'refused'
      readonly refusal: object
      readonly nextAttemptAt: number
      readonly waitDeadlineAt?: number
    }
  /** The execution runs: on its machine, or in a process that needs none. */
  | { readonly state: 'ready' }

/** A worker whose reachability changed: refused its first machine, or able to receive messages. */
export interface WorkerReach {
  readonly id: NodeId
  readonly state: 'refused' | 'reachable'
  /** The wait so far, or the one that just ended. Absent for a worker that never waited. */
  readonly wait?: MachineWait
}

/** Each scope's listeners for its own workers' reachability. */
export const workerReachListeners = new WeakMap<object, Set<(reach: WorkerReach) => void>>()

/** Drives whose every execution runs on a machine its provider places. */
export const machineBoundDrives = new WeakSet<object>()

/** The wait a live child keeps, with the refusal it last counted. */
export interface LiveMachineWait extends MachineWait {
  readonly refusal?: object
}

/** The public reading of a wait, without the provider's error object. */
export function machineWaitOf(wait: LiveMachineWait): MachineWait {
  const { refusal: _refusal, ...read } = wait
  return Object.freeze(read)
}

const REASON_CHARS = 300

function refusalReason(refusal: object): string {
  const text = errMessage(refusal)
  const shown = defaultRedactor({ text }) as { text?: unknown }
  return String(shown.text ?? '').slice(0, REASON_CHARS)
}

/** Fold one report into the child it is about and tell the scope's listeners what changed. */
export function applyMachineReport(
  live: LiveChild,
  report: MachineReport,
  now: number,
  tell: (reach: WorkerReach) => void,
): void {
  if (!isLiveNodeStatus(live.status) || live.executorDone) return
  if (report.state === 'ready') {
    const waited = live.machineWait
    live.machineWait = undefined
    if (waited !== undefined && live.status === 'acquiring') live.status = 'running'
    tell({
      id: live.id,
      state: 'reachable',
      ...(waited === undefined ? {} : { wait: machineWaitOf(waited) }),
    })
    return
  }
  const prior: LiveMachineWait = live.machineWait ?? { since: now, refusals: 0 }
  if (live.status === 'running') live.status = 'acquiring'
  if (report.state === 'acquiring') {
    live.machineWait = prior
    return
  }
  // One refusal is waited on twice when the attempt it ended hands the wait to the driver loop.
  const counted = prior.refusal === report.refusal
  live.machineWait = {
    since: prior.since,
    refusals: prior.refusals + (counted ? 0 : 1),
    reason: refusalReason(report.refusal),
    nextAttemptAt: report.nextAttemptAt,
    ...(report.waitDeadlineAt === undefined ? {} : { waitDeadlineAt: report.waitDeadlineAt }),
    refusal: report.refusal,
  }
  if (prior.refusals === 0)
    tell({ id: live.id, state: 'refused', wait: machineWaitOf(live.machineWait) })
}
