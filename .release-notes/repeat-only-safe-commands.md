type: patch
---
Runtime no longer sends a Sandbox command again when it may already have run. An error of the Sandbox SDK can now say so (`mayHaveExecuted: true`), and Runtime then repeats only what is safe to do twice.

A worker in a shared box (`sharedBoxPlacement`) starts one process when the answer to its launch is lost. Every repeat carries the same key, and the box answers with the process it already started. Before, Runtime looked for a matching process in the worker's folder. `SharedBoxHandle.process.list` is no longer needed.
