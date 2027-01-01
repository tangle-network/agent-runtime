type: patch
---
A turn no longer waits without end for a tool that hangs while its harness lives on. The new run limit `open-tool-silence-seconds`, 6 hours by default, ends a turn that sends nothing for that long while a command, a file, search or web tool of the harness itself is open. The exact execution is stopped and the turn goes on in the same session, as after `model-silence-seconds`; the error names the tool and the time. Every event starts the clock again, except the pings a Sandbox sends on a timer. `'unlimited'` turns the limit off: set it for a run whose commands may print nothing for longer.

- A turn is never cut while anything else is open: a subagent, a question, a tool of the coordinator or of another MCP server, or a tool Runtime does not know. A question asked while a call is open keeps the limit off until no call is open.
- It also ends a turn that sends nothing while its stream has not shown that it reports a tool call when the call starts, because that silence may be a tool.
- A steerable Sandbox worker counts and shows a tool call whose id an earlier turn already used, as Codex's ids are. It was left out.
- A turn that is read again after a lost connection no longer leaves out a call that repeats one of an earlier turn word for word. After a restart of Runtime, all earlier calls still count.
