type: patch
---
`report_blocked` on a name that is not one of the caller's coordination tools now says the coordinator cannot run it for the caller. If the name is a tool of the caller's own harness (`bash`, `read`, `edit` and the like), the reply tells the caller to run it again itself and to keep the exact command and its output in its pages or its turn's text. Before, the reply said no tool by that name was served to the caller, which told a worker that had just run its own `bash` that the tool did not exist.
