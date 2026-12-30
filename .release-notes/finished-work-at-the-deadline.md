type: patch
---
A run whose deadline stops the root in mid-turn no longer loses finished work. It settles `winner` with the result the root's `deliverable` had already accepted, else with a result its workers had finished that passes that check. Before, it settled `no-winner`. A flow graph stopped before its last node still settles `no-winner`. If the check throws or gives no answer, the run settles `no-winner` with reason `deadline`, and `finalCheckError` says why.
