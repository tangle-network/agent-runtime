type: patch
---
`projectPursuit` now gives one account of a nested lead at any depth, while it runs, after a kill and once settled. `usage` and `cost` hold everything its team used, `ownInference` only the turns it drove itself, and `totals.exclusiveByNode` every node's own share, nested nodes included. A figure that can still grow, or that holds an unmeasured turn, says `tokensKnown: false` or `usdKnown: false`; before, a run with nested leads could report too little and call it known.

A lead that finishes while a worker is still pending now settles with that worker's recorded floor, so the settle record and the parent's budget include it. Under a dollar limit such a lead now ends `down` when the worker's cost is unknown, as it already did for a worker that failed with an unknown cost.

`turnCount` is no longer zero for a lead, and leaves out attempts refused before dispatch. In history written before this version, a retained lead's turns can count twice.
