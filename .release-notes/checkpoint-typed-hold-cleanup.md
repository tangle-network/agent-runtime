type: patch
---
End retained-owner checkpoint cleanup on the first typed Sandbox retention hold (`resume_generation_unconfirmed` or `snapshot_delete_in_flight`), keep the checkpoint owed, and never report the delete as done. Depends on published `@tangle-network/sandbox` (>=1.0.851) and `@tangle-network/agent-provider-tangle` (>=5.0.28); temporary pnpm patches were removed once those versions shipped.
