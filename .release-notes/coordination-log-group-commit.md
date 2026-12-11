type: patch
---
The existing FileCoordinationLog shares a durable append across concurrent events in a file-backed run. Each caller receives its acknowledgment after its ordered record has been synced under the run generation that accepted it.
