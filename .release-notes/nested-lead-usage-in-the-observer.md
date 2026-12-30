type: patch
---
`projectPursuit` now includes every model turn a nested lead's team metered in that lead's `usage` and `cost`, while it runs, after a kill and once settled. Before, a run with nested leads reported fewer tokens and dollars than its settle record. `ownInference` holds only the turns the lead drove itself, and `turnCount` is no longer always zero for a lead.
