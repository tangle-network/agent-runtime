type: patch
---

A worker that can write to its siblings (`peerMail`) keeps its open turn when the run's process is replaced. Its mail address was a random path held only in memory and part of the request a replay must match, so every such replay failed with "retained run intent conflicts with replay material". The address is no longer part of that request, and with `coordination.authentication.signingKeys` it stays the same across processes, so a recovered worker still reads and sends mail.

The machine size a `spawn_worker` call asked for is now journaled and asked for again on recovery, and it applies to workers that lead workers of their own.

A replay that does conflict names the parts of the request that differ, never their values, and counts toward `same-cause-attempts` whatever its siblings are doing, so the worker ends after a few tries and its lead reads why.
