type: patch
---
End retained-owner checkpoint cleanup on the first typed Sandbox retention hold (`resume_generation_unconfirmed` or `snapshot_delete_in_flight`), keep the checkpoint owed, and never report the delete as done.
