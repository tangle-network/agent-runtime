type: patch
---
A finished provider worker or nested manager reports `resume-unavailable` when its original workspace and conversation cannot be reattached. The response identifies the earlier worker so its manager can read the result with `observe_agent`.
