type: patch
---
A transcript or tool trace that cannot be saved no longer ends the run, the worker or the lead it belongs to. Its receipt says `transcript-persistence-failed` or `trace-persistence-failed`, and the finished answer stands. Before, one such failed save stopped the whole run as `durable state unavailable`. A worker's environment is kept until its transcript is saved, which each release tries again. If that fails too, the run's result names the environment as not released. A failed save of the run's own records still stops the run, so that it can be resumed.
