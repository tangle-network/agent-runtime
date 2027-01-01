import type { EventBus } from '../../runtime/supervise/event-bus'
import { type WorkerReach, workerReachListeners } from '../../runtime/supervise/machine-wait'
import { scopeNodeReaders } from '../../runtime/supervise/scope-observation'
import { canonicalFindingEvent } from './coordination-analysts'
import type { CoordinationToolsOptions } from './coordination-contracts'
import type { createDownMessages } from './coordination-down-messages'
import type { CoordinationEvent } from './coordination-events'
import { admissionWaitReport } from './coordination-worker-observation'

/**
 * Tell a manager, without being asked, that a worker was refused a machine, and once more when that
 * worker starts. Tell it too when a worker's model seat closes and nothing shows that the worker
 * can go on in this run: a manager waited two hours beside two such workers (agent-runtime#3215).
 * Whatever was held for a worker is sent as soon as it can receive it.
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
  // A seat with no known reset is asked again every few minutes: one pause is told once.
  const toldPaused = new Set<string>()
  const tellSeatPaused = async (id: string): Promise<void> => {
    const node = scopeNodeReaders.get(opts.scope)?.read(id)
    const wait: Record<string, unknown> = node === undefined ? {} : admissionWaitReport(node)
    // One that goes on by itself in this run leaves its manager nothing to decide.
    if (wait.gate !== 'seat' || wait.willRunInThisRun === true || toldPaused.has(id)) return
    toldPaused.add(id)
    const { waitNote, ...facts } = wait
    await bus.publish({
      type: 'finding',
      finding: canonicalFindingEvent({
        fromWorker: id,
        analyst: 'machine',
        findings: {
          state: 'waiting-for-seat',
          ...facts,
          note:
            waitNote ??
            'This worker waits for its model seat and does no work until the seat reopens (resumeAt). ' +
              'You may keep waiting, cancel_worker it, or do the work yourself.',
        },
      }),
    })
  }
  const tell = async ({ id, state, wait }: WorkerReach): Promise<void> => {
    if (state === 'seat-paused') return await tellSeatPaused(id)
    if (state === 'reachable') toldPaused.delete(id)
    const received = state === 'reachable' ? await messages.deliverHeld(id) : 0
    if (wait === undefined || wait.refusals === 0) return
    const since = new Date(wait.since).toISOString()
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
                since,
                reason: wait.reason,
                nextAttemptAt:
                  wait.nextAttemptAt === undefined
                    ? undefined
                    : new Date(wait.nextAttemptAt).toISOString(),
                note:
                  'This worker has no machine: the provider refused it one. Runtime keeps asking and tells you when it starts. ' +
                  'It does no work until then. You may keep waiting, cancel_worker it, spawn one with smaller `resources`, or do the work yourself.',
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
