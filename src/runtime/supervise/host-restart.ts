import { sleep } from '../util'
import { causeChain } from './error-message'
import { classifyRetainedPendingCause } from './retained-executor'
import { cappedDoublingMs, placementRefusal } from './upstream-unavailable'

/** A release roll restarts a host agent for about 18 s; past this window the failure stands. */
export const HOST_RESTART_WINDOW_MS = 3 * 60_000
/** The default `ProviderExecutorOptions.capacityRetryWindowMs`. */
const CAPACITY_RETRY_WINDOW_MS = 10 * 60_000

/**
 * Sandbox answers a request that outlived a planned host-agent restart's hold with 503
 * `HOST_AGENT_RESTARTING`, `retryUntil` and `Retry-After` (agent-container
 * apps/orchestrator/src/routes/sidecars/proxy/request.ts); the sidecar runs a run/stream POST
 * resent under one execution id once and replays its events
 * (apps/sidecar/tests/integration/run-stream-resend.test.ts). `retry` waits, Retry-After at least, then doubling to `retryUntil`,
 * 30 s per wait, and answers true; any other error, an abort or a spent window answers false.
 * A placement refusal waits for room until `deadlineMs` when the run has one, else for
 * `capacityWindowMs`, before the same retained invocation counts as a failed attempt; `refused` is
 * the refusal the last wait was for, which a wait the signal cut ends on instead of the abort.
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
 * rows 567-613) before attempt 82 read its typed result. Without a deadline, or before admission,
 * the read fails as it did; a typed refusal or another session's answer is never waited on.
 */
export function hostRestartReconnect(
  signal: AbortSignal,
  deadlineMs = 0,
  capacityWindowMs = CAPACITY_RETRY_WINDOW_MS,
) {
  let since: number | undefined
  let waits = 0
  let refused: object | undefined
  const ms = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
  return {
    async retry(error: unknown, admitted = false): Promise<boolean> {
      const capacity = placementRefusal(error)
      const code = (cause: object) => Reflect.get(cause, 'code') === 'HOST_AGENT_RESTARTING'
      const restarting = causeChain(error).find(code)
      const busy = causeChain(error).find((cause) => Reflect.get(cause, 'code') === 'SIDECAR_BUSY')
      const lost =
        admitted &&
        deadlineMs > 0 &&
        classifyRetainedPendingCause(error, 'execution') === 'transport'
      // A lost read names no refusal; Retry-After, when its answer carried one, is on its chain.
      const advised = (cause: object) =>
        ms(Reflect.get(cause, 'retryAfterMs')) > 0 || ms(Reflect.get(cause, 'retryUntil')) > 0
      const refusal =
        capacity ?? busy ?? restarting ?? (lost ? (causeChain(error).find(advised) ?? {}) : undefined)
      if (refusal === undefined || signal.aborted) return false
      since ??= Date.now()
      const end =
        capacity === undefined && busy === undefined
          ? restarting === undefined
            ? deadlineMs
            : since + HOST_RESTART_WINDOW_MS
          : deadlineMs > 0
            ? deadlineMs
            : since + capacityWindowMs
      const left = end - Date.now()
      if (left <= 0) return false
      refused = capacity
      const wanted = Math.max(
        ms(Reflect.get(refusal, 'retryAfterMs')),
        ms(Reflect.get(refusal, 'retryUntil')) - Date.now(),
        cappedDoublingMs(++waits, 1_000, 30_000),
      )
      await sleep(Math.min(left, 30_000, wanted), signal)
      return !signal.aborted
    },
    get refused(): object | undefined {
      return refused
    },
    settled(): void {
      since = undefined
      waits = 0
      refused = undefined
    },
  }
}
