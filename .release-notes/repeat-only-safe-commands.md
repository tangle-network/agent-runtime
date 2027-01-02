type: patch
---
Runtime no longer sends a Sandbox command again when it may already have run. An error of the Sandbox SDK can now say so (`mayHaveExecuted: true`), and Runtime then repeats only what is safe to do twice.
