type: patch
---
The Router price copy that prices tokens no provider billed (subscription seats, harnesses that report no cost) is refreshed from Router commit 21ae073ba8 (2026-12-02). No rate changed since the previous copy at d4b4719772; the refresh resets the release gate's three-day freshness check (`sync-router-prices.mjs --max-age-days 3`).
