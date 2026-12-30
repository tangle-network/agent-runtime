type: patch
---
An operator client can retry a steer or cancel safely. `connectRemoteSupervisorControl(...)` returns `operations`: `apply({ operationId, workerId, ifRevision, kind })` takes effect at most once per id and returns a receipt, `receipt(operationId)` reads it back from any later connection, and `ifRevision` declines the operation when the worker changed, or anyone steered or cancelled it, after `tree()` or `observe()` showed its `revision`. Receipts never contain the instruction. `operations` is absent when the connected Runtime does not support it.
