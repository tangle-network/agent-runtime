import { loadSpawnForest } from '../../durable/spawn-journal/spawn-forest'
import { runtimeLimitMs, setLimitTimeout } from '../runtime-limits'
import { runAbortable } from './abortable'
import { errMessage } from './error-message'
import type { Executor, NodeId, SpawnJournal } from './types'

/**
 * What a deadline does to a child recovered from a provider execution it had already dispatched.
 *
 * The provider keeps working while the coordinator is down, so its finished result can outlive the
 * deadline that would stop the child. Aborting there discards paid work. Instead the deadline asks
 * the provider once whether that exact execution ended by itself. If it did, the child's ordinary
 * recovery reads the result back, inside `finished-result-read-seconds`, and no new turn may
 * start. If it still runs or was stopped, the deadline stops the child as it would any other.
 * A cancellation is never held: it stops the child before the deadline and during the read.
 */
export class FinishedReadBack {
  private reason: unknown
  private asked: Promise<void> | undefined
  /** Why a finished result may still be at the provider, unread; absent when it is known not to. */
  private unread: string | undefined
  private release: (() => void) | undefined

  constructor(
    private readonly controller: AbortController,
    private readonly executor: () => Pick<Executor<unknown>, 'executionEnded'>,
    /** The run's cancellation: a scope signal that a deadline aborted cannot carry it any more. */
    private readonly cancelled: AbortSignal | undefined,
  ) {}

  /** The provider's answer once a deadline asked for it; the controller then holds the decision. */
  get decided(): Promise<void> | undefined {
    return this.asked
  }

  /** Enforce a deadline. Asks once: a later deadline neither asks again nor extends the read. */
  enforce(reason: unknown): void {
    const { controller, cancelled } = this
    if (this.asked !== undefined || controller.signal.aborted) return
    const cancel = () => controller.abort(cancelled?.reason)
    if (cancelled?.aborted) {
      cancel()
      return
    }
    this.reason = reason
    cancelled?.addEventListener('abort', cancel, { once: true })
    const clearLimit = setLimitTimeout(
      () => controller.abort(reason),
      runtimeLimitMs('finished-result-read-seconds'),
    )
    this.release = () => {
      clearLimit()
      cancelled?.removeEventListener('abort', cancel)
    }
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

  /** The child settled: what the read armed must not outlive it. */
  close(): void {
    this.release?.()
  }

  /** What the settlement says when the deadline ended this child without its result. */
  describe(error: unknown): string | undefined {
    return this.unread === undefined ? undefined : unreadResult(this.reason, this.unread, error)
  }
}

function unreadResult(reason: unknown, unread: string, error: unknown): string {
  const failure = errMessage(error)
  const detail = [unread, ...(failure.startsWith(String(reason)) ? [] : [failure])].join('; ')
  return `${String(reason)}; the provider may hold a finished result that was not read back: ${detail}`
}

/**
 * What a settlement says when a deadline stopped a manager, a worker with a driver of its own or
 * the root before anyone read back a turn that an earlier process had sent. Nobody asks the
 * provider there (agent-runtime#3311), so only the journal can tell: this names each node in the
 * tree of `root` whose last turn from before `resumedAtMs` has no recorded end. A node that
 * settled since then has said so itself. `undefined` when there is none.
 */
export async function describeUnreadTurns(
  journal: SpawnJournal,
  root: NodeId,
  resumedAtMs: number,
  reason: unknown,
  error: unknown = reason,
): Promise<string | undefined> {
  // A journal that cannot be read must not replace the deadline as the reason.
  const forest = await loadSpawnForest(journal, root).catch(() => undefined)
  const events = (forest?.events ?? []).map(({ event }) => event)
  const settled = new Set<NodeId>()
  const unread = new Map<NodeId, string>()
  for (const event of events) {
    const resumed = Date.parse(event.at) >= resumedAtMs
    if (event.kind === 'settled' || event.kind === 'cancelled') settled.add(event.id)
    else if (event.kind === 'reconciled' && resumed) settled.add(event.id)
    else if (event.kind === 'execution-result' || event.kind === 'execution-abandoned')
      unread.delete(event.id)
    else if (event.kind === 'execution-admitted' && event.admission.phase !== 'intent') {
      const { admission } = event
      const executionId =
        admission.phase === 'dispatched' ? admission.controlRef.executionId : admission.executionId
      if (!resumed) unread.set(event.id, executionId)
      else if (unread.get(event.id) !== executionId) unread.delete(event.id)
    }
  }
  const nodes = [...unread.keys()].filter((id) => !settled.has(id))
  if (nodes.length === 0) return undefined
  const more = nodes.length > 5 ? ` and ${nodes.length - 5} more` : ''
  const named = `${nodes.slice(0, 5).join(', ')}${more}`
  return unreadResult(reason, `no result is recorded for the last turn of ${named}`, error)
}
