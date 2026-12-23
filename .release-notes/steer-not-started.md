type: patch
---
`steer_agent` now answers `delivered: false, outcome: "not-started"` for a live worker whose inbox is not open yet, telling the sender to try again shortly instead of "can never receive"; `runtime-has-no-inbox` and its "can never receive" wording stay for executors that truly have no inbox.
