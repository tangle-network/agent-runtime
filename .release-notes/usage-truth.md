type: patch
---
A turn that ends before its harness reports a final count no longer reads as measured. Its last running count is kept as a floor with `tokensKnown: false`, on direct Sandbox streams as well as through a provider, and a terminal event that carries no counts does not make a running count final. The running count is never published as a call of its own, so a stream's `llm_call` events still add up to the turn.
