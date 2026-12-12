type: patch
---
Cancelling a manager now waits for descendant teardown and usage accounting within the existing cleanup deadline. Concurrent cancellations no longer lose late journal entries to another acknowledgement.
