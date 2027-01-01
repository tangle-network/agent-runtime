type: patch
---
A Codex turn read from a provider's live stream now records its tokens as a whole count. Codex reports use after every model request, and a provider can copy those counts to its events without saying what they cover. Runtime added them up but marked the turn `tokensKnown: false`, also when its final count arrived, and the `usage` of a `prompt()` through `providerAsSandboxClient` was missing. The count is now read with the scope Codex states, and each request has its own receipt. A turn that stops early still keeps what it had used, marked as a floor. Runs read by replay, as every supervised worker on a provider with retained control is, were already counted.

An executor that runs as a Sandbox client (`inlineSandboxClient`) keeps an incomplete token count. Before, a count marked `tokensKnown: false` reached the run as zero tokens.
