type: patch
---
A rate limit during the first retained dispatch leaves the original attempt pending. Observation of an already dispatched execution can still wait and retry its reads.
