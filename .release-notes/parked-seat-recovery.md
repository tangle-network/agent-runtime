type: patch
---
A retained executor checks its allocation before resuming on the same seat after a quota pause. When it restores the workspace into a replacement allocation, the seat segment records the verified checkpoint before dispatch.
