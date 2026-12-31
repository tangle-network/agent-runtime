type: patch
---
A dollar limit (`maxUsd`) now follows one rule: once its dollars are used up or can't be known, nothing below it starts new paid work, and finished work keeps its result.

- A cost counts against every limit above it as soon as it is reported, also while the lead it ran under is still running. Before, a lead without a limit of its own kept hiring past the limit above it, and its workers without a price closed that limit only when the lead settled.
- A manager's running turn ends, but no further turn starts, with or without a `maxUsd` of its own. Running workers finish first; a hire that still waited for a slot is refused, and so are analyst lenses, free ones included.
- A manager whose finished turn has no known cost keeps its answer. Before, the run ended `driver-failed`. A turn that broke off still ends as its failure.
- A subscription model without a catalog price is refused before its first turn under any dollar limit, not only under one of its own.
- `scope.budget.usdStop`, `DriverAttemptRecord.dollarLimit`, the refusal of a hire (`dollarLimit`) and the manager's error name the limit that closed. A team can pass a limit only by the work that was running when it closed.

A run without a dollar limit is unchanged.

`projectPursuit` now names the run's root in `spendGaps` when its own turns have unmeasured use. `readSettleRecord(runDir, { recount: true })` also notices a cut journal that lost only dollars: it says `usdKnown: false` and leaves the tokens known.
