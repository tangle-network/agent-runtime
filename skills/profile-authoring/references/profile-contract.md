# Profile contract

Discovery lost 20 driver attempts to unpublished tool names.
In a Discovery play, start from `inputs/profile-examples/<family>.json`.

## Fields

- Take `harness` and `model` from `inputs/profile-examples/`: those are the seats this play pays for. Leave `credentialSource` out unless that example names one. A play on disco.tangle.tools runs on `tangle-router`, which needs no value, or on its owner's connected plan. On a play with neither, a worker written `"subscription"` has nobody to pay for it.
- `prompt.systemPrompt` replaces the harness's own guidance (17,730 characters on Codex), and Discovery refuses one under 4,000 characters.
- A file by path: `{"path": "<mount>", "resource": {"kind": "inline", "name": "<name>", "path": "<file in your workspace, absolute or relative to its root>"}}`; Runtime reads the bytes (at most 4 MiB, or 3 MiB for a binary, which the child restores from `<mount>.b64` by the command in its instructions). A manager that retyped a file into `content` delivered 5 wrong characters in 24,008.
- A manager carries this skill as `"skills": [{"kind": "inline", "name": "profile-authoring", "path": "<SKILL.md in your workspace>"}]`.
- A mounted skill or listed tool proves only availability.

## Native tool ids

A harness's own tools are on by default, its subagents included. `tools` adds and removes; it is not the whole list, so a tool you leave out stays on.
Our tools come beside them, through MCP, `agent_runtime_coordination_*` keys or the Tangle CLI. None of them needs a native tool gone.
Switch a native tool off only when the measurement or the check breaks with it on: write `false`, and the reason in `metadata.toolsOff`, for example `{"task": "The solo arm measures one agent working alone."}`. Discovery refuses a play whose root has a `false` with no reason.

From agent-container's `agent-profile-materialize` package (`control-maps` and `execution-controls`); matching ignores case and all but letters, digits and `_`.

| Harness | Accepted | Refused |
|---|---|---|
| opencode | read, write, edit, apply_patch (or patch), bash, glob, grep, webfetch, websearch, todowrite, skill, question, codesearch, task (native subagents) | list, ls, find, lsp, any other name |
| claude-code | Read, Write, Edit, Bash, Glob, Grep, WebFetch, WebSearch, TodoWrite, NotebookEdit, Skill, AskUserQuestion, Agent, Task, TaskOutput (native subagents) | any other name, every `mcp__` name included |
| codex | `web_search` (true or false); `web_fetch` only as false | every other key, and any `permissions` entry |
| pi | names in Pi's own registry: read, bash, edit, write (glob becomes find, shell becomes bash); a named tool Pi lacks ends the session | names Pi lacks |
| any other | no `tools` and no `permissions` | every entry |

A harness's own subagent runs outside Runtime: no journal row, no reservation from the shared budget, no grade.
It suits internal throughput (split and merge, maker and critic, best of N); its work counts only through the delivered artifact. Use Runtime spawn when a child needs its own identity, budget or grade. That choice belongs in the brief, not in a switch.
A subagent declared in `subagents.<name>.tools` differs: Claude Code and Gemini read its enabled tools as the whole list. Omit `tools` there unless the restriction is the point.

## Runtime keys

Sources: agent-runtime `src/runtime/supervise/provider-visible-profile.ts`; verbs from `coordinationVerbNames` in `src/mcp/tools/coordination-events.ts`; inheritance from `withInheritedSpawnRights` in `src/runtime/supervise/supervise.ts`.

- Runtime removes every key that starts with `agent_runtime_coordination_` before the harness sees the profile. Any other spelling reaches the harness and is refused: a bare `knowledge_record`, OpenCode's `agent-runtime-coordination_spawn_worker`, Claude Code's `mcp__agent-runtime-coordination__spawn_worker`, or `agent_runtime_spawn_worker`.
- Verbs: `spawn_worker`, `cancel_worker`, `observe_agent`, `steer_agent`, `read_journal`, `submit_result`, `report_blocked`, `ask_parent`, `list_questions`, `answer_question`, `read_continuation`, `stop`, `list_analysts`, `run_analyst`, `define_analyst`, `run_graph`.
- A run's tool provider adds product verbs under the same prefix; Discovery serves `knowledge_read`, `knowledge_search`, `knowledge_resolve` and `knowledge_record`. A declared verb no provider serves fails when the run resolves its tools.
- `await_event` no longer exists; a profile that grants it is refused.
- A child that names any coordination key gets exactly those keys; an inheriting child also gets `submit_result`, but cannot write Knowledge pages.

## A leaf that starts on OpenCode

```json
{"name": "csv-edge-case-tester", "description": "Finds RFC 4180 inputs that break csvstat.mjs",
 "harness": "opencode",
 "model": {"provider": "tangle-router", "default": "deepseek/deepseek-v4.1-flash", "reasoningEffort": "high"},
 "prompt": {"instructions": ["You are the CSV edge-case tester: you find inputs that break csvstat.mjs.", "Write each case under out/cases/, run it, and record failures at pages/csvstat-cli/work/tester/failures.md.", "Call submit_result with that page path, then end your turn."]},
 "tools": {"read": true, "write": true, "edit": true, "bash": true, "glob": true, "grep": true,
   "agent_runtime_coordination_knowledge_read": true, "agent_runtime_coordination_knowledge_record": true,
   "agent_runtime_coordination_submit_result": true, "agent_runtime_coordination_report_blocked": true},
 "permissions": {"bash": "allow", "edit": "allow", "external_directory": "allow"},
 "resources": {"failOnError": true}}
```

## Brief detail

- At `deadlineMs` the child is told to record its state and submit what it has; it is stopped only if it then makes no progress.
- A manager also gets a notice before its deadline. Polling or a shell timer is not re-entry and spends turns.
- A nested manager that returns early can end its scope and cancel live descendants.
- A failed child's recorded work may be usable; a spawn that returned a transport error may still have started a child.
