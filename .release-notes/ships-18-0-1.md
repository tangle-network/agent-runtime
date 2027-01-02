type: patch
---
Everything listed under 18.0.1 ships with this version. 18.0.1 itself was never published: its release check found that our test installation held two versions of the CLI Bridge provider, because the Daytona and E2B providers still asked for the old one. It now uses `agent-provider-daytona` 0.10.0 and `agent-provider-e2b` 0.8.0.
