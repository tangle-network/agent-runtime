type: patch
---

A call the provider refuses because the payer's balance or budget is too low (HTTP 402 with a code such as `balance_below_useful_answer` or `insufficient_balance`) no longer uses up the retries for transient failures. The provider refuses it both when the money is gone and when another call only holds it, so Runtime asks the run which it is:

- While another agent of the run is at work, a refused root or lead waits and asks again: after 2 seconds, doubling to 5 minutes, and at once when that agent ends. Its agents keep working.
- When the refusals repeat and nobody else is at work, the money is gone, and it ends as `budget-exhausted`. A root with `driverRetry.pauseRootStops` pauses instead: 2 seconds at first, doubling to 60 minutes, and a steer ends the pause. A lead below such a root waits with it.
- A refusal read back from an earlier process does not count. A run that is reopened starts a new turn at once.

The same holds for a computer the provider refuses a root or lead for money. The provider's code and figures stay in the attempt's error. A 402 with any other code is handled as before.
