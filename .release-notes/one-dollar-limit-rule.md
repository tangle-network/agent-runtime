type: patch
---
A dollar limit (`maxUsd`) now follows one rule: once its dollars are used up or can't be known, nothing below it starts new paid work, and finished work keeps its result.

- A cost counts against every limit above it as soon as it is reported, also while the lead it ran under is still running. Before, a lead without a limit of its own kept hiring past the limit above it, and its workers without a price closed that limit only when the lead settled.
- A manager's running turn ends, but no further turn starts, with or without a `maxUsd` of its own. Running workers finish first; a hire that still waited for a slot is refused, and so are analyst lenses, free ones included.
- A manager whose finished turn has no known cost keeps its answer. Before, the run ended `driver-failed`. A turn that broke off still ends as its failure.
- A subscription model without a catalog price is refused before its first turn under any dollar limit, not only under one of its own. The refusal says which setting asks for the price.
- A subscription turn whose exact price is open, because its cache split, its requests or a part of its count is missing, no longer closes the limit. The limit counts the highest price the reported tokens can have, and the refusal names that part. Reports are unchanged: `usdKnown: false`, and only exact prices as dollars.
- A turn that waits for a machine is not sent when the limit closed during the wait. What a worker used, known or not, counts before the cleanup that frees its machine, also when it was cancelled or its provider reported no use at all, so the hire that waited for that place is refused. A worker that reports an unknown cost while it runs, as an interactive one does, closes the limit at that moment.
- A restart that loses a worker without its own `maxUsd` closes every limit above it for good. Give each worker a `maxUsd`.
- `scope.budget.usdStop`, `DriverAttemptRecord.dollarLimit`, the refusal of a hire (`dollarLimit`) and the manager's error name the limit that closed. A team can pass a limit only by the work that was running when it closed.

A run without a dollar limit is unchanged.

`projectPursuit` now names the run's root in `spendGaps` when its own turns have unmeasured use. `readSettleRecord(runDir, { recount: true })` also notices a cut journal that lost only dollars: it says `usdKnown: false` and leaves the tokens known.
