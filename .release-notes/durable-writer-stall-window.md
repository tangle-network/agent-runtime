type: patch
---
A durable-writer call now fails only when the writer finishes no operation for its stall window (180 s, or `AGENT_RUNTIME_DURABLE_WRITER_STALL_MS`). A run no longer loses a driver attempt because its writes queued behind a slow but working disk.
