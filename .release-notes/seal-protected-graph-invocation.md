type: major
---
The public `AgentCandidateOutputPurpose` union in `@tangle-network/agent-runtime/candidate-execution` adds `graph-invocation`. Update exhaustive matches and artifact writers to handle this purpose when storing sealed graph invocations.

Seal a graph invocation from verified candidate inputs and require matching graph and task evidence before independent grading. Stock Pier can opt into protected graph execution for zero-model tasks. When a graph stops without delivering, its run record remains available in the failure evidence.
