type: patch
---
Checkpoint cleanup records a provider's request-bound refusal and keeps the source when its resume generation remains unconfirmed. Other checkpoints on that source stay pending for a later cleanup after recovery.
