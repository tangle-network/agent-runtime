type: patch
---
Code improvement uses `budget.candidateConcurrency` to generate candidates in parallel in isolated worktrees, joins started generators on failure, and keeps proposal order stable.
