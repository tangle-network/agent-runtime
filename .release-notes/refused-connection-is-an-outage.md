type: patch
---
A harness turn whose failure text ends with a connection errno in brackets, as Claude Code's `API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)`, now counts as an outage when it carries no code or status. A lead waits it out in the outage window. Before, it ended after the second one.
