type: patch
---
A transcript or tool trace that cannot be saved no longer ends the run. Its receipt says `transcript-persistence-failed` or `trace-persistence-failed`, and the run goes on. Before, one such failed save stopped the whole run as `durable state unavailable`. A worker whose transcript could not be saved is reported as not settled, with its committed answer readable. Its environment is kept until the release has saved the transcript. A failed save of the run's own records still stops the run, so that it can be resumed.
