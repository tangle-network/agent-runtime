type: major
---
Removed `delegate_ui_audit` and the `ui-auditor` profile. To judge a page, use `agent-eval page-judge`.

Gone from `/mcp`: `DelegateUiAuditArgs`, `DelegateUiAuditConfig`, `DelegateUiAuditRoute`, `UiAuditLensFilter`, `UiAuditorDelegate`, `UiAuditorDelegationOutput` and the `createMcpServer` option `uiAuditorDelegate`. Gone from `/profiles`: `UiAuditCapture`, `UiAuditCaptureRequest`, `UiAuditOutput`, `UiAuditTask`, `UiAuditViewport`, `UiFinding`, `UiFindingScreenshot`, `UiFindingSeverity`, `UiLens`, `buildAuditorSystemPrompt`, `parseAuditorEvents`, `LENS_BRIEFS` and `SHARED_AUDITOR_RULES`.

To migrate, delete the `uiAuditorDelegate` option and these imports. The tools that read its saved results are gone too: see the delegation queue entry in this release.
