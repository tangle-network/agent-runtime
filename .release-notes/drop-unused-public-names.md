type: major
---
Removed four more public names. No Tangle repository uses them, and nothing inside this package did either, apart from its own package check.

- `readTraceContextFromEnv`, `createPropagatingTraceEmitter` and `TraceContext` from `/mcp`: the delegation server was their only user. To export the trace of a loop, use `createOtelExporter` and `buildLoopOtelSpans` from the root. To put a supervised run into your own trace, pass `otel: { traceId, parentSpanId }` to `supervise`. These spans no longer carry `tangle.trace.unpropagated`.
- `parseCandidateProfileMaterialization` from `/intelligence`: `verifyCandidateExecutionEvidence` makes the same check on the evidence it reads. `/intelligence` is marked `@stable`, and this name also goes without a deprecation release first.
