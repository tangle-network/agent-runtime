type: patch
---
End retained-owner checkpoint cleanup on the first typed Sandbox retention hold (`resume_generation_unconfirmed` or `snapshot_delete_in_flight`), keep the checkpoint owed, and never report the delete as done. Ships as pnpm patches on `@tangle-network/sandbox` (return every held reason under `onRetained: "return"`) and `@tangle-network/agent-provider-tangle` (map both holds to a retained acknowledgement).
