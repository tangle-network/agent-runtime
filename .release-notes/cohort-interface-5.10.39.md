---
type: patch
---
Runtime now builds and tests against `@tangle-network/agent-interface` 5.10.39 and `@tangle-network/sandbox` 1.0.810, the newest versions its peer ranges admit. A packed consumer previously loaded two Interface copies (5.10.37 from Runtime and 5.10.39 through `@tangle-network/cli-agent-registry`); it now loads one. Peer ranges are unchanged.
