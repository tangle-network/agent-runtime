type: patch
---
A supervisor's memory no longer grows with everything its agents stream. The events and tool calls of a turn go to the run's files as they arrive, and a finished turn is read from its stored result; memory keeps where each item is. Stored results keep their bytes and addresses. `ResultBlobStore` has an optional `openList`, which the file store implements and which returns a `StoredListWriter`: a store without it leaves the turn in memory, as before.
