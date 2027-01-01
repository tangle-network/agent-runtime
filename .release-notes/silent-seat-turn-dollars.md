type: patch
---
A subscription turn that finished without reporting any use now leaves the run's dollars marked as incomplete: `usdKnown: false`, and `usd` beside `tokens` in `spendGaps`. Before, only its tokens were named, while a dollar limit (`maxUsd`) already closed on it. `projectPursuit` now marks the dollars of a subscription turn that failed without reporting its use in the same way, as the run's result already did. What a limit counts is unchanged.
