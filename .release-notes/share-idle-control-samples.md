type: patch
---
Managers polling the same control inbox in one timer cycle share a file metadata check. Turn boundaries, delivery retries and shutdown still read the current state.
