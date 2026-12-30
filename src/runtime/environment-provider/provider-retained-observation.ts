import { clearImmediate, setImmediate } from 'node:timers'
import type {
  AgentEnvironmentEvent,
  AgentSession,
  AgentTurnResult,
} from '@tangle-network/agent-interface/environment-provider'
import { sha256 } from '../../content-digest'
import { defaultRedactor } from '../../redact'
import {
  assertEventBinding,
  awaitAbortable,
  RetainedRunProviderContractError,
} from '../retained-run-binding'
import type { RetainedRunHandle } from '../retained-run-types'
import { runtimeLimitMs } from '../runtime-limits'
import { extractTransportEventIdentity } from '../sandbox-transport-events'
import { linkAbort } from '../supervise/abortable'
import { isCredentialCapacityRefusal } from '../supervise/credential-refusal'
import { armDeadlineTimer, armSilenceTimer } from '../supervise/deadline'
import { causeChain } from '../supervise/error-message'
import { turnFailureOf } from '../supervise/executor-outcome'
import { CAPACITY_RETRY_WINDOW_MS, hostRestartReconnect } from '../supervise/host-restart'
import type { RetainedExecutorContext } from '../supervise/retained-executor'
import { cappedDoublingMs } from '../supervise/upstream-unavailable'
import { isTerminalEnvironmentEvent } from './provider-event-projection'

const RETAINED_AWAITING_RESULT_AFTER_MS = 8 * 60_000

// Yield every batch and bound frames outside the exact result's recorded prefix.
const RETAINED_OBSERVATION_BATCH_EVENTS = 1_024

// The result and terminal frame may arrive on separate connections. The window opens when both
// the last frame and the exact result are in, so the native time before a finish frame never
// spends it and a terminal frame one read behind the result is still read.
const RETAINED_TAIL_FLOW_MS = 100

/** Runtime progress while awaiting the exact result; never a provider frame. */
export interface RetainedAwaitingResult {
  readonly awaitingResultSince: string
}

type FrameRead =
  | { kind: 'event'; value: IteratorResult<AgentEnvironmentEvent> }
  | { kind: 'exact-result' }
  | { kind: 'quiet' }
type DrainOutcome = 'stop' | 'interrupted' | 'replay-tail' | 'opening-timeout'
type ObservedPosition = Pick<
  RetainedExecutorContext,
  'observed' | 'onObserved' | 'deadlineMs' | 'onEvidence'
>

const streamFailure = (message: string) =>
  Object.assign(new Error(message), { name: 'RetainedStreamError' })

/**
 * Sandbox 1.0.855 and later end an exact event stream that dropped, or whose replay was refused,
 * with a `done` read from session status once the session has ended (`endedWithoutTerminalEvent`);
 * earlier versions rejoined the stream. The same mark ends a replay whose log announced an end
 * without a terminal frame. Runtime cannot tell the two apart, so it holds the `done` until the
 * exact result confirms it and reads the stream again meanwhile. A 404 on a replay inside the
 * SDK's rejoin (`replayUnavailable`) has no log left to read and ends the stream at once; the SDK
 * does not mark a 404 on a subscription's first request, so that `done` is held like the rest.
 */
const statusSettledEnd = (event: AgentEnvironmentEvent): boolean =>
  event.type === 'done' && event.data.endedWithoutTerminalEvent === true

// The SDK can report a timed-out request followed by a failed end even while the exact
// execution is running. A recorded error or usage sample still belongs to the worker.
function openingReadTimeout(event: AgentEnvironmentEvent): boolean {
  if (
    event.type !== 'error' ||
    event.data.code !== 'TIMEOUT' ||
    event.data.name !== 'TimeoutError' ||
    event.data.status !== 504 ||
    typeof event.data.timeoutMs !== 'number' ||
    event.usage !== undefined ||
    event.normalized !== undefined ||
    event.data.usage !== undefined
  )
    return false
  const { eventId, cursor, sequence } = extractTransportEventIdentity(event)
  return eventId === undefined && cursor === undefined && sequence === undefined
}

const statusEndFailure = () => ({
  error: streamFailure(
    'retained provider stream ended from session status before its terminal frame',
  ),
})

function observationFailureText({ error }: { readonly error: unknown }): string {
  const text = error instanceof Error ? error.message : String(error)
  return String(defaultRedactor(text)).slice(0, 2_048)
}

/** A result refused `provider_quota_exhausted` is the ended run's failed result, not one to reconcile. */
function exactQuotaRefusal(error: unknown) {
  try {
    const refusal = causeChain(error).find(
      (cause) =>
        isCredentialCapacityRefusal(cause) &&
        Reflect.get(cause, 'code') === 'provider_quota_exhausted',
    )
    if (refusal === undefined) return undefined
    const failure = turnFailureOf(refusal)
    const resetAt: unknown = Reflect.get(refusal, 'resetAt')
    return {
      text: '',
      success: false,
      error: `Subscription account capacity is unavailable${typeof resetAt === 'string' ? ` until ${resetAt}` : ''}`,
      errorCode: 'provider_quota_exhausted',
      statusCode: 429,
      failure: failure ?? {
        kind: 'capacity' as const,
        code: 'provider_quota_exhausted',
        ...(typeof resetAt === 'string' && Number.isFinite(Date.parse(resetAt))
          ? { resetAt: new Date(resetAt).toISOString() }
          : {}),
      },
    }
  } catch {
    return undefined
  }
}

const REPLAY_PARTS = ['type', 'data', 'usage', 'normalized'] as const
const REPLAY_PART_HEX = 8

/** One event's replay identity: eight hex characters of each part's digest, 128 bits together. */
function replayDigest(event: AgentEnvironmentEvent): string {
  return [event.type, event.data, event.usage ?? null, event.normalized ?? null]
    .map((part) => sha256(JSON.stringify(part) ?? 'undefined').slice(0, REPLAY_PART_HEX))
    .join('')
}

/** The replay identity of every event a turn sent, by event id. A provider numbers its events, so a
 *  rising number and its digest take 24 bytes rather than two strings: a turn sends 200,000 a day. */
class SeenEvents {
  private numbers = new Float64Array(1024)
  private digests = new Uint32Array(1024 * REPLAY_PARTS.length)
  private count = 0
  private readonly others = new Map<string, string>()

  get(id: string): string | undefined {
    const index = this.indexOf(Number(id))
    if (index === undefined || String(this.numbers[index]) !== id) return this.others.get(id)
    const at = index * REPLAY_PARTS.length
    return Array.from(this.digests.subarray(at, at + REPLAY_PARTS.length), (part) =>
      part.toString(16).padStart(REPLAY_PART_HEX, '0'),
    ).join('')
  }

  set(id: string, digest: string): void {
    const number = Number(id)
    const last = this.count === 0 ? -1 : this.numbers[this.count - 1]!
    if (!Number.isSafeInteger(number) || String(number) !== id || number <= last) {
      this.others.set(id, digest)
      return
    }
    if (this.count === this.numbers.length) {
      const [numbers, digests] = [this.numbers, this.digests]
      this.numbers = new Float64Array(numbers.length * 2)
      this.numbers.set(numbers)
      this.digests = new Uint32Array(digests.length * 2)
      this.digests.set(digests)
    }
    this.numbers[this.count] = number
    for (let part = 0; part < REPLAY_PARTS.length; part++)
      this.digests[this.count * REPLAY_PARTS.length + part] = Number.parseInt(
        digest.slice(part * REPLAY_PART_HEX, (part + 1) * REPLAY_PART_HEX),
        16,
      )
    this.count += 1
  }

  /** Where the rising numbers hold `number`. */
  private indexOf(number: number): number | undefined {
    let low = 0
    let high = this.count - 1
    while (low <= high) {
      const middle = (low + high) >>> 1
      const found = this.numbers[middle]!
      if (found === number) return middle
      if (found < number) low = middle + 1
      else high = middle - 1
    }
    return undefined
  }
}

/** Which parts of a replayed event differ from the frame first observed under its id. */
function changedReplayParts(prior: string, digest: string): string {
  const at = (value: string, index: number) =>
    value.slice(index * REPLAY_PART_HEX, (index + 1) * REPLAY_PART_HEX)
  const changed = REPLAY_PARTS.filter((_, index) => at(prior, index) !== at(digest, index))
  const same = REPLAY_PARTS.filter((part) => !changed.includes(part))
  return `${changed.join(', ')} changed${same.length > 0 ? `; ${same.join(', ')} unchanged` : ''}`
}

export class RetainedObservation {
  private failure: { error: unknown } | undefined
  private lastReplayPosition: string | undefined
  private canReplayLastFrame = false
  private readonly resumedFrom: string | undefined
  private sawTerminal = false
  // A `done` the SDK read from session status, held until the exact result confirms it.
  private statusEnd: AgentEnvironmentEvent | undefined
  private replayWaitSince: number | undefined
  private replayWaits = 0
  private readonly capacityWindowMs: number
  private lastObservedAt = 0
  // The awaiting mark starts the next bounded liveness check, never a native deadline.
  private silenceHandledAt: number | undefined
  private exactResult: Promise<AgentTurnResult> | undefined
  private startResultRead = (): void => {}
  /** Usage from the bound result read, even if cancellation won the observation race. */
  exactUsage: AgentTurnResult['usage']
  // A final result-read failure survives the stream failure reset between replay attempts.
  private exactResultFailure: { error: unknown } | undefined
  private exactResultSettled = false
  private exactResultSettledAt = 0
  private observedFrames = 0
  private lastSequence = -1
  private recordedThrough = -1
  private unconfirmedFrames = 0
  // One reaction on the run-long exact result; a reaction per read kept every drained event alive.
  private readonly exactWakers = new Set<() => void>()
  private readonly seenEvents = new SeenEvents()
  // Reuse the losing read: another next() would queue behind it and drop its frame.
  private pendingRead: Promise<FrameRead> | undefined
  // A planned host restart ends the stream and the result read; both resume under this execution.
  private readonly restart: ReturnType<typeof hostRestartReconnect>
  private readonly resultRestart: ReturnType<typeof hostRestartReconnect>
  private readonly statusRestart: ReturnType<typeof hostRestartReconnect>

  constructor(
    readonly handle: RetainedRunHandle,
    private readonly signal: AbortSignal,
    private readonly position?: ObservedPosition,
    private readonly quietMs = RETAINED_AWAITING_RESULT_AFTER_MS,
    capacityWindowMs?: number,
  ) {
    this.restart = hostRestartReconnect(signal, position?.deadlineMs, capacityWindowMs)
    // Stream frames reset only the stream's backoff. The concurrent result read has its own window.
    this.resultRestart = hostRestartReconnect(signal, position?.deadlineMs, capacityWindowMs)
    this.statusRestart = hostRestartReconnect(signal, position?.deadlineMs, capacityWindowMs)
    this.capacityWindowMs = capacityWindowMs ?? CAPACITY_RETRY_WINDOW_MS
    const observed = position?.observed
    if (observed?.executionId === handle.controlRef.executionId)
      this.lastReplayPosition = this.resumedFrom = observed.replayPosition
  }

  async *observe(
    session: AgentSession,
  ): AsyncGenerator<AgentEnvironmentEvent | RetainedAwaitingResult> {
    let replayedFrom: string | undefined
    let replayExactTail = false
    let firstFailure: typeof this.failure
    while (true) {
      this.lastObservedAt = Date.now()
      const outcome = yield* this.drain(session, replayedFrom, replayExactTail)
      if (outcome === 'stop' || this.sawTerminal) break
      firstFailure ??= this.failure
      if (outcome === 'replay-tail') {
        replayExactTail = true
      } else if (outcome === 'opening-timeout') {
        // This read never reached a worker frame. Reopen only that execution, from the
        // same position. A settled result allows one final silence-bounded attempt.
        if (replayExactTail || this.signal.aborted) break
        const next = await this.awaitReplay()
        if (next === 'spent' || this.exactResultFailure) break
        replayExactTail = next === 'exact'
      } else if (this.statusEnd !== undefined) {
        const next = await this.awaitReplay()
        if (
          next === 'exact' &&
          !replayExactTail &&
          this.canReplayTail() &&
          this.canReplayAfter(replayedFrom)
        ) {
          // Status confirms the end, but the final usage can still be queued after our last id.
          replayExactTail = true
        } else if (next === 'exact') {
          const end = this.statusEnd
          this.statusEnd = undefined
          // A failed exact read stands; a result confirms the end the provider read from status.
          this.failure = this.exactResultFailure
          if (this.failure === undefined && this.acceptFrame(end)) yield end
          break
        }
        if (next === 'spent' && !this.canReplayAfter(replayedFrom)) {
          this.failure = firstFailure
          break
        }
      } else {
        if (replayExactTail) {
          this.failure ??= firstFailure
          break
        }
        const restarted = await this.restart.retry(this.failure?.error, 'stream')
        if (!restarted && !this.canReplayAfter(replayedFrom)) {
          this.failure = firstFailure
          break
        }
      }
      replayedFrom = this.lastReplayPosition
      this.failure = undefined
      this.statusEnd = undefined
    }
    // An earlier attempt read the frames up to a resumed position, usage receipts among them.
    const resumed = this.resumedFrom && `retained provider stream resumed after ${this.resumedFrom}`
    if (resumed) this.failure ??= { error: streamFailure(resumed) }
    if (!this.sawTerminal && this.failure === undefined) {
      this.failure = {
        error: streamFailure('retained provider stream did not yield a terminal event'),
      }
    }
    // A short stream is not an end: only the exact result settles the invocation.
    if (!this.sawTerminal && !this.exactResultSettled && this.silenceHandledAt === undefined) {
      yield this.awaitingResult(Date.now())
      this.lastObservedAt = Date.now()
    }
    while (!(await this.exactOrQuiet())) await this.stopQuietObservation()
    yield await this.resultFrame()
  }

  /** Wait for the exact result or the next bounded read of this execution. */
  private awaitReplay(): Promise<'exact' | 'replay' | 'spent'> {
    const now = Date.now()
    this.replayWaitSince ??= now
    // A run deadline only shortens the window: past it the quiet-interval probe takes over.
    const deadlineMs = this.position?.deadlineMs ?? 0
    const windowEnd = this.replayWaitSince + this.capacityWindowMs
    const end = deadlineMs > 0 ? Math.min(deadlineMs, windowEnd) : windowEnd
    const waitMs = Math.min(cappedDoublingMs(++this.replayWaits, 1_000, 30_000), end - now)
    let release = () => {}
    return new Promise<'exact' | 'replay' | 'spent'>((resolve) => {
      // The wait is the observation's own work, so its timer keeps the process alive.
      const stopTimer = armDeadlineTimer(
        Math.max(0, waitMs),
        () => resolve(waitMs > 0 ? 'replay' : 'spent'),
        true,
      )
      // A failed first read wakes too while its one retry runs; only the final read decides.
      const unwatch = this.onExactResult(() => {
        if (this.exactResultSettled) resolve('exact')
      })
      const abort = () => resolve('spent')
      if (this.signal.aborted) abort()
      else this.signal.addEventListener('abort', abort, { once: true })
      release = () => {
        stopTimer()
        unwatch()
        this.signal.removeEventListener('abort', abort)
      }
    }).finally(() => release())
  }

  private canReplayAfter(replayedFrom?: string): boolean {
    return this.lastReplayPosition !== undefined && this.lastReplayPosition !== replayedFrom
  }

  private canReplayTail(): boolean {
    return (
      !this.sawTerminal &&
      this.exactResultFailure === undefined &&
      this.canReplayLastFrame &&
      this.handle.capabilities.streaming?.replay === true
    )
  }

  private exactOrQuiet(): Promise<boolean> {
    let unwatch = [() => {}]
    return new Promise<boolean>((resolve) => {
      unwatch = [this.armQuiet(() => resolve(false)), this.onExactResult(() => resolve(true))]
    }).finally(() => unwatch.map((stop) => stop()))
  }

  private armQuiet(onQuiet: () => void): () => void {
    const quietFrom = Math.max(this.lastObservedAt, this.silenceHandledAt ?? 0)
    const quietMs = this.quietMs - (Date.now() - quietFrom)
    return armDeadlineTimer(Math.max(0, quietMs), onQuiet)
  }

  /** Status diagnoses the observation stop; it cannot substitute for a frame or exact result. */
  private async stopQuietObservation(): Promise<void> {
    const deadline = new AbortController()
    // `retained-status-read-seconds`; unlimited waits for the answer.
    const readMs = runtimeLimitMs('retained-status-read-seconds')
    const clear = Number.isFinite(readMs)
      ? armDeadlineTimer(readMs, () =>
          deadline.abort(
            Object.assign(new Error(`no status answer within ${readMs} ms`), { code: 'ETIMEDOUT' }),
          ),
        )
      : () => {}
    const signal = AbortSignal.any([this.signal, deadline.signal])
    let cause: unknown
    try {
      const status = await awaitAbortable(
        Promise.resolve().then(() => this.handle.status({ signal })),
        signal,
      )
      if (status.status === 'running') {
        this.lastObservedAt = Date.now()
        this.statusRestart.settled()
        this.resultRestart.reached()
        return
      }
      cause = new Error(`provider status reads ${status.status}`)
    } catch (error) {
      if (this.signal.aborted) throw error
      cause = deadline.signal.aborted ? deadline.signal.reason : error
    } finally {
      clear()
    }
    if (this.exactResultSettled) return
    // An outage says nothing about the run: ask again, as the read of its result does.
    if (await this.statusRestart.retry(cause, 'read')) return
    this.signal.throwIfAborted()
    throw Object.assign(
      streamFailure(
        'retained provider observation exceeded its quiet interval; exact execution remains pending',
      ),
      { cause },
    )
  }

  private async resultFrame(): Promise<AgentEnvironmentEvent> {
    let result: AgentTurnResult & { readonly errorCode?: string; readonly statusCode?: number }
    try {
      result = await this.readExactResult()
    } catch (error) {
      if (this.signal.aborted) throw error
      const refusal = exactQuotaRefusal(error)
      if (refusal !== undefined) result = refusal
      else if (this.failure === undefined) throw error
      else
        throw new AggregateError(
          [this.failure.error, error],
          `retained event observation failed (${observationFailureText(this.failure)}) and its exact result could not be reconciled`,
          { cause: error },
        )
    }
    return {
      type: 'result',
      data: {
        finalText: result.text,
        success: result.success,
        ...(result.error ? { error: result.error } : {}),
        ...(result.failure === undefined ? {} : { failure: result.failure }),
        ...(result.errorCode ? { errorCode: result.errorCode, statusCode: result.statusCode } : {}),
        usageMode: 'cumulative',
        ...(this.failure === undefined
          ? {}
          : {
              eventStreamComplete: false,
              ...(result.usage === undefined ? { tokensKnown: false } : {}),
              ...(result.usage?.cost === undefined ? { usdKnown: false } : {}),
              eventStreamError: observationFailureText(this.failure),
            }),
      },
      ...(result.usage ? { usage: result.usage } : {}),
    }
  }

  private readExactResult(retried = false): Promise<AgentTurnResult> {
    if (this.exactResult === undefined) {
      // The handle names an admitted execution, so a read that lost its transport reads it again.
      const read = () =>
        this.resultRestart.read(
          'exact-result',
          this.handle.controlRef.executionId,
          this.position?.onEvidence,
          async () => {
            // The handle validates the result's session, run and execution. Keep only its
            // counters for teardown. The answer still has to win the abort race below.
            const result = await this.handleResult()
            this.exactUsage = result.usage
            return result
          },
        )
      this.exactResult = awaitAbortable(Promise.resolve().then(read), this.signal)
      const settle = (...failed: [error?: unknown]) => {
        if (this.observedFrames === 0) this.lastObservedAt = Date.now()
        // One failed read is not the exact result: observation reads on while one more read runs.
        const rejected = failed.length > 0
        const quotaRefused = rejected && exactQuotaRefusal(failed[0]) !== undefined
        const pacedRead = rejected && this.resultRestart.retryableRead(failed[0])
        const retry = !retried && rejected && !quotaRefused && !pacedRead && !this.signal.aborted
        if (retry) this.exactResult = undefined
        else {
          this.exactResultSettled = true
          this.exactResultSettledAt = Date.now()
          // A rejected final read ends observation without proving an exact result arrived.
          // Keep its cause apart from stream failures, which observation may clear to replay.
          if (rejected && !quotaRefused)
            this.exactResultFailure = {
              error: new Error(
                `retained provider exact-result read failed: ${observationFailureText({ error: failed[0] })}`,
                { cause: failed[0] },
              ),
            }
        }
        for (const wake of [...this.exactWakers]) wake()
        if (retry) this.readExactResult(true)
      }
      void this.exactResult.then((result) => {
        this.recordedThrough = this.terminalSequence(result)
        settle()
      }, settle)
    }
    return this.exactResult
  }

  /** One read of the handle's result. {@link readResultAgain} may start another beside it. */
  private handleResult(): Promise<AgentTurnResult> {
    return new Promise((resolve, reject) => {
      this.startResultRead = () =>
        void Promise.resolve()
          .then(() => this.handle.result())
          .then(resolve, reject)
      this.startResultRead()
    })
  }

  /**
   * The provider says that this execution has ended. A result read that began while it ran can hang
   * on a dead connection, so ask once more beside it: the first answer counts for both.
   */
  readResultAgain(): void {
    if (!this.exactResultSettled && !this.signal.aborted) this.startResultRead()
  }

  // The result reader can reach the end of a retained execution before its independent
  // event subscription. Only a positioned terminal from that same run proves a finite backlog.
  private terminalSequence(result: AgentTurnResult): number {
    const terminal = result.events?.at(-1)
    const { runId, executionId } = this.handle.controlRef
    if (
      !terminal ||
      !isTerminalEnvironmentEvent(terminal) ||
      !executionId ||
      terminal.data.executionId !== executionId ||
      terminal.data.runId !== runId
    )
      return -1
    try {
      assertEventBinding(terminal, this.handle.controlRef)
      const { cursor, eventId, sequence } = extractTransportEventIdentity(terminal)
      if (cursor !== undefined || eventId !== undefined) return sequence ?? -1
    } catch {
      // An invalid optional position gives no extra reads. Stream frames still validate below.
    }
    return -1
  }

  private onExactResult(waker: () => void): () => void {
    this.exactWakers.add(waker)
    if (this.exactResultSettled) waker()
    else this.readExactResult()
    return () => this.exactWakers.delete(waker)
  }

  private awaitingResult(since: number): RetainedAwaitingResult {
    this.silenceHandledAt = Date.now()
    return { awaitingResultSince: new Date(since).toISOString() }
  }

  private async raceNextRead(
    iterator: AsyncIterator<AgentEnvironmentEvent>,
    signal: AbortSignal,
    replayExactTail: boolean,
  ): Promise<FrameRead> {
    this.pendingRead ??= awaitAbortable(
      Promise.resolve().then(() => iterator.next()),
      signal,
    ).then((value) => ({ kind: 'event' as const, value }))
    // After the result is known, the fresh cursor replay has its own bounded read.
    // Its EOF and terminal evidence still have to pass the ordinary frame checks.
    if (replayExactTail) return this.pendingRead
    let wake: ReturnType<typeof setImmediate> | undefined
    let grace: ReturnType<typeof setTimeout> | undefined
    let unwatch: (() => void) | undefined
    let clearQuiet: (() => void) | undefined
    try {
      // Give ready frames one scheduler turn, then wait out the terminal-frame flow window.
      const exactWake = new Promise<FrameRead>((resolve) => {
        wake = setImmediate(() => {
          const close = () => {
            if (!this.exactResultSettled) return
            const flowing = this.sawTerminal
              ? 0
              : RETAINED_TAIL_FLOW_MS -
                (Date.now() - Math.max(this.lastObservedAt, this.exactResultSettledAt))
            if (flowing <= 0) {
              wake = setImmediate(() => resolve({ kind: 'exact-result' }))
              return
            }
            grace = setTimeout(() => {
              wake = setImmediate(() => resolve({ kind: 'exact-result' }))
            }, flowing)
            if (typeof grace.unref === 'function') grace.unref()
          }
          unwatch = this.onExactResult(close)
        })
      })
      // A quiet interval publishes the wait or asks after the run; the read and result race on.
      const quiet = new Promise<FrameRead>((resolve) => {
        clearQuiet = this.armQuiet(() => resolve({ kind: 'quiet' }))
      })
      return await Promise.race([this.pendingRead, exactWake, quiet])
    } finally {
      if (wake !== undefined) clearImmediate(wake)
      if (grace !== undefined) clearTimeout(grace)
      unwatch?.()
      clearQuiet?.()
    }
  }

  private assertBinding(event: AgentEnvironmentEvent): void {
    // Another execution's event is never evidence: the PROVIDER's contract broke (#1204).
    try {
      assertEventBinding(event, this.handle.controlRef)
    } catch (error) {
      throw new RetainedRunProviderContractError(
        error instanceof Error ? error.message : 'provider event bound to another run',
        { code: 'RETAINED_EVENT_BINDING_INVALID', cause: error },
      )
    }
  }

  private acceptFrame(event: AgentEnvironmentEvent): boolean {
    this.assertBinding(event)
    this.observedFrames += 1
    const identity = extractTransportEventIdentity(event)
    const eventId = identity.eventId ?? identity.cursor
    if (eventId !== undefined) {
      // A replay re-sends the frame the provider built from the same buffered record, so equal
      // frames have equal JSON text; a native hash of that text keeps the per-frame cost of this
      // check far below a canonical walk, which a coordinator taking hundreds of MB a minute cannot
      // afford on its one event loop. Each part is hashed apart, so a changed replay names what
      // changed: a frame's data from the provider's buffer, or usage and normalization from its
      // mapping (frontier-schur-puncture2-native-20261211a died on event 16208 with no record of
      // which).
      const digest = replayDigest(event)
      const prior = this.seenEvents.get(eventId)
      if (prior !== undefined) {
        if (prior !== digest) {
          throw new RetainedRunProviderContractError(
            `provider replay changed retained event ${eventId} (${event.type}): ${changedReplayParts(prior, digest)}`,
            { code: 'RETAINED_EVENT_DUPLICATE_CHANGED' },
          )
        }
        if (this.exactResultSettled) this.unconfirmedFrames += 1
        return false
      }
      this.seenEvents.set(eventId, digest)
    }
    const { sequence } = identity
    if (
      eventId !== undefined &&
      sequence !== undefined &&
      sequence > this.lastSequence &&
      event.data.executionId === this.handle.controlRef.executionId &&
      event.data.runId === this.handle.controlRef.runId
    ) {
      this.lastSequence = sequence
      if (this.exactResultSettled && sequence > this.recordedThrough) this.unconfirmedFrames += 1
    } else if (this.exactResultSettled) this.unconfirmedFrames += 1
    // A replayed frame is not progress: a provider repeating one cursor must not hold a finished turn open.
    this.lastObservedAt = Date.now()
    this.restart.settled()
    this.statusRestart.settled()
    this.resultRestart.reached()
    this.replayWaitSince = undefined
    this.replayWaits = 0
    // AgentSession.events accepts a stable id as its exclusive position. A payload-only
    // identity can deduplicate frames but cannot promise a resumable transport position.
    this.canReplayLastFrame =
      identity.cursor !== undefined || (event.id !== undefined && event.id === eventId)
    const replayPosition = identity.cursor ?? eventId
    if (replayPosition !== undefined) {
      this.lastReplayPosition = replayPosition
      const { executionId } = this.handle.controlRef
      this.position?.onObserved?.({ executionId, replayPosition })
    }
    if (statusSettledEnd(event) && this.observedFrames > 1 && !this.sawTerminal) {
      // A status-only end cannot prove the completeness of a streamed prefix.
      this.failure ??= statusEndFailure()
    }
    if (isTerminalEnvironmentEvent(event)) this.sawTerminal = true
    this.readExactResult()
    return true
  }

  private async *drain(
    session: AgentSession,
    replayedFrom: string | undefined,
    replayExactTail: boolean,
  ): AsyncGenerator<AgentEnvironmentEvent | RetainedAwaitingResult, DrainOutcome> {
    // A replay cannot lengthen the observer's silence bound once the result is known.
    const replaySilence = replayExactTail ? new AbortController() : undefined
    const clearReplaySilence = replaySilence
      ? armSilenceTimer(
          Math.min(this.quietMs, runtimeLimitMs('retained-tail-replay-silence-seconds')),
          () => this.lastObservedAt,
          () =>
            replaySilence.abort(
              new Error('retained provider tail replay sent no frame within its silence bound'),
            ),
        )
      : () => {}
    const subscription = linkAbort(
      replaySilence ? AbortSignal.any([this.signal, replaySilence.signal]) : this.signal,
    )
    const since = replayedFrom ?? this.resumedFrom
    let iterator: AsyncIterator<AgentEnvironmentEvent> | undefined
    try {
      iterator = session
        .events({
          executionId: this.handle.controlRef.executionId,
          ...(since === undefined ? {} : { since }),
          signal: subscription.signal,
        })
        [Symbol.asyncIterator]()
    } catch (error) {
      subscription.abort()
      if (this.signal.aborted) throw error
      this.failure = { error }
      return 'interrupted'
    }
    this.pendingRead = undefined
    let advanced = true
    try {
      while (true) {
        if (this.unconfirmedFrames >= RETAINED_OBSERVATION_BATCH_EVENTS) {
          this.failure ??= this.exactResultFailure ?? {
            error: streamFailure(
              `retained provider stream sent ${RETAINED_OBSERVATION_BATCH_EVENTS} frames outside the recorded progress of its exact result; the rest were not read`,
            ),
          }
          return 'stop'
        }
        if (this.observedFrames % RETAINED_OBSERVATION_BATCH_EVENTS === 0 && this.observedFrames) {
          // Ready iterators would otherwise starve result transport, cancellation and deadlines.
          await awaitAbortable(new Promise<void>((resolve) => setImmediate(resolve)), this.signal)
        }
        let observed: FrameRead
        try {
          // 'since' is exclusive. After a duplicate, give buffered successors the ordinary
          // result-to-frame window. A new frame restores the full replay silence bound.
          observed = await this.raceNextRead(
            iterator,
            subscription.signal,
            replayExactTail && advanced,
          )
        } catch (error) {
          if (this.signal.aborted) throw error
          this.failure = { error }
          return 'interrupted'
        }
        if (observed.kind === 'quiet') {
          const awaiting = this.silenceHandledAt !== undefined
          if (!awaiting) {
            yield this.awaitingResult(this.lastObservedAt)
            this.lastObservedAt = Date.now()
          }
          if (!this.canReplayAfter(replayedFrom)) {
            // No new cursor can replace this read. Keep the pending next() through a live probe.
            if (awaiting) await this.stopQuietObservation()
            continue
          }
          this.failure ??= {
            error: streamFailure('retained provider stream stalled before its exact result'),
          }
          return 'interrupted'
        }
        if (observed.kind === 'exact-result') {
          this.failure ??= this.exactResultFailure ?? {
            error: streamFailure('retained provider stream remained open after its exact result'),
          }
          // Only an advertised replay of an exact, observed cursor can repair a stalled tail.
          // The separately settled result cannot stand in for unseen provider frames.
          return !replayExactTail && this.canReplayTail() ? 'replay-tail' : 'stop'
        }
        this.pendingRead = undefined
        if (observed.value.done) return this.sawTerminal ? 'stop' : 'interrupted'
        if (
          this.observedFrames === 0 &&
          this.handle.capabilities.streaming?.replay === true &&
          openingReadTimeout(observed.value.value)
        ) {
          this.assertBinding(observed.value.value)
          this.failure = {
            error: streamFailure('retained event subscription timed out before its first frame'),
          }
          return 'opening-timeout'
        }
        if (
          statusSettledEnd(observed.value.value) &&
          observed.value.value.data.replayUnavailable !== true
        ) {
          this.statusEnd = observed.value.value
          this.failure = statusEndFailure()
          // Status says the execution ended, so its exact result is due while the stream waits.
          this.readExactResult()
          return 'interrupted'
        }
        advanced = this.acceptFrame(observed.value.value)
        if (advanced) {
          yield observed.value.value
          // Consumer persistence is backpressure, not silence on the provider connection.
          this.lastObservedAt = Date.now()
        }
      }
    } finally {
      clearReplaySilence()
      subscription.abort()
      this.pendingRead = undefined
      // A pending read must stop before return(), which queues behind it.
      void Promise.resolve()
        .then(() => iterator?.return?.())
        .catch(() => undefined)
    }
  }
}
