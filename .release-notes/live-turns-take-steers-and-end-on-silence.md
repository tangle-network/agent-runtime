type: patch
---
Three waits that had no end now have one.
A steer or answer that arrives before a manager's native turn is live is handed to that turn as soon as it takes one, instead of waiting for the next turn. While it waits, its acknowledgement says why the running turn could not take it. Custom executors opt in with `Executor.steersLive`.
`submit_result` and `stop` no longer call a worker that waits at a gate "still running": they name the gate and when it reopens. A worker whose gate opens after its own deadline no longer blocks them.
A turn whose model sends nothing for 30 minutes, with no tool call, subagent or question open, is stopped and goes on in the same session. The new `model-silence-seconds` run limit sets the time, and `'unlimited'` turns it off. It applies only where the stream reports a tool call when the call starts: a retained provider stream that has shown one, or a Bridge route that declares `toolCallSpans`. OpenCode in a Sandbox reports a call only when it ends, so it is not covered yet.
