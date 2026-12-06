type: patch
---
The Router price copy (`src/pricing/router-prices.generated.ts`) is now committed exactly as `scripts/sync-router-prices.mjs` renders it, with Biome leaving it unformatted, so refreshing it needs only node and git; its prices and the Router commit it names are unchanged.
