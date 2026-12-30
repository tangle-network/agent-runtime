type: patch
---
A worker that finished while its supervisor was down is no longer lost because a deadline passed before the run resumed. Runtime asks the provider once whether the work ended, then reads the result back and records it, without starting a new turn. The new limit `finished-result-read-seconds` (120 by default) bounds that read, and cancelling the run ends it at once. If the result cannot be read, the settlement says that a finished result may exist. Executors can offer this with the optional `executionEnded` method. It covers workers without Runtime tools of their own; a worker that holds one, such as `submit_result`, and a manager still stop at the deadline as before.

A supervisor that takes over a run also stops asking for a computer the platform already refused for good. The refusal is now recorded before the worker's driver ends, so the takeover settles the worker with the same platform failure and creates nothing.
