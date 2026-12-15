type: patch
---
Nested supervisors share a single pass over an unchanged coordination log. They reopen only their own records in commit order. A changed file is read afresh.
