type: patch
---

A run without a deadline now goes on reading a turn it cannot reach for up to 24 hours per outage, as a run with a deadline already did until that deadline. Before, one failed read could lose a worker to its manager while the worker was still running. A status read that gets no answer now counts as an outage and no longer abandons the turn. `capacityRetryWindowMs` still sets a shorter wait.
