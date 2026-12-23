type: patch
---
The profile-authoring skill now says that a harness's own tools, subagents included, stay on when a profile leaves them out of `tools`. Switching one off takes `false` and a reason in `metadata.toolsOff`. No runtime behavior changes.
