type: patch
---
A paused worker's journal row now carries the deadline its pause moved it to (`paused.deadlineAt`, and `deadlineAt` on the unavailable driver attempt), so a run's records show the worker's clock stopping while its provider is paused.
