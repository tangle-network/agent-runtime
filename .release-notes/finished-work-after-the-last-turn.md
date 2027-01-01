type: patch
---
A lead that could start no further turn no longer loses what its workers had finished.

- A Codex, Claude Code or other external lead often ends its turn while its workers run. Their results then start its next turn, and that turn's end judged them. When a used up token or dollar limit allowed no such turn, nobody judged them: the run ended `no-winner`, also when a worker had delivered exactly what the run's own check asks for. Runtime now judges them once the last worker has finished, for a lead below the root too.
- Only work that passed its own check counts, and the run's check still decides. A check with `requireSubmission` still accepts only what the lead submitted.

A lead whose turn was sent and broke off still ends as that failure.
