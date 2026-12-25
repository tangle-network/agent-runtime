type: patch
---

Every tool call and result a subagent makes inside a session now says which subagent made it. `childId` is the id of the call that started it, the same identity a `child-task` event carries, and `childTitle` its name, on `ExecutorProgressEvent`, `RuntimeStreamEvent` and so in `root-stream.jsonl`. A provider says it in the tool part's `state.metadata`; an event without `childId` was made by the session's own agent, or by a provider that does not say.
