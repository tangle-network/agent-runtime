type: patch
---

A run's record can now say a worker's output was bad. A manager names what would show the work is good with `goodWhen` on `spawn_worker` (a command, a one-sentence criterion, or both), and the run's `judgeWorker` answers before the worker's environment is released. The worker's `settled` record and its manager then carry `judgement`: `pass`, `fail` or `not-judged`, with the reason and who judged. `valid`, `score`, selection and retries do not change. `steer_agent` takes an optional `expect`, recorded with the instruction, for what the steer should change and by when.
