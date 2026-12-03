type: patch
---
Reconcile an exact native cancellation after a provider restart. Runtime checks the original execution before replaying its cancellation and preserves its source when cleanup cannot confirm the process has ended.
