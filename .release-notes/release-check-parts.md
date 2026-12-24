type: patch
---
`release:check` is now four scripts, `release:check:package`, `release:check:latency`, `release:check:suite` and `release:check:queues`, which it runs in order. Each can be gated by itself, so a release is checked on several hosts at once and a failed part is run again alone.
