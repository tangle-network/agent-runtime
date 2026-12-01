type: major
---
Bind candidate experiment execution ports to the verified preparation for each cell, so Pier can reuse the same paired experiment and receipt path. Consumers implementing `AgentCandidateExperimentCellPlacement` must now supply `execution` in the value returned by `placeCell`. Pass the execution options for that cell, or a function that builds those options from its verified preparation.
