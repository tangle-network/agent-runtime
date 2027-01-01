type: patch
---
A manager now hears that a worker waits for its model seat, instead of finding out by asking.
When a worker's seat closes and nothing shows that the worker can go on in this run, its manager gets one `finding` from the analyst `machine` with `state: "waiting-for-seat"`, the `gate`, its `resumeAt` and `willRunInThisRun`. It wakes a manager that had ended its turn. It comes once for each pause, and never for a worker that goes on by itself before the run stops it.
`steer_agent` adds the same fields to its reply for a worker that waits at a gate. Before, it said `delivered: true`, or that the message reaches the worker when it starts, also for a worker that could never read it.
A manager's wake and its re-entry note name the seat and its reopen time, or the budget, where they said "waiting for a slot" for every queued worker.
A note of Runtime about what a worker waits for (`analyst: "machine"`) that the manager has not read no longer makes `submit_result` or `stop` answer `open-work`. The worker itself still counts while it can run.
