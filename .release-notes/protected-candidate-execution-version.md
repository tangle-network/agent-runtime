type: major
---
Candidate execution adds standalone search cells alongside paired experiments. Custom executors and prepared-run consumers must match the execution format across `AgentCandidateExecutorPort`, `AgentCandidateExecutorRequest`, `AgentCandidateTaskExecution`, `PreparedAgentCandidateExecution` and `ExecutePreparedAgentCandidateOptions`. The default format remains `experiment`. Choose `search` for standalone cells and use the matching execution plan and materialization receipt. The exact-process executor factories expose `executeSearch` alongside the paired `execute` method. A placement callback can bind its transport after preparation verifies the candidate.

Exhaustive `RouteFlowEvent` consumers must handle the new `analysis-attempt` event emitted by registered trace analysis.
