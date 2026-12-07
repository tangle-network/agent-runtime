type: patch
---
Treat any harness signal death (`killed by SIG…` / `terminated by SIG…`) like SIGKILL: infra, release the dead execution, and replace once in the same session (#2778).
