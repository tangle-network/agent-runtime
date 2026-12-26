type: patch
---
A harness turn whose failure text ends with a connection errno in brackets, as Claude Code's `API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)`, now counts as an outage when it carries no code or status. Before, it counted as failed work, and the second one in a row ended the lead (`same-deterministic-attempts`). `same-cause-attempts` still bounds an unchanged outage, at 3 unless the run sets it.
