type: patch
---
`sandboxCheckRunner` runs a candidate through the sandbox's exact launch, so everything the candidate started ends with its check and cannot reach the next candidate's check in the same box. The check program goes in on stdin instead of the command line, and a candidate that outruns `timeoutMs` counts as crashed. A channel with only `exec` works as before.
