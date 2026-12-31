type: patch
---
An agent's own record is no longer refused unread when its provider cannot say how the run ended. The `harnessTranscript` callback of a provider backend is asked with `ending: 'unknown'`, and its own evidence decides: with `agentStopped: true` the record can be complete, without it the record is saved as incomplete and the environment is kept. A refused capture says that the ending is unknown. Such an ending still never counts as proof that the agent stopped.
