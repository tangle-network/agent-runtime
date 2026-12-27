import type { EventBus } from '../../runtime/supervise/event-bus'
import { type WorkerReach, workerReachListeners } from '../../runtime/supervise/machine-wait'
import { canonicalFindingEvent } from './coordination-analysts'
import type { CoordinationToolsOptions } from './coordination-contracts'
import type { createDownMessages } from './coordination-down-messages'
import type { CoordinationEvent } from './coordination-events'
import { machineWaitReport } from './coordination-worker-observation'

/**
 * Tell a manager, without being asked, that a worker was refused a machine, and once more when that
 * worker starts. Whatever was held for a worker is sent as soon as it can receive it.
 */
export function tellWorkerReach({
  opts,
  bus,
  messages,
  lifetime,
}: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly messages: ReturnType<typeof createDownMessages>
  readonly lifetime: AbortSignal | undefined
}): void {
  const listeners = workerReachListeners.get(opts.scope)
  if (listeners === undefined || lifetime?.aborted) return
  const onReach = (reach: WorkerReach): void => {
    void tell(reach).catch(() => undefined)
  }
  const tell = async ({ id, state, wait }: WorkerReach): Promise<void> => {
    const received = state === 'reachable' ? await messages.deliverHeld(id) : 0
    if (wait === undefined || wait.refusals === 0) return
    const since = new Date(wait.since).toISOString()
    const report = machineWaitReport(wait)
    const refused = wait.refusals === 1 ? 'once' : `${wait.refusals} times`
    await bus.publish({
      type: 'finding',
      finding: canonicalFindingEvent({
        fromWorker: id,
        analyst: 'machine',
        findings:
          state === 'refused'
            ? {
                state: 'waiting-for-machine',
                ...report.waitingForMachine,
                note: report.waitNote,
              }
            : {
                state: 'started',
                since,
                refusals: wait.refusals,
                note:
                  `This worker has its machine now and has started. It waited since ${since} and was refused ${refused}.` +
                  (received === 0
                    ? ''
                    : ` It received ${received === 1 ? 'the message' : `the ${received} messages`} held for it.`),
              },
      }),
    })
  }
  listeners.add(onReach)
  lifetime?.addEventListener('abort', () => listeners.delete(onReach), { once: true })
}
