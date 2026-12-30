type: major
---
Runtime needs agent-eval 4.0.1 or later; agent-eval 2 and 3 are no longer accepted. `/durable` now loads only the agent-eval entries it uses, so a Node process that imports it no longer starts the whole package.
