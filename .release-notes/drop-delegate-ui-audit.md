type: major
---
Removed `delegate_ui_audit` and the `ui-auditor` profile. To judge a page, use `agent-eval page-judge`.

Gone from `/mcp`: `DelegateUiAuditArgs`, `DelegateUiAuditConfig`, `DelegateUiAuditRoute`, `UiAuditLensFilter`, `UiAuditorDelegate`, `UiAuditorDelegationOutput` and the `createMcpServer` option `uiAuditorDelegate`. Gone from `/profiles`: `UiAuditCapture`, `UiAuditCaptureRequest`, `UiAuditOutput`, `UiAuditTask`, `UiAuditViewport`, `UiFinding`, `UiFindingScreenshot`, `UiFindingSeverity`, `UiLens`, `buildAuditorSystemPrompt`, `parseAuditorEvents`, `LENS_BRIEFS` and `SHARED_AUDITOR_RULES`.

To migrate, delete the `uiAuditorDelegate` option and these imports. Your saved delegation history needs no change: `delegation_status` and `delegation_history` still read `ui-auditor` records, whose arguments and output are now typed as plain JSON objects. `SubmitInput.profile` no longer accepts `ui-auditor`, so new work cannot be filed under it. Code that switches on `DelegationResultPayload` keeps its three cases.

`createMcpServer` now serves `delegation_status` and `delegation_history` only when you pass `queue`, and `delegate_feedback` when you pass `queue` or `feedbackStore`. `agent-runtime-mcp` serves all three when `AGENT_RUNTIME_DELEGATION_STATE_FILE` names a state file. `delegate_ui_audit` was the only built-in tool that queued work, so without a queue the first two could only answer that there is none. To keep collecting ratings without a queue, pass a `feedbackStore`; the in-memory default alone no longer serves the tool.
