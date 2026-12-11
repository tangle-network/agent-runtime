type: patch
---
Concurrent coordination events in a file-backed run share a durable append. Each caller receives its acknowledgment after its ordered record has been synced under the run generation that accepted it.
