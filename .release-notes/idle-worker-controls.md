type: patch
---
Idle worker controls check the same durable inboxes without scheduling empty acknowledgement work on every native timer. Pending deliveries, cancellation, input sealing and final passes retain their existing checks.
