type: patch
---
A lead can see when a worker has no machine. `observe_agent` says since when the worker waits, how often the provider refused it and when it asks again, and such a worker is never reported as running, steerable or stalled. `steer_agent` and `answer_question` hold a message for a worker that has not started and deliver it when it starts. The lead hears once when a worker is refused a machine and once when that worker starts.
