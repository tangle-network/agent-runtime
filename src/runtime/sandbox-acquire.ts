/**
 *
 * `acquireSandbox` — cold-start-resilient sandbox acquisition. Eliminates the
 * "create timed out at the proxy" failure mode conceptually by DECOUPLING "the
 * create HTTP call returned" from "the sandbox is ready":
 *
 *   - Create is initiated with a known `name`.
 *   - Readiness is observed from the sandbox's own `status` (`refresh()` polls
 *     true state), NOT from whether the create call returned in time.
 *   - If the create call itself times out at a gateway (502/503/504/522/524 or
 *     a transport timeout), provisioning is still running server-side — so we
 *     find the named sandbox via `list()` and wait for it to reach `running`.
 *
 * Result: a scale-from-zero cold start (node boot + host-agent registration,
 * minutes) can no longer surface as a create failure behind a ~100s proxy
 * limit. The loop becomes indifferent to whether the host pool is warm or cold.
 *
 * Invariant: an instance reporting no `status` (the minimal test fakes) is
 * treated as ready; only an explicit `pending`/`provisioning` status triggers
 * waiting, and only a retryable THROW triggers the find-by-name path. Real
 * errors (auth, validation, budget) fail loud. A box that is created (or found)
 * but never reaches `running` (abort, terminal status, budget) is torn down
 * before the failure propagates, so an abort storm during cold start does not
 * leak live sandboxes. Running out of the ready budget is placement capacity,
 * not a fault: it throws {@link SandboxAcquireTimeoutError}, typed `capacity`.
 *
 * @experimental
 */

import type { AgentTurnFailure } from '@tangle-network/agent-interface/environment-provider'
import type { CreateSandboxOptions, SandboxInstance } from '@tangle-network/sandbox'
import { ValidationError } from '../errors'
import { runtimeLimitMs } from './runtime-limits'
import { SAME_CAUSE_LIMIT, unavailablePauseMs } from './supervise/upstream-unavailable'
import type { SandboxClient } from './types'
import { sleep as abortableSleep, deleteBoxSafe, randomUuid, throwIfAborted } from './util'

/**
 * HTTP statuses where create should be retried — gateway timeouts
 * (502/503/504/522/524) where provisioning may continue server-side, plus
 * request-level retryables (408/425/429).
 */
const RETRYABLE_HTTP = new Set([502, 503, 504, 522, 524, 408, 425, 429])

/** Process-warning code for a payer-debt wait when the caller passes no `onFundsHold`. */
export const FUNDS_HOLD_WARNING = 'AGENT_RUNTIME_FUNDS_HOLD'

/**
 * The wait a create refusal asks for when its payer owes money: HTTP 402 with the seconds until a
 * retry can first succeed (Sandbox `retryAfterSeconds`, also the `Retry-After` header). Undefined
 * for any other error, and for a 402 that names no retry time, which stays a loud failure.
 */
function payerDebtRetryMs(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined
  const e = err as {
    status?: number
    statusCode?: number
    retryAfterSeconds?: unknown
    details?: { retryAfterSeconds?: unknown }
  }
  if ((e.status ?? e.statusCode) !== 402) return undefined
  const seconds = e.retryAfterSeconds ?? e.details?.retryAfterSeconds
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : undefined
}
const TERMINAL_STATUS = new Set(['failed', 'expired', 'stopped'])

/** @experimental */
export interface AcquireOptions {
  /**
   * How long acquiring may go without progress toward `running` (a create answered, the named
   * box found, a status change), covering on-demand node cold-start. Default: the run's
   * `sandbox-ready-silence-seconds` limit, 600_000ms — matches the orchestrator's pending-host
   * registration window so we never give up before the platform itself would.
   */
  readyTimeoutMs?: number
  /** Poll interval while waiting for `running` / for the named sandbox to appear. */
  pollIntervalMs?: number
  /** Cancellation (user abort). Distinct from create-call timeouts. */
  signal?: AbortSignal
  /** Stamp a name so a timed-out create is recoverable by lookup. Auto-generated if absent. */
  name?: string
  /** Clock override for deterministic tests. */
  now?: () => number
  /** Sleep override for deterministic tests. */
  sleep?: (ms: number) => Promise<void>
  /**
   * Told of each payer-debt wait before it starts, so the caller can record why acquiring holds.
   * Without it, each wait emits a process warning with code `AGENT_RUNTIME_FUNDS_HOLD`.
   */
  onFundsHold?: (hold: {
    readonly waitMs: number
    readonly heldMs: number
    readonly error: unknown
  }) => void
}

/**
 * No box reached `running` within the ready budget. The platform did not refuse the shape, so a
 * later attempt can land: `failure` is the canonical `capacity` classification, which a supervised
 * node waits out and re-enters instead of failing its run. The message names the last refusal or
 * the box's last status; `cause` is that refusal.
 */
class SandboxAcquireTimeoutError extends Error {
  readonly failure: AgentTurnFailure = { kind: 'capacity', code: 'sandbox_acquire_timeout' }
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SandboxAcquireTimeoutError'
  }
}

/** Minimal client surface acquire needs beyond `create` (the real SDK satisfies it). */
interface PollableClient extends SandboxClient {
  list?: (options?: unknown) => Promise<SandboxInstance[]>
}

/**
 * Cold-start-resilient sandbox acquisition: create by name, observe readiness from the sandbox's own status (not the create call), and re-attach after gateway timeouts.
 *
 * @experimental
 */
export async function acquireSandbox(
  client: SandboxClient,
  options: CreateSandboxOptions,
  acquire: AcquireOptions = {},
): Promise<SandboxInstance> {
  if (!client || typeof client.create !== 'function') {
    throw new ValidationError('acquireSandbox: client.create is required')
  }
  const now = acquire.now ?? Date.now
  const sleep = acquire.sleep ?? ((ms: number) => abortableSleep(ms, acquire.signal))
  const pollMs = acquire.pollIntervalMs ?? 3000
  // A silence bound: the run's `sandbox-ready-silence-seconds` (default 600 s); `Infinity` when
  // unlimited. A create answered, the named box found, and each status change are progress.
  const budgetMs = acquire.readyTimeoutMs ?? runtimeLimitMs('sandbox-ready-silence-seconds')
  // After a retryable create error (commonly a gateway/request timeout on a cold
  // scale-from-zero), the orchestrator has usually ACCEPTED the request and is
  // still provisioning the NAMED box — which appears in list() a few seconds
  // AFTER the create call gave up. Scan list() this many windows for it to
  // appear before re-POSTing: re-creating immediately restarts a fresh cold
  // provision and hits the same wall — that thrash is why a cold acquire never
  // converges within the budget; attaching to the in-flight box does.
  const appearScans = 5
  // crypto.randomUUID is collision-resistant — find-by-name recovery scans
  // list() for this exact name, so two concurrent acquires must never collide.
  const name = options.name ?? acquire.name ?? `loop-sbx-${randomUuid()}`
  const createOpts: CreateSandboxOptions = { ...options, name }
  const c = client as PollableClient
  // Time spent waiting out the payer's debt, across every create of this acquire; bounded by the
  // run's `funds-hold-seconds` (unlimited by default).
  const holdLimitMs = runtimeLimitMs('funds-hold-seconds')
  let heldMs = 0

  // A budget in which every create was refused is a placement shortage, not a fault: pause on the
  // shared capacity schedule and open another under the same name, so a create the platform
  // accepted late is still found. A box that came back and never ran was deleted; its name is
  // not reused, so that miss ends the acquire.
  for (let misses = 1; ; misses += 1) {
    let boxed = false
    try {
      const progress = { at: now() }
      const silent = () => now() - progress.at >= budgetMs
      let lastErr: unknown
      let attempt = 0
      while (!silent()) {
        throwIfAborted(acquire.signal)
        try {
          // The request carries the acquisition signal so an abort stops a pending
          // control-plane create at once instead of waiting for its transport
          // timeout. Acquire owns the deadline, so no request timeout is passed.
          const box = await client.create(
            createOpts,
            acquire.signal === undefined ? undefined : { signal: acquire.signal },
          )
          // Tear the just-created box down if it never reaches `running` (abort,
          // terminal status, budget) so a failed wait never leaks a live sandbox.
          boxed = true
          progress.at = now()
          return await waitReadyOrDestroy(
            box,
            budgetMs,
            progress,
            pollMs,
            acquire.signal,
            now,
            sleep,
          )
        } catch (err) {
          throwIfAborted(acquire.signal)
          // A payer-debt refusal that names its retry time is a wait, not a failure: the platform
          // says when a create can succeed, and waiting spends nothing. The answer is progress, so
          // the wait does not count against the ready silence bound.
          const debtWaitMs = payerDebtRetryMs(err)
          if (debtWaitMs !== undefined && heldMs < holdLimitMs) {
            const waitMs = Math.max(pollMs, Math.min(debtWaitMs, holdLimitMs - heldMs))
            if (acquire.onFundsHold) acquire.onFundsHold({ waitMs, heldMs, error: err })
            else
              process.emitWarning(
                `acquireSandbox: the payer owes money (HTTP 402); waiting ${waitMs} ms to create ` +
                  `"${name}" again, ${heldMs} ms held so far`,
                { code: FUNDS_HOLD_WARNING },
              )
            await sleep(waitMs)
            heldMs += waitMs
            progress.at = now()
            continue
          }
          // Non-retryable (auth/validation/budget) fails loud immediately.
          if (!isRetryable(err)) throw err
          lastErr = err
          // Recovery for a gateway-timed-out create, in order:
          //  (a) the orchestrator usually ACCEPTED the create and is provisioning
          //      the named box — it appears in list() a few seconds later, so poll
          //      for it across `appearScans` windows and attach (this is the cold-
          //      start fix: a single scan misses a row not yet written and the loop
          //      would otherwise re-POST a fresh cold provision every backoff);
          //  (b) only if it never appears did the create truly roll back — retry
          //      create with backoff (lands once a warm host exists / autoscaler
          //      caught up).
          if (typeof c.list === 'function') {
            for (let scan = 0; scan < appearScans && !silent(); scan += 1) {
              const found = (await c.list().catch(() => []))?.find((b) => b.name === name)
              if (found) {
                boxed = true
                progress.at = now()
                return await waitReadyOrDestroy(
                  found,
                  budgetMs,
                  progress,
                  pollMs,
                  acquire.signal,
                  now,
                  sleep,
                )
              }
              if (scan < appearScans - 1) await sleep(pollMs)
            }
          }
          attempt += 1
          await sleep(Math.min(pollMs * attempt, 15_000))
        }
      }
      throw new SandboxAcquireTimeoutError(
        `acquireSandbox: could not acquire a running sandbox "${name}": no progress for ${budgetMs} ms${lastErr instanceof Error ? `: ${lastErr.message}` : ''}`,
        { cause: lastErr instanceof Error ? lastErr : undefined },
      )
    } catch (error) {
      const another = error instanceof SandboxAcquireTimeoutError && !boxed
      if (!another || misses >= SAME_CAUSE_LIMIT) throw error
      await sleep(unavailablePauseMs(misses))
    }
  }
}

/** Wait for `running`. No status (minimal fakes) = ready. Terminal status throws. Any throw tears
 *  the box down (best-effort) so a box that never reaches `running` (abort, terminal status,
 *  budget) does not leak. */
async function waitReadyOrDestroy(
  box: SandboxInstance,
  silenceMs: number,
  progress: { at: number },
  pollMs: number,
  signal: AbortSignal | undefined,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<SandboxInstance> {
  let lastStatus: unknown
  try {
    for (;;) {
      throwIfAborted(signal)
      const status: unknown = (box as { status?: unknown }).status
      // A status change is progress toward running: a cold start that keeps moving is not cut.
      if (status !== lastStatus) {
        if (lastStatus !== undefined) progress.at = now()
        lastStatus = status
      }
      if (typeof status !== 'string' || status === 'running') return box
      if (TERMINAL_STATUS.has(status)) {
        throw new ValidationError(
          `acquireSandbox: sandbox ${box.id ?? '(unknown)'} is ${status}${box.error ? `: ${box.error}` : ''}`,
        )
      }
      if (now() - progress.at >= silenceMs) {
        throw new SandboxAcquireTimeoutError(
          `acquireSandbox: sandbox ${box.id ?? '(unknown)'} made no progress toward running for ${silenceMs} ms (last status: ${status}${box.error ? `: ${box.error}` : ''})`,
        )
      }
      await sleep(pollMs)
      if (typeof box.refresh === 'function') await box.refresh()
    }
  } catch (err) {
    await deleteBoxSafe(box)
    throw err
  }
}

function isRetryable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as {
    retryable?: boolean
    status?: number
    statusCode?: number
    name?: string
    message?: string
  }
  if (e.retryable === false) return false
  const status = e.status ?? e.statusCode
  if (typeof status === 'number') {
    // Without a producer's nonretryable verdict, status precedes message text:
    // known transient statuses and server faults retry; other statuses fail loud.
    return RETRYABLE_HTTP.has(status) || status >= 500
  }
  const name = e.name ?? ''
  if (name === 'TimeoutError' || name === 'ServerError' || name === 'NetworkError') return true
  const msg = e.message ?? ''
  // Transient TRANSPORT failures.
  if (
    /\b(timed out|timeout|gateway|temporarily unavailable|too many requests|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/i.test(
      msg,
    )
  ) {
    return true
  }
  // Transient PLATFORM provisioning failures thrown by `create` itself — edge data
  // plane unreachable, container-phase provision failure, or a rolled-back create.
  // Message signatures classify ONLY status-less errors (transport-level throws);
  // an error that carried a numeric status was already decided above.
  // Retry create onto a FRESH host rather than failing the whole rollout; the loop
  // stays bounded by the ready silence bound. A box that booted and then reached a
  // terminal `failed` status with a real error is NOT retried here — that's a genuine
  // fault surfaced by `waitReadyOrDestroy`, not a host blip.
  return /provision failed|edge data plane|not reachable|failed to create sandbox/i.test(msg)
}
