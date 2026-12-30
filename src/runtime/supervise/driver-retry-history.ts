import type { DriverAttemptRecord, DriverAttemptStop } from './driver-attempt-evidence'
import type { SpentKeyRefusal } from './retained-executor'
import type { SpawnEvent } from './types'
import { RATE_LIMIT_SIGNALS } from './upstream-unavailable'

export interface DriverRetryHistory {
  readonly counts: ReadonlyMap<string, number>
  readonly lastAttempt?: DriverAttemptRecord
  readonly stopped?: {
    /** The allowance an operator reopen renews; absent when the process died before it was charged. */
    readonly cause?: string
    readonly error: string
    readonly stop: DriverAttemptStop
    /** The confirmed spent create key this driver ended on, which every later process honors. */
    readonly refusal?: SpentKeyRefusal
  }
}

/** Older records lack an explicit cause. Reconstruct the same capacity grouping as the live loop. */
function recordedCause(record: DriverAttemptRecord, error: string): string {
  if (record.cause !== undefined) return record.cause
  const signal = record.unavailableSignal?.toLowerCase()
  if (record.classification === 'unavailable' && signal !== undefined) {
    return RATE_LIMIT_SIGNALS.has(signal) ? 'rate-limit' : signal
  }
  return record.failure?.code ?? error
}

/** Rebuild this node's allowances from its journal. Only a recorded operator reopen grants
 * another allowance, and only for the cause that stopped the node. */
export function driverRetryHistory(
  events: readonly SpawnEvent[],
  nodeId: string,
): DriverRetryHistory {
  const counts = new Map<string, number>()
  const reopens = new Set<string>()
  let lastAttempt: DriverAttemptRecord | undefined
  let stopped: DriverRetryHistory['stopped']
  for (const event of events) {
    if (event.id !== nodeId) continue
    if (event.kind === 'reopened') {
      if (!event.operator || !event.operationId || reopens.has(event.operationId)) continue
      reopens.add(event.operationId)
      if (stopped?.cause !== undefined) counts.delete(stopped.cause)
      stopped = undefined
    }
    if (event.kind === 'execution-abandoned' && event.final !== undefined) {
      const { stop, refusal } = event.final
      stopped = { error: refusal.error, stop, refusal }
    }
    if (event.kind !== 'driver-attempt') continue
    const record = event.record
    if (record.error !== undefined || (record.stop !== 'aborted' && record.stop !== 'deadline')) {
      lastAttempt = record
    }
    if (record.error === undefined) continue
    const cause = recordedCause(record, record.error)
    counts.set(cause, (counts.get(cause) ?? 0) + 1)
    if (
      record.causeFailures !== undefined &&
      (record.stop === 'repeated-failure' || record.stop === 'pending-unresolved')
    ) {
      stopped = { ...stopped, cause, error: record.error, stop: record.stop }
    }
  }
  return { counts, lastAttempt, stopped }
}
