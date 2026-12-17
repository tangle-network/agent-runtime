type: patch
---
When a graph resumes after multiple interruptions, a check with an initially unknown profile now stops if its committed receipt is missing or changed. An intact receipt still replays without running the command again.
