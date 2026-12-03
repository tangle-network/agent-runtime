type: patch
---
A supervised worker can retry a partial profile mount under a fresh invocation when the Sandbox identifies the worker's create key and confirms its allocation is gone. The retry keeps the worker's attempt and failure allowances.
