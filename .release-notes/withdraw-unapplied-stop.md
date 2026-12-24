type: patch
---
`withdrawRunCancel`, exported from `./durable`, takes back a run cancel that no supervisor applied. A cancel request outlives the supervisor it was written for, so the next start of the run applied it and ended a run its operator meant to continue. The withdrawal names an operator and a reason, keeps the request under `cancellations/withdrawn/`, and refuses while a supervisor may hold the run, once any supervisor answered the request, and for a settled run.
