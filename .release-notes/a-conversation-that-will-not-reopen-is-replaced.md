type: patch
---
A long run no longer loses its lead when the lead's saved conversation does not open again. Runtime tries that conversation once more, then starts a new one in the same environment from the last finished turn, as it already does for a conversation that grew too long. Files, workers, seat, budget and deadline stay as they are.

- It applies to every coding agent whose failure carries `session_rehydration_failed`, and to Codex's text `request "thread/resume" timed out` where no code comes with it. The first such failure is always tried once more, also when its producer calls it final.
- `contextTransition.overflow` on the attempt record has a new optional `kind`: `too-long` or `not-reopened`. Records without it are `too-long`.
- A lead that has finished no turn has nothing to continue from, so the run still stops. Its error now says why no new conversation could replace the old one.
- If the new conversation cannot continue either before it finishes a turn, the run stops with `repeated-failure`.
- A restart or a lost connection during the first turn of a new conversation reads that turn back. Before, Runtime looked for it in the old conversation, so the same turn could be paid for twice.
