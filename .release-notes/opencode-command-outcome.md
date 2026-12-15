type: patch
---
Runtime now reports failed and interrupted OpenCode shell commands even when the tool part finished normally. Streams and traces keep the recorded exit code and output. Older records without an exit keep the tool's reported outcome.
