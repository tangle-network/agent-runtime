type: patch
---
Runtime limits on calls that report progress now bound silence, not total time: `accepted-result-silence-seconds`, `retained-tail-replay-silence-seconds`, `release-checkpoint-cleanup-silence-seconds` and `sandbox-ready-silence-seconds` (renamed from their `-seconds`/`-grace-seconds` forms, same defaults). A silent bridge route probe on a driver turn is asked again instead of refusing the turn, and an awaited durable write records an `AGENT_RUNTIME_DURABLE_WRITER_STALL` warning and keeps waiting instead of failing.
