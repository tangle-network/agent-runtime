type: patch
---
Two additions for clients that watch and stop runs from outside.

- `connectRemoteSupervisorControl(...).steer` returns `held: true` when Runtime keeps the message for a worker that has not started. It reaches the worker when it starts, so do not send it again. Runtime always sent this field; the client dropped it.
- `handle.result({ signal, cancelOperationId })` stops waiting when the signal aborts: it cancels the run under that id, waits until the provider confirms that the run ended and rejects with the signal's reason. If that is not confirmed within `native-stop-seconds`, it rejects with an `AggregateError` that holds that reason and why.
