type: patch
---
Retained observation no longer takes the `done` that sandbox 1.0.855 and later build from session status, when a stream drops or its replay is refused, as the provider's terminal frame. It starts the exact-result read and reads the stream again in the capacity window, so frames that a capacity outage held back still arrive. A failed exact read ends that wait and is reported as `retained provider exact-result read failed`. A `done` after a recorded `stream.terminal` frame, or after a replay answered 404, still ends the stream.
