import { sleep } from '../util'
import { runAbortable } from './abortable'
import { armDeadlineTimer } from './deadline'
import { causeChain, sandboxHasNoRoom } from './error-message'
import { CAPACITY_RETRY_WINDOW_MS, providerRetryAdvice } from './host-restart'
import { cappedDoublingMs, placementRefusal } from './upstream-unavailable'

const wakeQueue = Symbol('returned worker wakes')
type ScopeSeams = Readonly<Record<string, unknown>> & { readonly [wakeQueue]?: ReturnedWorkerWakes }

export function returnedWorkerWakesFrom(seams: ScopeSeams): ReturnedWorkerWakes | undefined {
  return seams[wakeQueue]
}

export function bindReturnedWorkerWakes(
  seams: ScopeSeams,
  depth: number,
): { wakes: ReturnedWorkerWakes; seams: ScopeSeams } {
  const inherited = depth > 0 ? returnedWorkerWakesFrom(seams) : undefined
  const wakes = inherited instanceof ReturnedWorkerWakes ? inherited : new ReturnedWorkerWakes()
  return { wakes, seams: { ...seams, [wakeQueue]: wakes } }
}

type Report = (refusal: object, nextAttemptAt: number) => void

interface WaitingWorker {
  takeTurn(): void
  report: Report
}

interface ProviderQueue {
  readonly workers: Set<WaitingWorker>
  refusals: number
  nextAttemptAt: number
  refusal?: object
}

/** The scopes of one supervisor run share this queue. A provider's next worker wakes its own
 * exact box only after the preceding worker leaves the queue. A cancellation keeps the provider's
 * promised retry time and never hands over a request that is still in flight. */
export class ReturnedWorkerWakes {
  private readonly providers = new Map<string, ProviderQueue>()

  async resume(
    provider: string,
    resume: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    deadlineMs: number | undefined,
    capacityWindowMs: number | undefined,
    report: Report,
  ): Promise<void> {
    signal.throwIfAborted()
    const prior = this.providers.get(provider)
    // An empty queue retains an unexpired Retry-After. It needs no detached timer when its run dies.
    const queue: ProviderQueue =
      prior && (prior.workers.size > 0 || prior.nextAttemptAt > Date.now())
        ? prior
        : { workers: new Set(), refusals: 0, nextAttemptAt: 0 }
    this.providers.set(provider, queue)
    const expiry = new AbortController()
    const bound = AbortSignal.any([signal, expiry.signal])
    let end = deadlineMs !== undefined && deadlineMs > 0 ? deadlineMs : Infinity
    let clearDeadline: (() => void) | undefined
    const arm = () => {
      clearDeadline = armDeadlineTimer(end - Date.now(), () => expiry.abort(queue.refusal))
    }
    if (Number.isFinite(end)) arm()
    let takeTurn!: () => void
    const turn = new Promise<void>((resolve) => {
      takeTurn = resolve
    })
    const worker = {
      takeTurn,
      report(refusal: object, nextAttemptAt: number) {
        if (!Number.isFinite(end)) {
          end = Date.now() + (capacityWindowMs ?? CAPACITY_RETRY_WINDOW_MS)
          arm()
        }
        report(refusal, Math.min(end, nextAttemptAt))
      },
    }
    queue.workers.add(worker)
    try {
      if (queue.refusal) worker.report(queue.refusal, queue.nextAttemptAt)
      if (queue.workers.size === 1) takeTurn()
      await runAbortable(() => turn, bound, 'waiting for a returned worker to wake')
      for (;;) {
        if (queue.nextAttemptAt > Date.now()) await sleep(queue.nextAttemptAt - Date.now(), bound)
        if (Date.now() >= end) throw queue.refusal ?? new Error('returned worker wake deadline reached')
        bound.throwIfAborted()
        try {
          await resume(bound)
        } catch (cause) {
          if (bound.aborted) throw cause
          const refusal = placementRefusal(cause) ?? causeChain(cause).find(sandboxHasNoRoom)
          if (!refusal) throw cause
          const { retryAfterMs, retryUntil } = providerRetryAdvice(cause)
          queue.refusal = refusal
          queue.nextAttemptAt = Math.max(
            Date.now() + Math.max(cappedDoublingMs(++queue.refusals, 1_000, 300_000), retryAfterMs),
            retryUntil,
          )
          for (const waiting of queue.workers) waiting.report(refusal, queue.nextAttemptAt)
          continue
        }
        queue.refusals = 0
        queue.nextAttemptAt = 0
        queue.refusal = undefined
        bound.throwIfAborted()
        return
      }
    } catch (cause) {
      if (expiry.signal.aborted && queue.refusal) throw queue.refusal
      throw cause
    } finally {
      clearDeadline?.()
      const first = queue.workers.values().next().value
      queue.workers.delete(worker)
      if (first === worker) queue.workers.values().next().value?.takeTurn()
      if (queue.workers.size === 0 && queue.nextAttemptAt <= Date.now()) this.providers.delete(provider)
    }
  }
}
