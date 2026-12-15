type: patch
---
Runtime now recovers tool actions from both generations of Codex exec recordings. It keeps the actual search query when a start arrives empty and marks declined calls and explicit tool failures in progress events.
