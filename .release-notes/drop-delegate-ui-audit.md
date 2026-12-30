type: major
---
Removed `delegate_ui_audit` and the `ui-auditor` profile. To judge a page, use `agent-eval page-judge`.

Gone from `/mcp`: `DelegateUiAuditArgs`, `DelegateUiAuditConfig`, `DelegateUiAuditRoute`, `UiAuditLensFilter`, `UiAuditorDelegate`, `UiAuditorDelegationOutput` and the `createMcpServer` option `uiAuditorDelegate`. Gone from `/profiles`: `UiAuditCapture`, `UiAuditCaptureRequest`, `UiAuditOutput`, `UiAuditTask`, `UiAuditViewport`, `UiFinding`, `UiFindingScreenshot`, `UiFindingSeverity`, `UiLens`, `buildAuditorSystemPrompt`, `parseAuditorEvents`, `LENS_BRIEFS` and `SHARED_AUDITOR_RULES`.

To migrate, delete the `uiAuditorDelegate` option and these imports. Your saved delegation history needs no change: `delegation_status` and `delegation_history` still read `ui-auditor` records, whose arguments and output are now typed as plain JSON objects. `SubmitInput.profile` no longer accepts `ui-auditor`, so new work cannot be filed under it. Code that switches on `DelegationResultPayload` keeps its three cases.

`agent-runtime-mcp` and `createMcpServer` now serve `delegation_status`, `delegation_history` and `delegate_feedback` only over a queue: pass `queue`, or set `AGENT_RUNTIME_DELEGATION_STATE_FILE`. `delegate_ui_audit` was the only built-in tool that queued work, so without one they could only answer that there is none.
