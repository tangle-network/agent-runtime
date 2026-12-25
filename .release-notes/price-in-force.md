type: patch
---

`priceTokens` now uses the price in force on the date of the Router catalog it was copied from. Before, a model with a dated price change could be copied at the wrong one: Gemini 4 Argon stayed at the rate that ended on 30 November 2026, half of what the Router charges, and Gemini 3.8 Flash already carried the rate that starts on 1 January 2027. Work whose provider reports no cost is estimated from these prices. Ordinary dollar limits do not count an estimate, but a subscription session's `maxUsd` is checked against them, so there a limit on Argon let through about twice the list price it named.
