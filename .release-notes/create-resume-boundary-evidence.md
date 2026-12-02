type: patch
---
A retained create that never materializes now records, for each create attempt, the HTTP status, catalogued code, request id, Retry-After and redacted message, on `RetainedMaterializationTimeoutError.attempts` and on the journaled driver attempt (`DriverAttemptRecord.createAttempts`). Confirming a released box that the Sandbox answers with 503 and Retry-After now waits the named interval (clamped to 60 s, 180 s in total) before retiring the box, and the retirement detail lists each attempt.
