type: patch
---
Managers can return a supported worker's hand-in with `steer_agent` and read each revision by its own worker ID. Dedicated Sandbox providers can retain the stopped workspace for review.

On a provider backend, an explicit `spawn_worker` with `continuity: 'resume'` now needs a verified workspace and conversation. Without one it is refused with the saved assignment and result, where it used to start in an empty workspace. A Bridge or custom worker that reopens its own session still does, and the reply says that Runtime did not verify it.

A `continuity: 'resume'` graph route keeps working as before without `backend.reviewSandbox`: the target gets a new environment and the earlier session. The ledger row's `reason` now says what was not kept. Set `onResumeUnavailable: 'refuse'` on the route to end the flow instead, or `'fresh'` to start the target over.

A sandbox whose stop and delete both go unconfirmed no longer holds its worker slot for the rest of the run. `workerCapacity.unconfirmed` and `teardownUnconfirmed` name it. A failed write of a cleanup record or of a hand-in's file record is reported and leaves finished results in place.
