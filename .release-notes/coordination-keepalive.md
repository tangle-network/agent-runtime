type: patch
---
Reduce connection resets when a coordination client reuses an idle HTTP socket after an event loop stall. The listener allows extra time for queued bytes without retrying a tool call or extending its execution deadline.
