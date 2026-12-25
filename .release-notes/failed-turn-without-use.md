type: patch
---

One failed turn no longer ends a subscription run that has a dollar limit. When a turn fails or is cut off and its harness reports no use, only that turn fails: the agent tries again, or its lead hears why, and the run goes on. Before, the unknown use closed the limit for the whole run.

The turn's use stays unknown and is never counted as zero. Its receipt in `subscriptionTurns` has no `usd` and says `failed: true` (new and optional), and the run's total says `tokensKnown: false` and `usdKnown: false`. A subscription bills nothing for such a turn, and the limit goes on counting every turn that reports its use. The list price of the lost turn is missing from that count, so only a spend whose every receipt has a `usd` shows that a limit was kept. A turn that finishes without reporting its use still closes the limit, and so does an unknown bill.
