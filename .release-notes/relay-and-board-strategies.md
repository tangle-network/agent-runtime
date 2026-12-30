type: patch
---
Two more ways to spend a strategy budget. `relay` keeps one artifact and gives it to a new worker every leg, with a written handoff instead of the conversation. `board` runs up to three members on separate artifacts who read each other's notes between rounds. In a strategy from `defineStrategy`, steps run at once now return to the calls that asked for them; before, `Promise.all` over `shot()` could give one worker another's result.
