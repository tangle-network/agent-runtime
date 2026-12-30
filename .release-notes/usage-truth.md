type: patch
---
Claude Code turns count what they wrote. A live Sandbox usage frame is now read on direct Sandbox streams as well as through a provider, and a turn cut off before its harness reports a final count keeps its last count as a floor with `tokensKnown: false`, so a low output count no longer reads as the measured total.
