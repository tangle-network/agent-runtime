---
type: patch
---

`spawn_worker` and `cancel_worker` now answer only after their effect is on disk. If the Runtime process dies right after the answer, the next one knows the worker it started, and tells a cancelled worker to stop again. Before, such a cancellation could be lost, and the worker ran on and cost money.
