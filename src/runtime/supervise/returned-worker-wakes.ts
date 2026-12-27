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

interface WaitingWorker {
  takeTurn(): void
  report(refusal: object, nextAttemptAt: number): void
}

interface ProviderQueue {
  readonly workers: Set<WaitingWorker>
  active?: WaitingWorker
  lastRefused?: WaitingWorker
  clearTimer?: () => void
  refusals: number
  nextAttemptAt: number
  refusal?: object
}

/** Each elected worker tries its own host. Choose at the end of the shared cooldown so another
 * worker arriving during the wait can try before the only worker that has already been refused. */
function offerNext(queue: ProviderQueue): void {
  if (queue.active || queue.clearTimer || !queue.workers.size) return
  const remaining = queue.nextAttemptAt - Date.now()
  if (remaining > 0) {
    queue.clearTimer = armDeadlineTimer(
      remaining,
      () => {
        queue.clearTimer = undefined
        offerNext(queue)
      },
      true,
    )
    return
  }
  const previous = queue.lastRefused
  if (previous && queue.workers.size > 1 && queue.workers.values().next().value === previous) {
    queue.workers.delete(previous)
    queue.workers.add(previous)
  }
  const worker = queue.workers.values().next().value!
  queue.active = worker
  worker.takeTurn()
}

/** The scopes of one supervisor run share this queue. A refusal moves the worker to the back.
 * Cancellation preserves the provider's retry time and joins any in-flight request before handover. */
export class ReturnedWorkerWakes {
  private readonly providers = new Map<string, ProviderQueue>()

  async resume(
    provider: string,
    resume: (signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
    deadlineMs: number | undefined,
    capacityWindowMs: number | undefined,
    report: (refusal: object, nextAttemptAt: number, waitDeadlineAt: number) => void,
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
    const nextTurn = () =>
      new Promise<void>((resolve) => {
        takeTurn = resolve
      })
    let turn = nextTurn()
    const worker = {
      takeTurn: () => takeTurn(),
      report(refusal: object, nextAttemptAt: number) {
        if (!Number.isFinite(end)) {
          end = Date.now() + (capacityWindowMs ?? CAPACITY_RETRY_WINDOW_MS)
          arm()
        }
        report(refusal, nextAttemptAt, end)
      },
    }
    queue.workers.add(worker)
    try {
      if (queue.refusal) worker.report(queue.refusal, queue.nextAttemptAt)
      for (;;) {
        offerNext(queue)
        await runAbortable(() => turn, bound, 'waiting for a returned worker to wake')
        if (Date.now() >= end)
          throw queue.refusal ?? new Error('returned worker wake deadline reached')
        bound.throwIfAborted()
        try {
          await resume(bound)
        } catch (cause) {
          const refusal = placementRefusal(cause) ?? causeChain(cause).find(sandboxHasNoRoom)
          // A cancelled request can still receive real retry advice. An abort carrying the
          // previous refusal is only that old answer, and must not increase the cooldown.
          if (!refusal || (bound.aborted && causeChain(bound.reason).includes(refusal))) throw cause
          const { retryAfterMs, retryUntil } = providerRetryAdvice(cause)
          queue.refusal = refusal
          queue.nextAttemptAt = Math.max(
            Date.now() + Math.max(cappedDoublingMs(++queue.refusals, 1_000, 300_000), retryAfterMs),
            retryUntil,
          )
          for (const waiting of queue.workers) waiting.report(refusal, queue.nextAttemptAt)
          queue.workers.delete(worker)
          queue.workers.add(worker)
          queue.lastRefused = worker
          queue.active = undefined
          turn = nextTurn()
          continue
        }
        queue.refusals = 0
        queue.nextAttemptAt = 0
        queue.refusal = undefined
        queue.lastRefused = undefined
        bound.throwIfAborted()
        return
      }
    } catch (cause) {
      if (expiry.signal.aborted && queue.refusal) throw queue.refusal
      throw cause
    } finally {
      clearDeadline?.()
      queue.workers.delete(worker)
      if (queue.active === worker) queue.active = undefined
      if (queue.lastRefused === worker) queue.lastRefused = undefined
      if (queue.workers.size > 0) offerNext(queue)
      else {
        queue.clearTimer?.()
        queue.clearTimer = undefined
        if (queue.nextAttemptAt <= Date.now()) this.providers.delete(provider)
      }
    }
  }
}
