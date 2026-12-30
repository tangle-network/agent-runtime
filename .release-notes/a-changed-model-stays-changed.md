type: patch
---
An agent you move to another model stays on it. A change its harness accepted for its next request was lost when its next turn began, and a worker that continued after a refused turn ignored a model chosen for that turn. Both now carry the choice, and the run's journal records each accepted change on `execution-result.modelChanges`. `readActiveRetainedNodeControl({ betweenTurns: true })` also returns an agent between two turns, marked `turnEnded`, so you can change its model while it waits for a limit to reset. Without the option it still answers null there.
