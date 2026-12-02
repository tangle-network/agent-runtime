---
type: patch
---
Confirming a released box no longer stops honouring the host's 503 Retry-After at a fixed 180 s, nor clamps one Retry-After to 60 s: both are now settings on `SupervisorOpts.retainedResume` (`retryBudgetMs`, `maxRetryAfterMs`), unlimited unless a caller sets them, so the run's own deadline ends the wait. `minRetryWaitMs` keeps its 1 s default so a Retry-After of 0 cannot loop on the shared Sandbox API. A retirement now names every answer, including a single one.
