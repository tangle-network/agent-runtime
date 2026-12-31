type: major
---
Removed the delegation queue and the three MCP tools that read it: `delegation_status`, `delegation_history` and `delegate_feedback`. Once `delegate_ui_audit` was gone, nothing in this package could put work in the queue, so the tools could only show old records. `delegate` is unchanged: it answers in its own call and never used the queue.

**No deprecation release came first.** 16 of these exports were marked `@stable`, and `docs/STABILITY.md` promises a release with `@deprecated` before a removal. We skipped it because the package itself can no longer fill the queue, and no Tangle repository does. If your own code calls `DelegationTaskQueue.submit`, stay on 17.x until you have moved that work to `supervise`.

**What to change**
- Options of `createMcpServer`: delete `queue`, `feedbackStore` and `traceContext`. The server it returns has no `queue` or `feedbackStore`.
- `AGENT_RUNTIME_DELEGATION_STATE_FILE`: unset it. `agent-runtime-mcp` still starts with it, prints one line that it has no effect, and neither reads nor changes the file. `AGENT_RUNTIME_DELEGATION_STATE_RECOVER` and `AGENT_RUNTIME_DELEGATION_RETAIN_TERMINAL` have no effect either.
- To follow work while it runs, start it with `supervise` and a `runDir`. In code, read it with `readRunState` and `runEvidence` from `/durable`. For an agent, start `agent-runtime-mcp` with `MCP_ENABLE_EVENTS=1` and `AGENT_RUNTIME_EVENTS_ROOT_STREAM` set to that `runDir` as an absolute path, which serves the `events_*` tools. With a relative path the server stops and asks for `AGENT_RUNTIME_EVENTS_JOURNAL`.
- To rate a result, keep the rating in your own store. There is no replacement for `delegate_feedback`.
- Your old records are in the JSON file you named, under `records`. You need no server to read them. A record still marked `pending` or `running` was interrupted: the old server changed it to `failed` at its next start, and now nothing does.

`agent-runtime-mcp` no longer reads `TRACEPARENT`, `TRACE_ID` or `PARENT_SPAN_ID`: it only wrote them on queue records. It also no longer prints that it exports loop topology, which `delegate` never did.

**Gone from `/mcp`**
- Marked `@stable`: `DelegationArgs`, `DelegationPersistenceError`, `DelegationRecord`, `DelegationResumeContext`, `DelegationResumeDriver`, `DelegationResumeTick`, `DelegationRunContext`, `DelegationStore`, `DelegationTaskQueue`, `DelegationTaskQueueOptions`, `FeedbackEvent`, `FeedbackStore`, `FileDelegationStore`, `FileDelegationStoreOptions`, `SubmitInput`, `SubmitOutput`.
- Others: `CoderOutput`, `DelegateCodeArgs`, `DelegateCodeConfig`, `DelegateResearchArgs`, `DelegateResearchConfig`, `DelegationError`, `DelegationFeedbackSnapshot`, `DelegationHistoryArgs`, `DelegationHistoryEntry`, `DelegationProgress`, `DelegationResultPayload`, `DelegationStatus`, `DelegationStatusResult`, `DelegationTraceSpan`, `FeedbackRating`, `FeedbackRefersTo`, `ResearchOutputShape`.

`runTaskQueue` in `/task-queue` is a different thing and stays.
