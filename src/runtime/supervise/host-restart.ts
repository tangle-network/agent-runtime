import { sleep } from '../util'
import { isCredentialCapacityRefusal } from './credential-refusal'
import { causeChain, errorProperty } from './error-message'
import { classifyRetainedPendingCause } from './retained-executor'
import {
  cappedDoublingMs,
  placementRefusal,
  RATE_LIMIT_SIGNALS,
  refusedForRoom,
} from './upstream-unavailable'

/**
 * A provider rate limit (HTTP 429 or a {@link RATE_LIMIT_SIGNALS} code) in the observation cause
 * chain (#2787). Waited out inside {@link hostRestartReconnect} like a placement refusal so a
 * retained turn pauses instead of settling `RETAINED_RESULT_READ_FAILED`.
 */
export function rateLimitRefusal(error: unknown): object | undefined {
  const causes = causeChain(error)
  if (causes.some(isCredentialCapacityRefusal)) return undefined
  return causes.find((cause) => {
    try {
      const code = Reflect.get(cause, 'code')
      if (typeof code === 'string' && RATE_LIMIT_SIGNALS.has(code.toLowerCase())) return true
      const status = Reflect.get(cause, 'status') ?? Reflect.get(cause, 'statusCode')
      return status === 429
    } catch {
      return false
    }
  })
}

/** Whether `error` itself is a client's own time limit or Runtime's, so no answer says why. A limit
 *  among its causes is another wait's: "did not reach running" names a machine that was made. */
export const unanswered = (error: unknown): boolean =>
  error instanceof Error &&
  ['RetainedMaterializationTimeoutError', 'TimeoutError'].includes(
    errorProperty(error, 'name') ?? '',
  )

/** A release roll restarts a host agent for about 18 s; past this window the failure stands. */
export const HOST_RESTART_WINDOW_MS = 3 * 60_000
/** The default `ProviderExecutorOptions.capacityRetryWindowMs`. */
export const CAPACITY_RETRY_WINDOW_MS = 10 * 60_000
/** The longest pause between asks of a first placement that waits without limit. */
const FIRST_PLACEMENT_PAUSE_MS = 5 * 60_000
/** How long a run without a deadline goes on reading an admitted execution it cannot reach. */
export const UNREACHABLE_READ_WINDOW_MS = 24 * 60 * 60_000

/**
 * Sandbox answers a request that outlived a planned host-agent restart's hold with 503
 * `HOST_AGENT_RESTARTING`, `retryUntil` and `Retry-After` (agent-container
 * apps/orchestrator/src/routes/sidecars/proxy/request.ts); the sidecar runs a run/stream POST
 * resent under one execution id once and replays its events
 * (apps/sidecar/tests/integration/run-stream-resend.test.ts). `retry` waits, Retry-After at least, then doubling to `retryUntil`,
 * with local backoff capped at 30 s, and answers true; any other error, an abort or a spent window answers false.
 * A placement refusal waits for room until `deadlineMs` when the run has one, else for
 * `capacityWindowMs`, before the same retained invocation counts as a failed attempt; `refused` is
 * the refusal the last wait was for, which a wait the signal cut ends on instead of the abort.
 * A create that gets no answer after a refusal for room waits on for that room, under the same key
 * and within the same limit; without such a refusal, silence answers false (#3341).
 * `settled` opens a new window after progress; the caller's signal still bounds every wait.
 *
 * Sandbox's proxy answers 503 `SIDECAR_BUSY` with Retry-After when a box's sidecar missed its
 * health probe but reports admitted work (agent-container
 * apps/orchestrator/src/routes/sidecars/proxy/responses.ts). That work runs on, so the same
 * execution is reattached after the wait, within the same window as a placement refusal.
 * real-work-benchmark-20261201b's root instead spent 126 driver attempts on this answer while its
 * admitted execution held the box (spawn journal rows 212-591).
 *
 * `admitted` says the provider admitted the execution the failed read names. Inside the run's
 * deadline, such a read that lost its transport (a 5xx, a refused connection, a timed-out request)
 * waits the same way until `deadlineMs` and the same execution is read again: it runs on while
 * its reads fail. real-work-benchmark-20261201a's root spent
 * 16 driver attempts on timed-out and unreachable reads of one admitted execution (spawn journal
 * rows 567-613) before attempt 82 read its typed result. A run without a deadline can last for
 * months, so there every read of an admitted execution waits up to {@link UNREACHABLE_READ_WINDOW_MS}
 * for each outage, or `capacityWindowMs` when its caller set one: a worker whose read failed was
 * otherwise lost to its manager while it worked on. A provider rate limit (429 / rate-limit codes)
 * waits the same way (#2787) so observation does not settle `RETAINED_RESULT_READ_FAILED`.
 * Terminal refusals and mismatched sessions fail.
 *
 * `waitsForRoom` answers whether this admission is a first placement whose caller set
 * `ProviderExecutorOptions.firstPlacementWait`. Without a run deadline, a refusal for room and
 * nothing else then has no window: only `signal` ends it. It opens no window for any other wait
 * either, so what follows it is still bounded from its own first failure.
 *
 * A `wake` starts a computer that is there already. It is admitted like a create, and waits after
 * any failure: its caller ends it for the ones that cannot pass.
 */
export function hostRestartReconnect(
  signal: AbortSignal,
  deadlineMs = 0,
  capacityWindowMs?: number,
  /** Told of each wait for a machine the provider refused, before it begins. */
  onPlacementWait?: (refusal: object, nextAttemptAt: number) => void,
  waitsForRoom?: () => boolean,
) {
  let since: number | undefined
  let contactAt = 0
  let waits = 0
  let roomWaits = 0
  let refused: object | undefined
  /** The last refusal for room of this admission. */
  let noRoom: object | undefined
  /** Pause before asking for room again under the same key; false once the signal ends the wait. */
  async function awaitRoom(error: unknown, refusal: object): Promise<boolean> {
    since = undefined
    refused = refusal
    const now = Date.now()
    const { retryAfterMs, retryUntil } = advice(error)
    const until = Math.max(
      now + retryAfterMs,
      retryUntil,
      now + cappedDoublingMs(++roomWaits, 1_000, FIRST_PLACEMENT_PAUSE_MS),
    )
    onPlacementWait?.(refusal, until)
    while (!signal.aborted && Date.now() < until) await sleep(until - Date.now(), signal)
    return !signal.aborted
  }
  function advice(error: unknown) {
    let retryAfterMs = 0
    let retryUntil = 0
    let status: number | undefined
    for (const cause of causeChain(error)) {
      try {
        const code: unknown = Reflect.get(cause, 'status') ?? Reflect.get(cause, 'statusCode')
        if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599)
          status ??= code
        const relative: unknown = Reflect.get(cause, 'retryAfterMs')
        const absolute: unknown = Reflect.get(cause, 'retryUntil')
        const until = typeof absolute === 'string' ? Date.parse(absolute) : absolute
        if (typeof relative === 'number' && Number.isFinite(relative))
          retryAfterMs = Math.max(retryAfterMs, relative)
        if (typeof until === 'number' && Number.isFinite(until))
          retryUntil = Math.max(retryUntil, until)
      } catch {
        // Provider diagnostics may have throwing getters.
      }
    }
    return { retryAfterMs, retryUntil, status }
  }
  function retryableRead(error: unknown): boolean {
    return (
      placementRefusal(error) !== undefined ||
      rateLimitRefusal(error) !== undefined ||
      classifyRetainedPendingCause(error, 'execution') === 'transport'
    )
  }
  async function retry(
    error: unknown,
    operation: 'admission' | 'wake' | 'stream' | 'read',
    /** No environment was admitted yet, so an admission that got no answer was a create. */
    placing = false,
  ): Promise<boolean> {
    const waking = operation === 'wake'
    const admits = waking || operation === 'admission'
    if (placing && refusedForRoom(error)) noRoom = placementRefusal(error)
    const capacity = placementRefusal(error) ?? (placing && unanswered(error) ? noRoom : undefined)
    const rateLimit = operation === 'admission' ? undefined : rateLimitRefusal(error)
    const codes = causeChain(error).map((cause) => Reflect.get(cause, 'code'))
    const restarting = codes.includes('HOST_AGENT_RESTARTING')
    const busy = codes.includes('SIDECAR_BUSY')
    const lost =
      operation === 'read' && classifyRetainedPendingCause(error, 'execution') === 'transport'
    const passes = capacity || rateLimit || busy || restarting || lost || waking
    if (!passes || signal.aborted) return false
    if (
      capacity !== undefined &&
      admits &&
      deadlineMs <= 0 &&
      refusedForRoom(capacity) &&
      waitsForRoom?.() === true
    )
      return awaitRoom(error, capacity)
    const now = Date.now()
    since ??= now
    const deadline = deadlineMs > 0 ? deadlineMs : Number.POSITIVE_INFINITY
    const end =
      // A create waits for its host like any placement. A computer already at work gets this window.
      restarting && !admits && !rateLimit && !busy && !lost
        ? Math.min(deadline, since + HOST_RESTART_WINDOW_MS)
        : deadlineMs > 0
          ? deadlineMs
          : operation === 'read' && capacityWindowMs === undefined
            ? Math.max(since, contactAt) + UNREACHABLE_READ_WINDOW_MS
            : since + (capacityWindowMs ?? CAPACITY_RETRY_WINDOW_MS)
    if (now >= end) return false
    refused = capacity ?? rateLimit
    const { retryAfterMs, retryUntil } = advice(error)
    const providerWake = Math.max(now + retryAfterMs, retryUntil)
    const wake = Math.max(providerWake, now + cappedDoublingMs(++waits, 1_000, 30_000))
    const until = Math.min(wake, end)
    if (admits && capacity) onPlacementWait?.(capacity, until)
    while (!signal.aborted && Date.now() < until) await sleep(until - Date.now(), signal)
    if (signal.aborted || providerWake > end) return false
    // A local window permits one final same-key read. The next refusal ends the window.
    // A run deadline bounds the work itself, so it cannot start another read at its cutoff.
    return deadlineMs <= 0 || (wake < end && Date.now() < end)
  }
  return {
    retry,
    retryableRead,
    /** Read an already admitted execution, keeping the first refusal and one final summary.
     * Only structured transport fields are persisted; provider response bodies are private. */
    async read<T>(
      operation: 'environment-get' | 'reattach' | 'exact-result' | 'model-selection',
      executionId: string,
      onEvidence: ((out: unknown) => Promise<void>) | undefined,
      read: () => Promise<T>,
    ): Promise<T> {
      let failures = 0
      let lastStatus: number | undefined
      let retryAfterMs = 0
      let retryUntil = 0
      let recovered = false
      const persist = (state: 'waiting' | 'recovered' | 'ended') =>
        onEvidence?.({
          kind: 'retained-read',
          operation,
          executionId,
          state,
          failures,
          ...(lastStatus !== undefined && { lastStatus }),
          ...(retryAfterMs > 0 && { retryAfterMs }),
          ...(retryUntil > 0 && { retryUntil }),
        })
      try {
        for (;;) {
          signal.throwIfAborted()
          try {
            const result = await read()
            recovered = true
            return result
          } catch (error) {
            if (!retryableRead(error)) throw error
            const diagnostic = advice(error)
            failures++
            lastStatus = diagnostic.status
            retryAfterMs = Math.max(retryAfterMs, diagnostic.retryAfterMs)
            retryUntil = Math.max(retryUntil, diagnostic.retryUntil)
            if (failures === 1) await persist('waiting')
            if (!(await retry(error, 'read'))) throw error
          }
        }
      } finally {
        if (failures) await persist(recovered ? 'recovered' : 'ended')
      }
    },
    get refused(): object | undefined {
      return refused
    },
    /** The provider answered for this execution, so a later failed read begins a new outage. */
    reached(): void {
      contactAt = Date.now()
    },
    settled(): void {
      since = undefined
      waits = 0
      roomWaits = 0
      refused = undefined
      noRoom = undefined
    },
  }
}
