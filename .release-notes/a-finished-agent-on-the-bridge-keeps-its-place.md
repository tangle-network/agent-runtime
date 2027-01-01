type: patch
---
If you run agents through the CLI Bridge adapter: each finished agent keeps its session open, and with it one of the Bridge's places. By default there are 4, or 2 where the Bridge starts agents through systemd. When all are taken, the next agent waits until its deadline. Set `closeNativeSessionsOnDestroy: true` in `createCliBridgeProvider` when no agent continues the work of an earlier one. Leave it off when a graph route has `continuity: 'resume'`, since a closed session starts no turn.
