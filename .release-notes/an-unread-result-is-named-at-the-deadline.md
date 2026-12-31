type: patch
---
When a run resumes after a deadline passed, the settlement of a stopped manager, or of a worker that holds a Runtime tool such as `submit_result`, now says that the provider may hold a finished result. It names each agent whose last turn was sent before the interruption and has no recorded result, including the workers below that manager. A run that its own deadline ended says the same in `finalCheckError`. Such a result is still not read back.
