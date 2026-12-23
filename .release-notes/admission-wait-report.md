type: patch
---
`observe_agent`, the tree and event views and the `spawn_worker` outcome now say why a waiting worker has not started: its admission `gate` (`slot`, `budget` or `seat`) and, for a model seat, the `resumeAt` when that seat reopens, next to the worker's own `deadlineAt`. When the seat reopens after that deadline they add `willRunInThisRun: false` and a `waitNote`, so a manager can cancel the worker or do the work itself instead of steering a worker that cannot act in this run.
