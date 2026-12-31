/**
 *
 * Trace context propagation across process-spawn boundaries.
 *
 * The standard wire is W3C `TRACEPARENT` (`00-<32 hex trace id>-<16 hex span id>-<2 hex flags>`),
 * which OTel SDKs, collectors and the Claude Code harness read at spawn. The older
 * `TRACE_ID` / `PARENT_SPAN_ID` pair is written beside it.
 *
 * @experimental
 */

import * as traceContract from '@tangle-network/agent-trace-contract'

export interface TraceContext {
  /** Trace id the child joins. */
  traceId: string
  /** Span the child's spans hang under. */
  parentSpanId?: string
}

/**
 * Build env vars to pass to a child subprocess so it inherits the current trace context.
 *
 * Writes BOTH conventions (see the module doc): `TRACEPARENT` carries the W3C-hex ids — mapped
 * through agent-trace-contract's `toW3CTraceId`/`toW3CSpanId` (dashed hex passes through dash-stripped, a
 * human id is derived through the contract's `deriveHexId`), the SAME normalization every emitted
 * span uses, so both spellings and the parent's own spans all name ONE trace — and the legacy
 * pair carries the caller's ids verbatim. `TRACEPARENT` needs a parent span id by grammar; when
 * the context has none, the legacy pair still propagates the trace id alone.
 */
export function traceContextToEnv(ctx: TraceContext): Record<string, string> {
  const env: Record<string, string> = { TRACE_ID: ctx.traceId }
  if (ctx.parentSpanId) env.PARENT_SPAN_ID = ctx.parentSpanId
  if (ctx.parentSpanId) {
    env.TRACEPARENT = `00-${traceContract.toW3CTraceId(ctx.traceId)}-${traceContract.toW3CSpanId(ctx.parentSpanId)}-01`
  }
  return env
}

/**
 * Merge a spawned child's environment from lowest to highest precedence — ambient env, the
 * recorder's stamped trace env, the caller's own overrides — while keeping the ONE cross-key
 * invariant a plain spread cannot: `TRACEPARENT` and the legacy pair must name the SAME trace.
 * A caller override that declares `TRACE_ID` / `PARENT_SPAN_ID` without its own `TRACEPARENT`
 * would otherwise keep the recorder's W3C wire — the child would join the caller's trace on the
 * legacy pair and the RECORDER's on the standard one. The dual-write is performed on the
 * caller's behalf: the merged `TRACEPARENT` is rebuilt from the merged legacy pair through the
 * same {@link traceContextToEnv} derivation (`deriveHexId` for human ids), or dropped when no
 * parent span id survives the merge (the W3C grammar requires one).
 */
export function mergeTraceEnv(
  ambient: Record<string, string | undefined>,
  traceEnv: Record<string, string>,
  overrides?: Record<string, string>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {
    ...ambient,
    ...traceEnv,
    ...(overrides ?? {}),
  }
  const overridesIdentity =
    overrides !== undefined &&
    overrides.TRACEPARENT === undefined &&
    (overrides.TRACE_ID !== undefined || overrides.PARENT_SPAN_ID !== undefined)
  if (!overridesIdentity) return merged
  delete merged.TRACEPARENT
  if (merged.TRACE_ID !== undefined) {
    const rewritten = traceContextToEnv({
      traceId: merged.TRACE_ID,
      ...(merged.PARENT_SPAN_ID !== undefined ? { parentSpanId: merged.PARENT_SPAN_ID } : {}),
    })
    if (rewritten.TRACEPARENT !== undefined) merged.TRACEPARENT = rewritten.TRACEPARENT
  }
  return merged
}
