type: patch
---
`spawn_worker` now asks a manager to give a `goodWhen` command for every worker whose output a program can test. Its description says the command must fail on missing or wrong output and pass on a correct "nothing found" report, and that a criterion alone is recorded as not judged unless the run's `judgeWorker` reads it. No behavior changes.
