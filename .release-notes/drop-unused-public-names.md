type: major
---
Removed four more public names. No Tangle repository uses them, and nothing inside this package did either, apart from its own package check.

- `readTraceContextFromEnv`, `createPropagatingTraceEmitter` and `TraceContext` from `/mcp`: the delegation server was their only user. To export the trace of a loop, use `createOtelExporter` and `buildLoopOtelSpans` from the root. To put a supervised run into your own trace, pass `otel: { traceId, parentSpanId }` to `supervise`. These spans no longer carry `tangle.trace.unpropagated`.
- `parseCandidateProfileMaterialization` from `/intelligence`: `verifyCandidateExecutionEvidence` makes the same check on the evidence it reads. `/intelligence` is marked `@stable`, and this name also goes without a deprecation release first.

Runtime also stops writing the old trace pair. A worker's environment gets `TRACEPARENT` without `TRACE_ID` and `PARENT_SPAN_ID`, and a request to CLI Bridge gets `traceparent` without `x-trace-id` and `x-parent-span-id`. Earlier Runtime versions and CLI Bridge have read the standard name first since August. A `cli` worker that gets a new `TRACEPARENT` no longer inherits an older pair from its supervisor's environment. If your worker reads the pair, read `TRACEPARENT`. If you set the pair in the `env` of a `cli` backend to choose the worker's trace, set `TRACEPARENT` there. A `workerTrace` function must now return a `parentSpanId`.
