---
type: patch
---

When an operator gives a run more time, its open workers get it too. A resumed worker used to take back the deadline recorded when it started. For a worker without a time box of its own, that was the run's old deadline, so it was stopped as "child deadline exceeded" as soon as the run resumed. It now follows the run's new deadline, or has none when the run has none. A worker whose lead gave it a time box still ends there.
