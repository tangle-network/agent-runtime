type: patch
---
A Bridge worker that is stopped before its first reply arrives keeps its native record (`harnessTranscript`). Runtime read the run's digest before it asked the Bridge to cancel, although the answer to that cancel names it, and reported `capture-failed`.
