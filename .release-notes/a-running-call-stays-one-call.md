type: patch
---
A tool call that was running when its worker's process ended is now one call in the run's trace. The process that recovers the turn records only the call's result, so the trace showed two calls: one without an outcome and one without arguments. The one call has its arguments, its result, and the times at which Runtime saw it start and end.
