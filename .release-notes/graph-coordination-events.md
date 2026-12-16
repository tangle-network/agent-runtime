type: patch
---
Graph runs now accept the same `onCoordinationEvent` callback as ordinary supervision. Runtime waits for the caller to commit each record before applying the graph's own routing.
