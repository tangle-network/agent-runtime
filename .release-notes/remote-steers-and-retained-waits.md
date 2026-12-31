type: patch
---
Three additions for clients that watch and stop runs from outside.

- `connectRemoteSupervisorControl(...).steer` returns `held: true` when Runtime keeps the message for a worker that has not started. It reaches the worker when it starts, so do not send it again. Runtime always sent this field; the client dropped it.
- `startRetainedRun({ dispatchTimeoutMs })` limits how long the provider may take to answer the dispatch. After it the start rejects with an error named `RetainedRunDispatchTimeoutError`. The dispatch is not aborted and the environment stays, because the run may have started: recover it with `recoverRetainedRun`. Without the option nothing changes.
- `handle.result({ signal, cancelOperationId })` stops waiting when the signal aborts: it cancels the run under that id, waits for the provider's answer and rejects with the signal's reason. If the cancellation is not confirmed, it rejects with an `AggregateError` that holds that reason and why.
