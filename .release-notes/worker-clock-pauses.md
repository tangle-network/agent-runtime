type: patch
---
Pause a worker's clock while its provider is paused: each provider pause moves a nested manager's deadline later by the pause, up to its parent's deadline and its own time box again. A worker that waited out a rate limit is no longer stopped by its deadline for the time it could not work.
