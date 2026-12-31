/**
 * Trace context handed to a spawned worker so one supervised tree spans machines: W3C `TRACEPARENT`
 * in the worker's environment, or the `traceparent` header for a bridge worker. Its span is the
 * spawning node's (`parentId`): at depth 0 the run root, otherwise the driver child, and the only
 * span that exists when the child's `ExecutorContext` is built. With `SuperviseOptions.otel` unset,
 * {@link workerTraceEnv} is empty and spawn environments stay byte-identical. `Scope` stamps
 * registry children. `supervise({ backend })` must pass the same seam into `workerFromBackend` or
 * the front door stamps nothing. Precedence is ambient `process.env`, then this stamp, then
 * `CliSeam.env`. Ambient ids do not win; join an outer trace with `SupervisorSpanOptions.traceId`
 * and `parentSpanId`. `cli`, `sandbox`, and `bridge` propagate. `router`, `router-tools`,
 * `cli-worktree`, `cli-in-place`, and `provider` have no worker environment channel and do not.
 */

import { toW3CSpanId, toW3CTraceId } from '@tangle-network/agent-trace-contract'
import type { ExecutorConfig } from './runtime'

/**
 * The census above, as a value the compiler checks. `satisfies` against every `ExecutorConfig`
 * discriminant means an EIGHTH backend arm cannot be added without classifying it here — the prose
 * alone could go stale silently, which is the failure this table exists to prevent.
 *
 * `true` = the arm has a real channel to the worker (environment or transport headers) and stamps
 * the context. `false` = it has none today; it is honestly unpropagated rather than silently
 * dropping.
 */
export const WORKER_TRACE_PROPAGATION = {
  cli: true,
  sandbox: true,
  router: false,
  'router-tools': false,
  bridge: true,
  'cli-worktree': false,
  'cli-in-place': false,
  provider: false,
} as const satisfies Record<ExecutorConfig['backend'], boolean>

/**
 * Seam key the `Scope` seeds a worker's trace context under on each child's `ExecutorContext.seams`.
 * Single-sourced here so the scope and every backend agree on it without a circular import — the
 * same arrangement `nestedScopeSeamKey` uses.
 */
export const workerTraceSeamKey = 'worker-trace'

/**
 * Resolve the trace context a worker spawned BY `spawningNodeId` should inherit. `undefined` means
 * this run records no spans, so nothing is stamped. Supplied by
 * `SupervisorSpanRecorder.workerTrace` and threaded to the scope as `SupervisorOpts.workerTrace`.
 */
export type WorkerTraceResolver = (
  spawningNodeId: string,
) => { traceId: string; parentSpanId: string } | undefined

/** The trace and span a worker's own spans hang under. */
export type TraceContext = NonNullable<ReturnType<WorkerTraceResolver>>

/**
 * What the two readers below need off an `ExecutorContext` — its seam bag, and nothing else.
 * Structural (not an `ExecutorContext` import) so this module stays free of the keystone type
 * surface, and exported because it is part of a public signature.
 */
export interface WorkerTraceSeamCarrier {
  readonly seams: Readonly<Record<string, unknown>>
}

/**
 * Read the inherited trace context off an `ExecutorContext`, or `undefined` when the run records no
 * spans. Fails CLOSED on a malformed seam value (returns `undefined`) rather than stamping a
 * half-formed id that would produce an unjoinable orphan span downstream.
 */
export function readWorkerTraceContext(ctx: WorkerTraceSeamCarrier): TraceContext | undefined {
  const seam = ctx.seams[workerTraceSeamKey]
  if (seam === undefined || seam === null || typeof seam !== 'object') return undefined
  const { traceId, parentSpanId } = seam as { traceId?: unknown; parentSpanId?: unknown }
  if (typeof traceId !== 'string' || traceId.length === 0) return undefined
  if (typeof parentSpanId !== 'string' || parentSpanId.length === 0) return undefined
  return { traceId, parentSpanId }
}

/**
 * `TRACEPARENT` for a worker's environment, or nothing when the run records no spans, which keeps
 * the untraced path byte-identical. The ids are normalized as every emitted span normalizes them.
 * Merge it BELOW the caller's own seam env so a deliberately set id wins.
 */
export function workerTraceEnv(ctx: WorkerTraceSeamCarrier): Record<string, string> {
  const traceContext = readWorkerTraceContext(ctx)
  if (!traceContext) return {}
  const { traceId, parentSpanId } = traceContext
  return { TRACEPARENT: `00-${toW3CTraceId(traceId)}-${toW3CSpanId(parentSpanId)}-01` }
}

/** The same context as {@link workerTraceEnv}, as request headers for a cli-bridge worker. */
export function workerTraceHeaders(ctx: WorkerTraceSeamCarrier): Record<string, string> {
  const { TRACEPARENT: traceparent } = workerTraceEnv(ctx)
  return traceparent === undefined ? {} : { traceparent }
}
