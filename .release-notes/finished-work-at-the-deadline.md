type: patch
---
A run whose deadline stops the root in mid-turn now checks the results its workers had already finished, with the root's own `deliverable`, and settles `winner` when one passes. Before, it settled `no-winner` and the finished work was lost. If that check throws or gives no answer, the run still settles `no-winner` with reason `deadline`, and `finalCheckError` says why.
