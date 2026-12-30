type: patch
---
Managers can return a supported worker's hand-in with `steer_agent` and read each revision by its own worker ID. Dedicated Sandbox providers can retain the stopped workspace for review.

**Changed behavior:** on a provider backend, `spawn_worker` with `continuity: 'resume'` is now refused unless Runtime can verify the earlier workspace and conversation. Before, it reported success and reopened the session in a new environment, without the earlier worker's files. The refusal says so, carries the saved assignment and result with any archived file references, and names the ways on: a fresh worker briefed from them, or `steer_agent` while Runtime holds the finished worker, which needs `backend.reviewSandbox`. A Bridge or custom worker still reopens its own session, and the reply's `continuityNote` says that Runtime did not verify it.

A `continuity: 'resume'` graph route and a declared resume default work as before without `backend.reviewSandbox`: the target gets a new environment and the earlier session, or starts fresh when this process holds no session. The ledger row's `reason` or the spawn reply now says what was not kept. Set `onResumeUnavailable: 'refuse'` on a route to end the flow instead.

A sandbox whose stop and delete both go unconfirmed no longer holds its worker slot for the rest of the run. The slot waits two minutes for the stop (`hand-in-stop-seconds`), and the stop itself goes on to the Sandbox SDK's snapshot limit, so a slow machine still stores the declared files. Runtime deletes the sandbox only after that. `workerCapacity.unconfirmed` and `teardownUnconfirmed` name one that is left. A run that parks first deletes the sandboxes it holds for a return.

When the declared files were not published, the handoff's `files` status is `not-published` with the reason, and says whether the sandbox was deleted.

A failed write of a cleanup record is retried twice, then reported through the `agent.record` hook. The finished results stand, and `teardownUnconfirmed` names the worker if the record is still missing at the end.
