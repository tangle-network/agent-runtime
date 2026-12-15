type: patch
---
A native continuation the provider refused now fails with the provider's answer: the `RETAINED_NATIVE_CONTINUATION_NOT_ADMITTED` error carries the refusal's `acknowledgement` (status such as `boundary_mismatch`, message and actual boundary) and names the status in its message, so a caller can tell a refused operation, which resending only repeats, from a transport failure.
