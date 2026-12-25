type: patch
---

A call the provider refuses because the payer's balance or budget is too low (HTTP 402 with a code such as `balance_below_useful_answer` or `insufficient_balance`) now ends as `budget-exhausted` at its first refusal, instead of using up the retries for transient failures. A root with `driverRetry.pauseRootStops` pauses instead: 2 seconds at first, doubling to 60 minutes, and a steer ends the pause. The provider's code and figures stay in the attempt's error. A 402 with any other code is handled as before.
