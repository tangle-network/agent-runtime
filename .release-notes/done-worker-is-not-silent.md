type: patch
---
A lead is no longer told that a worker "has shown no activity and may be stuck" while the worker is done and Runtime saves its transcript, checks its work or deletes its environment. Such a worker no longer counts as `stalled` in `observe_agent`, for the wake of a waiting lead, for the stall rule or for the stop after its time box.
