---
type: patch
---
A call refused because the key's monthly limit is used up (HTTP 402, `monthly_budget_exhausted`) is now treated like every other refusal for money: a lead waits and asks again, or ends as `budget-exhausted`. Before, it counted as an ordinary failure.
