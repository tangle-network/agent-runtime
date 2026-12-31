type: patch
---
`projectPursuit` now gives one account of a nested lead at any depth, while it runs, after a kill and once settled. `usage` and `cost` hold everything its team used, `ownInference` only the turns it drove itself, and `totals.exclusiveByNode` every node's own share, nested nodes included. A figure that can still grow, or that holds an unmeasured turn, says `tokensKnown: false` or `usdKnown: false`; before, a run with nested leads could report too little and call it known.

A lead that finishes while a worker is still pending now settles with that worker's recorded floor, so the settle record and the parent's budget include it.

An unknown dollar cost under a dollar limit no longer costs a finished worker its result, nor a lead above it, also after a pause or a restart. The cost stays marked unknown and no new reservation is taken from that limit, now including the hires of a lead without a limit of its own; before, the finished work settled `down` as an infrastructure failure. `BudgetPool.reconcile` therefore no longer throws for it: read `usdKnown` and `usdLeft` from `readout()`. One case is unchanged: a manager under a dollar limit whose own turn has no price still fails and loses its answer.

`pursuitRunTotals(pursuit, runId)` gives a run's use over all its attempts, and the live page now shows that instead of the latest attempt alone. A row of `pursuit.runs` covers one attempt.

`readSettleRecord(runDir, { recount: true })` sums the journal again. Use it for records written before 7.0.0, whose `spentTotal` can hold a worker's whole budget in tokens, dollars and iterations as if it were used. When the journal was cut after the run settled, the count says `tokensKnown: false` and `spendGaps` names what is missing.

`turnCount` is no longer zero for a lead, and leaves out attempts refused before dispatch. In history written before this version, a retained lead's turns can count twice.
