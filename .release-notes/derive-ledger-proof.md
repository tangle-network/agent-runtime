type: patch
---
Derivation ledger fixes: a waiter arms its wakeup and waits for its `LISTEN` before reading a key, so a publish that lands during the read wakes it at once instead of after a poll; a holder whose publish is refused stops its heartbeat; several processes can open one Postgres table set at the same time; and `lineage.descendantsOf` returns only keys that have a derivation row. The derive proofs (two-process contention with a holder paused past its lease, failure classes, the graph replay across run ids and lineage) now run on Postgres as well as SQLite.
