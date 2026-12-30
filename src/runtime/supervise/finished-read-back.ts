import { runtimeLimitMs, setLimitTimeout } from '../runtime-limits'
import { runAbortable } from './abortable'
import { errMessage } from './error-message'
import type { Executor } from './types'

/**
 * What a deadline does to a child recovered from a provider execution it had already dispatched.
 *
 * The provider keeps working while the coordinator is down, so its finished result can outlive the
 * deadline that would stop the child. Aborting there discards paid work. Instead the deadline asks
 * the provider once whether that exact execution ended by itself. If it did, the child's ordinary
 * recovery reads the result back, inside `finished-result-read-seconds`, and no new turn may
 * start. If it still runs or was stopped, the deadline stops the child as it would any other.
 * A cancellation is never held.
 */
export class FinishedReadBack {
  private reason: unknown
  private asked: Promise<void> | undefined
  /** Why a finished result may still be at the provider, unread; absent when it is known not to. */
  private unread: string | undefined
  private clearLimit: (() => void) | undefined

  constructor(
    private readonly controller: AbortController,
    private readonly executor: () => Pick<Executor<unknown>, 'executionEnded'>,
  ) {}

  /** The provider's answer once a deadline asked for it; the controller then holds the decision. */
  get decided(): Promise<void> | undefined {
    return this.asked
  }

  /** Enforce a deadline. Asks once: a later deadline neither asks again nor extends the read. */
  enforce(reason: unknown): void {
    const { controller } = this
    if (this.asked !== undefined || controller.signal.aborted) return
    this.reason = reason
    this.clearLimit = setLimitTimeout(
      () => controller.abort(reason),
      runtimeLimitMs('finished-result-read-seconds'),
    )
    // The executor is built after its deadline is armed, so ask on the next microtask.
    this.asked = Promise.resolve().then(async () => {
      try {
        const executor = this.executor()
        if (executor.executionEnded === undefined)
          throw new Error('its executor cannot ask whether the execution ended')
        const ended = await runAbortable(
          () => executor.executionEnded!(controller.signal),
          controller.signal,
          'the provider did not answer in time',
        )
        if (ended) this.unread = 'the provider reports that the execution ended'
        else controller.abort(reason)
      } catch (error) {
        this.unread = errMessage(error)
        controller.abort(reason)
      }
    })
  }

  /** The deadline allows reading one finished turn, never starting another. */
  refuseNewTurn(): void {
    if (this.asked !== undefined) this.controller.abort(this.reason)
  }

  /** The child settled: its limit must not outlive it. */
  close(): void {
    this.clearLimit?.()
  }

  /** What the settlement says when the deadline ended this child without its result. */
  describe(error: unknown): string | undefined {
    if (this.unread === undefined) return undefined
    const failure = errMessage(error)
    const reason = String(this.reason)
    const detail = [this.unread, ...(failure.startsWith(reason) ? [] : [failure])].join('; ')
    return `${reason}; the provider may hold a finished result that was not read back: ${detail}`
  }
}
