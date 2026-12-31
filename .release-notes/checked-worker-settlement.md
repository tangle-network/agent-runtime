type: patch
---
A worker that has execution seats or product tools of its own, and a completion check, now gives up its machine when it settles; since 6.0.0 the machine stayed on until its provider ended it. When such a worker is recovered after a restart, its completion check now decides the result as it does without a restart; since 0.307.0 the recovered worker settled on its harness's own verdict, or on none, and the check never ran.
