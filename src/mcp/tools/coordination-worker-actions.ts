import type { BusRecord } from '../../runtime/supervise/event-bus'
import type { CoordinationEvent } from './coordination-events'
import type { DownMessageEvent } from './coordination-messages'

/** Whether a message reached its worker, will reach it, or may have. */
export const messageActed = (
  down: Pick<DownMessageEvent, 'delivered' | 'held' | 'outcome'>,
): boolean => down.delivered || down.held === true || down.outcome === 'runtime-error'

/**
 * What was done to each worker after it was spawned: every message sent to it or held for it and
 * every cancel, whoever asked and through whichever door. An operator who decided before one of
 * them decided on another worker, so a worker's revision covers them all.
 *
 * Whoever acts records it in the same step as the effect, before any write. Messages, and cancels
 * that carry an operation id, come back from the journal after a restart. Another cancel needs no
 * row: its worker has ended by then, or the cancel was lost with the process and the worker runs as
 * it did before.
 */
export function createWorkerActions(prior: ReadonlyArray<BusRecord<CoordinationEvent>> = []) {
  const byWorker = new Map<string, Set<string>>()
  const record = (workerId: string, actionId: string): void => {
    const known = byWorker.get(workerId)
    if (known === undefined) byWorker.set(workerId, new Set([actionId]))
    else known.add(actionId)
  }
  // An attempt whose outcome was never recorded may have reached the worker.
  const attempts = new Map<string, string>()
  const cancels = new Map<string, string>()
  for (const { event } of prior) {
    if (event.type === 'delivery-attempt')
      attempts.set(event.attempt.receiptId, event.attempt.toWorker)
    else if (event.type === 'steer' || event.type === 'answer') {
      const { down } = event
      if (attempts.delete(down.receiptId) && messageActed(down))
        record(down.toWorker, down.receiptId)
    } else if (event.type === 'operation' && event.operation.kind === 'cancel') {
      const { operationId, workerId, state } = event.operation
      if (state === 'refused') cancels.delete(operationId)
      else cancels.set(operationId, workerId)
    }
  }
  for (const [actionId, workerId] of [...attempts, ...cancels]) record(workerId, actionId)
  return {
    record,
    /** This worker's actions. Sorted, because a journal can order concurrent ones differently. */
    of: (workerId: string): string[] => [...(byWorker.get(workerId) ?? [])].sort(),
  }
}

export type WorkerActions = ReturnType<typeof createWorkerActions>
