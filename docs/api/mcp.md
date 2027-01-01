[**@tangle-network/agent-runtime**](README.md)

***

[@tangle-network/agent-runtime](README.md) / mcp

# mcp

## Interfaces

### DelegationExecutor

**`Experimental`**

#### Properties

##### client

> `readonly` **client**: [`SandboxClient`](runtime.md#sandboxclient-5)

**`Experimental`**

Sandbox client the kernel calls. Returned with `describePlacement` set.

##### placement?

> `readonly` `optional` **placement?**: `"sibling"` \| `"fleet"` \| `"in-process"`

**`Experimental`**

Where delegated work physically runs. `sibling` and `fleet` placements are
session-backed (boxes expose `driveTurn`, so detached dispatch + resume
apply); `in-process` spawns local harness CLIs with no sandbox session to
detach. Optional so consumer-implemented executors stay source-compatible;
absent means "unknown" and detached dispatch is not enabled for it.

#### Methods

##### describe()

> **describe**(): `string`

**`Experimental`**

Best-effort one-liner used in stderr boot logs and diagnostics.

###### Returns

`string`

***

### SiblingSandboxExecutorOptions

**`Experimental`**

#### Properties

##### client

> **client**: [`SandboxClient`](runtime.md#sandboxclient-5)

**`Experimental`**

***

### FleetHandle

**`Experimental`**

Minimal `SandboxFleet` surface the fleet executor calls. Declared
structurally so tests can pass an in-memory stub without instantiating the
sandbox SDK.

#### Properties

##### fleetId

> `readonly` **fleetId**: `string`

**`Experimental`**

##### ids

> `readonly` **ids**: readonly `string`[]

**`Experimental`**

Machine ids in dispatch-eligible order. The executor round-robins.

#### Methods

##### sandbox()

> **sandbox**(`machineId`): `Promise`\<`SandboxInstance`\>

**`Experimental`**

Resolve a machine id to its `SandboxInstance` — that machine is mounted
on the fleet's shared workspace, so any diff the worker writes lands on
every other fleet machine's filesystem too.

###### Parameters

###### machineId

`string`

###### Returns

`Promise`\<`SandboxInstance`\>

***

### FleetWorkspaceExecutorOptions

**`Experimental`**

#### Properties

##### fleet

> **fleet**: [`FleetHandle`](#fleethandle)

**`Experimental`**

##### selectMachine?

> `optional` **selectMachine?**: (`call`) => `string`

**`Experimental`**

Override the machine-selection policy. Default = round-robin across
`fleet.ids`, skipping the optional `excludeMachineIds` set (typically the
coordinator machine the MCP server is running on).

###### Parameters

###### call

###### callIndex

`number`

###### ids

readonly `string`[]

###### Returns

`string`

##### excludeMachineIds?

> `optional` **excludeMachineIds?**: readonly `string`[]

**`Experimental`**

Machine ids to skip during default round-robin. Set to the caller's own
machineId so workers don't compete with the orchestrator on the same VM.

***

### FactCandidate

**`Experimental`**

A fact proposed for the KB, with its grounding.

#### Properties

##### claim

> **claim**: `string`

**`Experimental`**

The atomic claim text.

##### value?

> `optional` **value?**: `string` \| `number`

**`Experimental`**

Optional extracted value (number or string) the claim asserts.

##### verbatimPassage

> **verbatimPassage**: `string`

**`Experimental`**

Verbatim span lifted from the source that backs the claim.

##### sourceText

> **sourceText**: `string`

**`Experimental`**

The raw source text the passage must be grounded in.

##### citation?

> `optional` **citation?**: `string`

**`Experimental`**

Where the fact claims to come from — checked for circular/self citations.

***

### FactJudgeVerdict

**`Experimental`**

#### Properties

##### accept

> **accept**: `boolean`

**`Experimental`**

##### reason?

> `optional` **reason?**: `string`

**`Experimental`**

***

### FactJudge

**`Experimental`**

A pluggable fact validator. Throw is NOT allowed — return a
 verdict; a thrown judge is a programmer error, not a veto.

#### Properties

##### name

> **name**: `string`

**`Experimental`**

#### Methods

##### judge()

> **judge**(`candidate`): [`FactJudgeVerdict`](#factjudgeverdict) \| `Promise`\<[`FactJudgeVerdict`](#factjudgeverdict)\>

**`Experimental`**

###### Parameters

###### candidate

[`FactCandidate`](#factcandidate)

###### Returns

[`FactJudgeVerdict`](#factjudgeverdict) \| `Promise`\<[`FactJudgeVerdict`](#factjudgeverdict)\>

***

### KbGateResult

**`Experimental`**

#### Properties

##### accepted

> **accepted**: `boolean`

**`Experimental`**

##### vetoedBy?

> `optional` **vetoedBy?**: `string`

**`Experimental`**

Name of the judge that vetoed; undefined when accepted.

##### reason?

> `optional` **reason?**: `string`

**`Experimental`**

***

### CreateKbGateOptions

**`Experimental`**

#### Properties

##### judges?

> `optional` **judges?**: [`FactJudge`](#factjudge)[]

**`Experimental`**

Extra judges appended after the built-in floor (e.g. an LLM judge).

##### minPassageChars?

> `optional` **minPassageChars?**: `number`

**`Experimental`**

Minimum verbatim-passage length. Default 12 — kills empty/stub passages.

##### selfArtifactKinds?

> `optional` **selfArtifactKinds?**: `string`[]

**`Experimental`**

Citation tokens that denote a SELF-generated artifact (e.g. `'spec'`,
`'cad_params'`, `'requirements'`). A citation naming one is circular
(laundering) — the fact cites a derived artifact, not a real source.
Default `[]` (no circular check unless the consumer declares its kinds).

***

### RunLocalHarnessOptions

**`Experimental`**

#### Properties

##### harness

> **harness**: [`LocalHarness`](#localharness)

**`Experimental`**

##### cwd

> **cwd**: `string`

**`Experimental`**

Working directory for the subprocess (typically a worktree path).

##### taskPrompt

> **taskPrompt**: `string`

**`Experimental`**

Task prompt delivered through the harness's supported input transport.

##### invocation?

> `optional` **invocation?**: `object`

**`Experimental`**

Mapper invocation or custom argv; command defaults to the harness binary.
The mapper's exact composed `prompt` enables supported stdin transport.
Without an invocation, use the default prompt-only shape.

###### command?

> `optional` **command?**: `string`

###### args

> **args**: readonly `string`[]

###### prompt?

> `optional` **prompt?**: `string`

##### dangerouslySkipPermissions?

> `optional` **dangerouslySkipPermissions?**: `boolean`

**`Experimental`**

Allow autonomous edits without an interactive approval gate, using whichever bypass argv the
 harness declares. Use only when `cwd` is an isolated candidate worktree.

##### codexReproducible?

> `optional` **codexReproducible?**: `boolean`

**`Experimental`**

Isolate Codex from ambient configuration/instructions and require JSONL token usage.
 The invocation should come from `harnessInvocation(..., { codexReproducible: true })`.

##### codexReadDeniedPaths?

> `optional` **codexReadDeniedPaths?**: readonly `string`[]

**`Experimental`**

Absolute host paths that reproducible Codex must not read. The normalized set is compiled
 into the controlled permission profile and its digest is returned in execution evidence.

##### timeoutMs?

> `optional` **timeoutMs?**: `number`

**`Experimental`**

Optional wall-clock kill deadline (ms). Omit it for no timer. A positive value sends
 SIGTERM on expiry.

##### maxOutputBytes?

> `optional` **maxOutputBytes?**: `number`

**`Experimental`**

Newest stdout/stderr bytes retained per stream. Default 64 MiB.

##### signal?

> `optional` **signal?**: `AbortSignal`

**`Experimental`**

Caller cancellation. SIGTERM is sent on abort.

##### env?

> `optional` **env?**: `ProcessEnv`

**`Experimental`**

Override env (defaults to inheriting from the parent).

##### spawn?

> `optional` **spawn?**: (`command`, `args`, `opts`) => `ChildProcess`

**`Experimental`**

Test seam — inject a custom spawner so unit tests can mock the
subprocess without touching the OS. Defaults to node's `child_process.spawn`.

###### Parameters

###### command

`string`

###### args

readonly `string`[]

###### opts

###### cwd

`string`

###### env

`ProcessEnv`

###### stdio

`"pipe"`

###### detached

`boolean`

###### Returns

`ChildProcess`

##### resolveCodexExecutable?

> `optional` **resolveCodexExecutable?**: (`command`, `env`) => `Promise`\<`string`\>

**`Experimental`**

Test seam for locating the native Codex executable before it is staged in the worktree.

###### Parameters

###### command

`string`

###### env

`ProcessEnv`

###### Returns

`Promise`\<`string`\>

***

### McpToolAnnotations

**`Experimental`**

MCP tool annotations (protocol 2025-03-26 and later). Hints a client reads
before calling, for example to run a read-only tool without confirmation.
They describe the tool; they do not enforce anything.

#### Properties

##### title?

> `optional` **title?**: `string`

**`Experimental`**

##### readOnlyHint?

> `optional` **readOnlyHint?**: `boolean`

**`Experimental`**

The tool does not modify its environment.

##### destructiveHint?

> `optional` **destructiveHint?**: `boolean`

**`Experimental`**

The tool may perform destructive updates. Meaningful only when not read-only.

##### idempotentHint?

> `optional` **idempotentHint?**: `boolean`

**`Experimental`**

Repeating a call with the same arguments has no additional effect.

##### openWorldHint?

> `optional` **openWorldHint?**: `boolean`

**`Experimental`**

The tool may reach entities outside its own data, such as the web.

***

### McpToolDescriptor

**`Experimental`**

A callable MCP tool exposed by either stdio server.

#### Properties

##### name

> **name**: `string`

**`Experimental`**

##### description

> **description**: `string`

**`Experimental`**

##### inputSchema

> **inputSchema**: `Record`\<`string`, `unknown`\>

**`Experimental`**

##### annotations?

> `optional` **annotations?**: [`McpToolAnnotations`](#mcptoolannotations)

**`Experimental`**

Published in `tools/list` when present.

##### handler

> **handler**: (`raw`) => `Promise`\<`unknown`\>

**`Experimental`**

###### Parameters

###### raw

`unknown`

###### Returns

`Promise`\<`unknown`\>

##### advisory?

> `optional` **advisory?**: (`completedTool?`) => `string` \| `undefined`

**`Experimental`**

Host-owned, non-authoritative context hint. Never exposed as a tool schema.

###### Parameters

###### completedTool?

`string`

###### Returns

`string` \| `undefined`

***

### McpTransport

**`Experimental`**

Stdio-shaped transport used by the shared JSON-RPC server implementation.

#### Properties

##### input

> **input**: `ReadableStream`

**`Experimental`**

##### output

> **output**: `WritableStream`

**`Experimental`**

***

### JsonRpcMessage

**`Experimental`**

One JSON-RPC 2.0 request or notification.

#### Properties

##### jsonrpc

> **jsonrpc**: `"2.0"`

**`Experimental`**

##### id?

> `optional` **id?**: `string` \| `number` \| `null`

**`Experimental`**

##### method

> **method**: `string`

**`Experimental`**

##### params?

> `optional` **params?**: `unknown`

**`Experimental`**

***

### JsonRpcResponse

**`Experimental`**

One JSON-RPC 2.0 response.

#### Properties

##### jsonrpc

> **jsonrpc**: `"2.0"`

**`Experimental`**

##### id

> **id**: `string` \| `number` \| `null`

**`Experimental`**

##### result?

> `optional` **result?**: `unknown`

**`Experimental`**

##### error?

> `optional` **error?**: `object`

**`Experimental`**

###### code

> **code**: `number`

###### message

> **message**: `string`

###### data?

> `optional` **data?**: `unknown`

***

### McpServerOptions

**`Experimental`**

#### Properties

##### delegateSupervisor?

> `optional` **delegateSupervisor?**: [`DelegateHandlerOptions`](#delegatehandleroptions)

**`Experimental`**

Required to enable `delegate` — the ONE generic delegation verb. Inject the supervisor
substrate: its brain `router`, the worker `backend`, and the completion `deliverable`. The
supervisor AUTHORS its own worker from the agent's intent, so there is no worker profile to
wire here.

##### eventSource?

> `optional` **eventSource?**: [`McpEventSource`](#mcpeventsource)

**`Experimental`**

Required to enable the `events_*` subscription tools — the runtime-owned
piece of the agent-inbox event track: expose the native event journal with
an idempotent subscribe / at-least-once fetch / forward-only ack lifecycle.
No scheduler is wired here; recurrence stays with its native owners.

##### eventSubscriptionStore?

> `optional` **eventSubscriptionStore?**: [`EventSubscriptionStore`](#eventsubscriptionstore-1)

**`Experimental`**

Optional durable subscription store for the `events_*` tools. Default in-memory.

##### extraTools?

> `optional` **extraTools?**: [`McpToolDescriptor`](#mcptooldescriptor)[]

**`Experimental`**

Extra tools to serve alongside the built-ins, for example
`createCoordinationTools(...).tools`. Registered after the built-ins; a
duplicate name throws so a built-in cannot be shadowed silently.

##### serverName?

> `optional` **serverName?**: `string`

**`Experimental`**

Server display name surfaced via `initialize`. Default `'agent-runtime-mcp'`.

##### serverVersion?

> `optional` **serverVersion?**: `string`

**`Experimental`**

Server version surfaced via `initialize`. Default = the package version baked at build time.

***

### McpServer

**`Experimental`**

#### Properties

##### tools

> `readonly` **tools**: `ReadonlyMap`\<`string`, [`McpToolDescriptor`](#mcptooldescriptor)\>

**`Experimental`**

Tools currently registered (depend on what the options wired).

#### Methods

##### handle()

> **handle**(`message`): `Promise`\<[`JsonRpcResponse`](#jsonrpcresponse) \| `null`\>

**`Experimental`**

Handle a single parsed JSON-RPC message. Returns the response object (or `null` for notifications).

###### Parameters

###### message

[`JsonRpcMessage`](#jsonrpcmessage)

###### Returns

`Promise`\<[`JsonRpcResponse`](#jsonrpcresponse) \| `null`\>

##### serve()

> **serve**(`transport?`): `Promise`\<`void`\>

**`Experimental`**

Drive the server on a stdio-shaped transport until `stop()` is called.

###### Parameters

###### transport?

[`McpTransport`](#mcptransport)

###### Returns

`Promise`\<`void`\>

##### stop()

> **stop**(): `void`

**`Experimental`**

Stop a `serve` call. Subsequent requests are rejected.

###### Returns

`void`

***

### StdioToolServerOptions

**`Experimental`**

#### Properties

##### serverName

> **serverName**: `string`

**`Experimental`**

Server display name surfaced via `initialize`.

##### serverVersion

> **serverVersion**: `string`

**`Experimental`**

Server version surfaced via `initialize`.

##### tools

> **tools**: readonly [`McpToolDescriptor`](#mcptooldescriptor)[]

**`Experimental`**

The tools to serve. Duplicate names throw — a silent shadow would hide a tool.

***

### StdioToolServer

**`Experimental`**

#### Properties

##### tools

> `readonly` **tools**: `ReadonlyMap`\<`string`, [`McpToolDescriptor`](#mcptooldescriptor)\>

**`Experimental`**

Tools currently registered, keyed by name.

#### Methods

##### handle()

> **handle**(`message`): `Promise`\<[`JsonRpcResponse`](#jsonrpcresponse) \| `null`\>

**`Experimental`**

Handle a single parsed JSON-RPC message. Returns the response object (or `null` for notifications).

###### Parameters

###### message

[`JsonRpcMessage`](#jsonrpcmessage)

###### Returns

`Promise`\<[`JsonRpcResponse`](#jsonrpcresponse) \| `null`\>

##### serve()

> **serve**(`transport?`): `Promise`\<`void`\>

**`Experimental`**

Drive the server on a stdio-shaped transport until `stop()` is called.

###### Parameters

###### transport?

[`McpTransport`](#mcptransport)

###### Returns

`Promise`\<`void`\>

##### stop()

> **stop**(): `void`

**`Experimental`**

Stop a `serve` call. Subsequent requests are rejected.

###### Returns

`void`

***

### SpawnCeilings

What a run admits for a launch, as `CoordinationToolsOptions.spawnCeilings` carries it.

#### Properties

##### maxDepth?

> `readonly` `optional` **maxDepth?**: `number`

The run's `maxDepth`. A manager at scope depth `d` starts workers at depth `d + 1`, and a
 worker can start workers of its own only while `d + 1 < maxDepth`.

##### maxWorkerResources?

> `readonly` `optional` **maxWorkerResources?**: `ResourceRequest`

The largest machine the spawn pre-flight admits for `spawn_worker`'s `resources`; `{}` admits
 none. Absent when no pre-flight judges the argument.

***

### CoordinationToolsOptions

#### Properties

##### scope

> `readonly` **scope**: [`Scope`](runtime.md#scope)\<`unknown`\>

##### peerAudit?

> `readonly` `optional` **peerAudit?**: [`PeerAuditAccess`](testing.md#peerauditaccess)

##### blobs

> `readonly` **blobs**: [`ResultBlobStore`](runtime.md#resultblobstore)

##### sourceEvidenceRefs?

> `readonly` `optional` **sourceEvidenceRefs?**: readonly `string`[]

Trusted immutable source refs this manager may read using its granted observe_agent tool.

##### makeWorkerAgent

> `readonly` **makeWorkerAgent**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

##### perWorker

> `readonly` **perWorker**: [`Budget`](runtime.md#budget-11)

##### graphs?

> `readonly` `optional` **graphs?**: [`GraphSubtasks`](testing.md#graphsubtasks)

Serve `run_graph`, which starts an agent graph as one subtask under this manager's conserved
 pool. Present only when the run's worker path pins graph nodes; absent, the verb is not
 mounted and a profile that grants it is refused at construction.

##### onStop?

> `readonly` `optional` **onStop?**: (`reason`) => `void`

Called once when this manager declares completion through `stop` or an accepted submission.

###### Parameters

###### reason

`string` \| `undefined`

###### Returns

`void`

##### deliverable?

> `readonly` `optional` **deliverable?**: [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\>

The same independent completion check used for workers. When present, the driver receives a
`submit_result` tool and may finish work itself instead of being forced to delegate it. The
first passing submission is retained; a false or throwing check fails closed. A manager with a
check is not served `stop`: it ends through `submit_result`, or when a bound ends the run.

##### withFileOutput?

> `readonly` `optional` **withFileOutput?**: (`submission`, `accept`) => `Promise`\<`unknown`\>

Runtime-owned file intake. Reserves the active source and holds its lifecycle through
checking and the existing durable first-wins submission writer.

Trusted intake for file-mode submissions. Captures the current invocation before checking.
The submission writer calls onAccepted after its durable first-winner commit, before ACK.

###### Parameters

###### submission

`unknown`

###### accept

(`output`, `onAccepted`) => `Promise`\<`unknown`\>

###### Returns

`Promise`\<`unknown`\>

##### readContinuation?

> `readonly` `optional` **readContinuation?**: (`continuation`) => `unknown`

Serve `read_continuation`: the full continuation files the note refers to. Supplied by the
 manager's continuation policy; the director's box cannot read the driver's run directory.

###### Parameters

###### continuation

`number` \| `undefined`

###### Returns

`unknown`

##### analysts?

> `readonly` `optional` **analysts?**: [`AnalystRegistry`](runtime.md#analystregistry)

##### onEvent?

> `readonly` `optional` **onEvent?**: (`event`, `record`) => `void` \| `Promise`\<`void`\>

Event-first for source compatibility; the second argument is its exact bus ordering stamp.

###### Parameters

###### event

[`CoordinationEvent`](runtime.md#coordinationevent)

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

##### observeQuestion?

> `readonly` `optional` **observeQuestion?**: (`event`, `record`) => `void` \| `Promise`\<`void`\>

The product's side of a question, called once `onEvent` has it and it is listed, so that a log
 kept there holds every question before anybody is shown it. A resumed run calls it again, with
 the same record, for each question still undecided, and waits for none of those calls. Omit it
 and a question is listed before `onEvent`.

###### Parameters

###### event

[`CoordinationEvent`](runtime.md#coordinationevent)

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

##### replaySettlements?

> `readonly` `optional` **replaySettlements?**: `boolean`

Re-publish resumed settlements through the awaited observer before the driver starts. This is
 the crash-window recovery path for product transactions; off preserves low-level legacy reads.

##### authorizeDownMessage?

> `readonly` `optional` **authorizeDownMessage?**: [`AuthorizeDownMessage`](testing.md#authorizedownmessage)

Authorize each continuation against the exact worker identity. The returned instruction is
detached, recorded durably through `onEvent`, and only then delivered.

##### questionPolicy?

> `readonly` `optional` **questionPolicy?**: [`QuestionPolicy`](runtime.md#questionpolicy)

##### analyzeOnSettle?

> `readonly` `optional` **analyzeOnSettle?**: readonly (`string` \| [`AnalyzeOnSettleRoute`](durable.md#analyzeonsettleroute))[]

Analyst lenses run AUTOMATICALLY when a worker settles `done` (the analyst-on-settle hook).
 A bare string names a lens whose findings go to THE DRIVER: published as a `finding` event on
 the bus — pass-through to subscribers and queued for the driver's next wake. An
 [AnalyzeOnSettleRoute](durable.md#analyzeonsettleroute) generalizes the DESTINATION: findings can be delivered to a
 named live WORKER (wrapped in the route's directive, through the same authorized steer
 machinery a driver steer uses) instead of being hardwired to the spawning driver, and `over`
 restricts which settled workers feed the lens. A route carrying `agent` generalizes the
 ANALYST itself: a tool-equipped agent spawned as a worker whose settle output is the
 findings (see [AnalyzeOnSettleRoute.agent](durable.md#agent)). Omit/empty = no auto-analysis (default;
 the driver can still run lenses on demand via `run_analyst`). Lens routes require
 `analysts`; agent routes do not.

##### mapOnSettle?

> `readonly` `optional` **mapOnSettle?**: readonly [`MapOnSettleRoute`](durable.md#maponsettleroute)[]

Maps expanded by the runtime when their source settles (see [MapOnSettleRoute](durable.md#maponsettleroute)). Omit =
 none.

##### routeFlow?

> `readonly` `optional` **routeFlow?**: [`RouteFlow`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

The flow this manager runs (see [RouteFlow](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)): Runtime spawns its entries when the
 coordination opens and routes every settle of a flow node. Set only by `runGraph` for a graph
 with `entry`, whose manager makes no decision of its own. Omit = none.

##### decideGate?

> `readonly` `optional` **decideGate?**: [`DecideGate`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Answers each visit to a gate of `routeFlow`. The flow's other branches go on meanwhile; the
 wait ends with the flow, the run's deadline or its abort signal. Set by `runGraph` from `RunGraphOptions.decideGate`.

##### watchWorkers?

> `readonly` `optional` **watchWorkers?**: [`WorkerWatchOptions`](durable.md#workerwatchoptions)

OPT-IN: run the ONLINE detector panel over each spawned worker's live tool trace and raise a
`finding` on the bus the moment a detector fires — so the driver learns "this worker is
looping" mid-run, in its next wake, instead of at settle.

This closes the `watchTrace` → `raiseFinding` wire whose own docstring already described it
("the seam an ONLINE detector uses to tell the driver 'this worker is looping/erroring' the
moment it happens") but which nothing connected. Workers whose executor exposes no
`traceSource` are simply not watched; nothing fails.

Omit = no online watching (the settle-time analysts are unaffected).

##### stallAfterMs?

> `readonly` `optional` **stallAfterMs?**: `number`

How long a worker may go without metered activity before `observe_agent` reports it as
`stalled`. A derived read at observation time, never a background watchdog — nothing is
killed or retried. Omit = the runtime default.

##### priorQuestions?

> `readonly` `optional` **priorQuestions?**: readonly [`QuestionRecord`](runtime.md#questionrecord)[]

Questions carried over from a prior process of the SAME run (a durable coordination log a
resuming caller replays). Seeded into the question ledger verbatim — `list_questions` shows
them, the stop policy counts the still-blocking ones, and `answer_question` can decide them.
Omit/empty = fresh ledger (every run that is not a resume).

##### continuityByProfile?

> `readonly` `optional` **continuityByProfile?**: `Readonly`\<`Record`\<`string`, [`ContinuityMode`](durable.md#continuitymode)\>\>

Default continuity per PROFILE NAME (the stable node identity a graph pins). A name mapping
to `'resume'` makes its spawns re-attach to the node's most recent settled worker whenever
one exists — the node's FIRST spawn is effectively `'fresh'`, and a spawn while a prior
worker of the node is still LIVE fails closed (`resume-while-live`; steer is the live-worker
channel). The spawn tool's per-call `continuity` argument overrides the declared default in
either direction. Omit = every spawn is `'fresh'` (status quo). Resume lineage is
PROCESS-LOCAL (the same boundary as the analyst-run marker): workers settled by a prior
process of a durable run are not resume targets.

##### peerMail?

> `readonly` `optional` **peerMail?**: `object`

OPT-IN: give this manager's workers a bounded SIBLING channel (`../../runtime/supervise/
peer-mail`). Each spawn is minted a capability endpoint handed out on
[WorkerSpawnContext.peerMailUrl](runtime.md#peermailurl); every attempt, delivered or refused, publishes a
`mail` event so the parent audits a channel it no longer relays. Omit = no peer channel and no
capability is minted (the status quo: a worker is reachable only by its parent).

###### limits?

> `readonly` `optional` **limits?**: `Partial`\<[`PeerMailLimits`](runtime.md#peermaillimits)\>

##### preflightSpawn?

> `readonly` `optional` **preflightSpawn?**: [`SpawnPreflight`](testing.md#spawnpreflight)

OPT-IN async gate run on every spawn BEFORE an assignment is minted, budget is reserved, or
`Scope.spawn` is called — the one pre-journal point where a network question may be asked.

`Scope.spawn` and `MakeWorkerAgent` are synchronous, so a check that needs the backend's
answer (does this bridge route the child's wire id; is it already at admission capacity)
cannot live there. Returning a [SpawnRefusal](testing.md#spawnrefusal) refuses the spawn as a tool result: no
assignment, no reservation, no journal entry, no worker — and the refusal is counted on
[CoordinationTools.stats](#stats) so a gate that never refuses is visible as such.

Returning `undefined` admits the spawn. A THROW is not a refusal: it propagates, because a
pre-flight that fails open would hand back exactly the silent admission it exists to stop.

##### spawnCeilings?

> `readonly` `optional` **spawnCeilings?**: [`SpawnCeilings`](#spawnceilings)

What this run admits for a launch, when the caller knows it, so `spawn_worker` offers only
arguments that can succeed and reports truthfully whether a new worker can lead. Omit = the
tool publishes every argument and judges lead rights by the worker's grants alone.

##### resolveSpawnProfile?

> `readonly` `optional` **resolveSpawnProfile?**: (`profile`) => `AgentProfile`

OPT-IN pre-journal PROFILE resolution: maps the profile a driver authored to the profile that
will actually run — both the spawn and `preflightSpawn`'s gate see the resolved profile. A
layer that pins profiles by name (an agent graph) installs this so the canonical profile —
its real model, tools and harness — runs, never the `{ name }` stub the driver wrote (#1281).
Synchronous, throw-on-refusal, identity-free: it sees only the profile, never the assignment
or budget, because both are minted AFTER the pre-journal point. Omit = the authored profile
is used.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

##### composeSpawnProfile?

> `readonly` `optional` **composeSpawnProfile?**: (`profile`) => `AgentProfile`

OPT-IN composition of the profile a manager authored, applied right after it parses and before
continuity, pre-flight, authorization, or the journal see it. The composed profile is the
child's profile: its identity, its receipt, and what runs. Pure and synchronous; its output is
re-validated against the canonical schema. `supervise({ profileGuidance: 'profile-kb' })`
installs `withProfileKb` here so each child carries its harness and model guidance.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

##### profiles?

> `readonly` `optional` **profiles?**: `ReadonlyMap`\<`string`, [`SuperviseProfileEntry`](runtime.md#superviseprofileentry)\>

The run's profiles table, validated and frozen by `supervise` (`SuperviseRegistry.profiles`).
When it holds an entry, `spawn_worker` also takes `profile` as one of its names and lists the
names in its schema. The named profile replaces the authored one before composition,
continuity, pre-flight, authorization, or the journal see it. An authored profile whose `name`
is a table name is refused, so one name never means two profiles. Omit or empty = the tool is
unchanged.

##### spawnResourceRoot?

> `readonly` `optional` **spawnResourceRoot?**: `string`

Directory the coordination server may read on the manager's behalf when a spawn names an
inline resource by path (`{ kind: 'inline', name, path }` under `profile.resources`). The
server substitutes the file's bytes as `content` BEFORE the canonical schema sees the
profile, so the model's own output never carries them. Omit = a resource by path is refused
with the reason; see `spawn-resource-paths.ts` for the measurement that motivates it.

##### spawnResourceReader?

> `readonly` `optional` **spawnResourceReader?**: [`SpawnResourceReader`](#spawnresourcereader-1)

Where a by-path resource's bytes come from when the manager's workspace is NOT a directory
this process can open: a manager inside a provider sandbox, whose files only the provider can
serve. Built with `environmentReader(environment)` from the manager's own `AgentEnvironment`.
Takes precedence over `spawnResourceRoot` when both are set, because a sandbox manager's files
are on its box, not on this host. Omit and `spawnResourceRoot` applies as before.

##### escalateQuestion?

> `readonly` `optional` **escalateQuestion?**: [`EscalateQuestion`](durable.md#escalatequestion-2)

OPT-IN parent channel for `ask_parent`. See [EscalateQuestion](durable.md#escalatequestion-2).

Omit and this manager is treated as the TOP of its question chain: `ask_parent` still raises and
journals the question, and answers `escalated: false, outcome: 'no-parent'` so the manager knows
it must decide the question itself rather than wait.

##### onChildQuestionInbox?

> `readonly` `optional` **onChildQuestionInbox?**: (`inbox`) => `void`

Receives this manager's [ChildQuestionInbox](testing.md#childquestioninbox) once its tools exist, so Runtime can route
 a child manager's `ask_parent` here.

###### Parameters

###### inbox

[`ChildQuestionInbox`](testing.md#childquestioninbox)

###### Returns

`void`

##### priorEscalations?

> `readonly` `optional` **priorEscalations?**: readonly [`QuestionEscalationRecord`](runtime.md#questionescalationrecord)[]

Escalations this manager made in a PRIOR process of the same durable run
(`PriorCoordination.escalations`). Seeded verbatim, so after a restart `stop` still knows which
blocking questions reached no parent and still names the way out. Without it the record is
journaled, reloaded, and then forgotten by the only reader that acts on it.

##### redactJournal?

> `readonly` `optional` **redactJournal?**: `false` \| [`Redactor`](intelligence.md#redactor)

Domain scrub COMPOSED IN FRONT OF the built-in one for every event `read_journal` returns.

The journal quotes model-authored instruction text and worker output, either of which may carry
a credential the run was given, so the built-in scrub is not something a domain hook may switch
off by accident: `resolveRedactor` runs the custom redactor first and `defaultRedactor`
over its result — the same rule the rest of the runtime applies to trace values. Omit for the
default alone; pass `false` to opt out deliberately. A redactor that throws is a refusal for
that one row (it returns a `redaction-failed` marker), never a reason to return the raw event.

##### resolveProbeTool?

> `readonly` `optional` **resolveProbeTool?**: (`name`) => [`McpToolDescriptor`](#mcptooldescriptor) \| `undefined`

The granted tools `report_blocked` may probe, by bare name: the coordination verbs and node
tools served to this manager. The transport that serves them supplies it; a name it does not
return, and every name when it is absent, is refused `unknown-tool` without running anything.

###### Parameters

###### name

`string`

###### Returns

[`McpToolDescriptor`](#mcptooldescriptor) \| `undefined`

##### priorJournal?

> `readonly` `optional` **priorJournal?**: readonly [`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>[]

Rows written by PRIOR processes of this durable run (`PriorCoordination.records`), prepended to
the live bus so `read_journal` answers for the whole run rather than the current process.

Without it a resumed manager reads a nearly empty journal and concludes it tried nothing —
which is the exact failure the verb exists to prevent. The rows are marked `prior: true` and
are never re-published on the bus: they are evidence, not events to react to.

##### maxDefinedAnalysts?

> `readonly` `optional` **maxDefinedAnalysts?**: `number`

Hard cap on lenses THIS manager may define through `define_analyst`. Omit =
 `ANALYST_DEFINITION_BOUNDS.maxDefinitionsPerManager`; `<= 0` = no cap. Reached, the verb
 refuses with `error: 'max-defined-analysts'` and names the cap, so a manager that has been
 defining instead of investigating reads why.

##### priorAnalystDefinitions?

> `readonly` `optional` **priorAnalystDefinitions?**: readonly [`DefinedAnalystRecord`](runtime.md#definedanalystrecord)[]

Lenses this manager DEFINED in a prior process of the same durable run
(`PriorCoordination.analystDefinitions`). Seeded verbatim: they are on the menu again, they
count against [CoordinationToolsOptions.maxDefinedAnalysts](#maxdefinedanalysts), and re-defining one is a
`duplicate-analyst` refusal rather than a silent second registration. Re-registering them with
the analyst registry is the owner's decision, because the registry may have changed between
processes; this option only restores what the manager is allowed to believe it already wrote.

***

### CoordinationStats

Bus throughput plus the pre-flight's own refusal ledger.

#### Extends

- [`BusStats`](runtime.md#busstats)

#### Properties

##### preflight?

> `readonly` `optional` **preflight?**: `Readonly`\<`Record`\<[`SpawnRefusalCause`](#spawnrefusalcause), `number`\>\>

One counter per refusal cause, present only when a pre-flight is installed.

##### published

> `readonly` **published**: `number`

###### Inherited from

[`BusStats`](runtime.md#busstats).[`published`](runtime.md#published)

##### pulled

> `readonly` **pulled**: `number`

###### Inherited from

[`BusStats`](runtime.md#busstats).[`pulled`](runtime.md#pulled)

##### byKind

> `readonly` **byKind**: `Readonly`\<`Record`\<`string`, `number`\>\>

Count published per event `type`.

###### Inherited from

[`BusStats`](runtime.md#busstats).[`byKind`](runtime.md#bykind)

***

### CoordinationTools

The supervisor-side toolbox returned by [createCoordinationTools](#createcoordinationtools): the MCP tool
descriptors a driver `AgentProfile` calls to spawn, steer, observe, and settle workers
over a live `Scope`, plus the typed accessors (`settled`/`questions`/`history`/`stats`/
`raiseFinding`) for the bidirectional coordination bus. This is the live, backend-of-your-
choice, steerable counterpart to the one-shot own-sandbox delegation MCP.

#### Properties

##### tools

> `readonly` **tools**: [`McpToolDescriptor`](#mcptooldescriptor)[]

##### peerMail?

> `readonly` `optional` **peerMail?**: [`PeerMailbox`](runtime.md#peermailbox)

The run's peer-mail post office, present only when `peerMail` was enabled. The transport
 layer stands the capability endpoint up over it; the parent reads `history()` for the audit
 trail and calls `stopThread` to end a peer exchange.

#### Methods

##### ready()

> **ready**(): `Promise`\<`void`\>

Commit any resume-time event replay before a supervisor can reason or an MCP can listen.

###### Returns

`Promise`\<`void`\>

##### isStopped()

> **isStopped**(): `boolean`

###### Returns

`boolean`

##### stopReason()

> **stopReason**(): `string` \| `undefined`

###### Returns

`string` \| `undefined`

##### submittedResult()

> **submittedResult**(): \{ `result`: `unknown`; \} \| `undefined`

The first result whose injected independent check passed, if the driver submitted one.

###### Returns

\{ `result`: `unknown`; \} \| `undefined`

##### settled()

> **settled**(): readonly [`SettledWorker`](runtime.md#settledworker)[]

###### Returns

readonly [`SettledWorker`](runtime.md#settledworker)[]

##### questions()

> **questions**(): readonly [`QuestionRecord`](runtime.md#questionrecord)[]

###### Returns

readonly [`QuestionRecord`](runtime.md#questionrecord)[]

##### escalations()

> **escalations**(): readonly [`QuestionEscalationRecord`](runtime.md#questionescalationrecord)[]

Every `ask_parent` escalation and what became of it, in raise order. An undelivered one is a
 question this run raised and nothing answered — the operator's read of a run that went quiet.

###### Returns

readonly [`QuestionEscalationRecord`](runtime.md#questionescalationrecord)[]

##### definedAnalysts()

> **definedAnalysts**(): readonly [`DefinedAnalystRecord`](runtime.md#definedanalystrecord)[]

Every lens this manager defined at run time, in definition order — the same records published
 as `analyst-defined` events. Empty when the registry admits no authored lens.

###### Returns

readonly [`DefinedAnalystRecord`](runtime.md#definedanalystrecord)[]

##### history()

> **history**(): readonly [`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>[]

The full ordered log of every bus event — UP (settled / question / finding), authorized
 instruction receipts, and DOWN delivery outcomes (steer / answer). Each record carries seq,
 timestamp, and priority. A receipt is evidence and is never auto-delivered on restart.

###### Returns

readonly [`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>[]

##### stats()

> **stats**(): [`CoordinationStats`](#coordinationstats)

Bus throughput counters (published / pulled / by-kind) for live dashboards, plus one
 counter per [SpawnRefusalCause](#spawnrefusalcause) the pre-flight refused. `preflight` is present
 whenever `preflightSpawn` is installed, with every cause at 0 until one fires — a gate that
 never refuses has to be readable as such.

###### Returns

[`CoordinationStats`](#coordinationstats)

##### raiseFinding()

> **raiseFinding**(`finding`): `Promise`\<`void`\>

Raise a `finding` on the bus from outside the settle hook — the seam an ONLINE detector
 (mid-run, on the worker pipe) uses to tell the driver "this worker is looping/erroring" the
 moment it happens, instead of only at settle. Queued for the next wake + pass-through.

###### Parameters

###### finding

[`AnalystFindingEvent`](runtime.md#analystfindingevent)

###### Returns

`Promise`\<`void`\>

##### steerWorker()

> **steerWorker**(`workerId`, `instruction`, `options?`): `Promise`\<[`DownMessageEvent`](runtime.md#downmessageevent)\>

Authorize, durably record, and attempt one external steer through the same down-leg used by
`steer_agent`. The returned outcome is exact and is never inferred from queue admission.

###### Parameters

###### workerId

`string`

###### instruction

`string`

###### options?

###### interrupt?

`boolean`

###### expect?

[`SteerExpectation`](runtime.md#steerexpectation)

###### Returns

`Promise`\<[`DownMessageEvent`](runtime.md#downmessageevent)\>

##### abortWorker()

> **abortWorker**(`ref`, `reason?`): \{ `id`: `string`; `label`: `string`; \} \| `undefined`

Abort ONE live worker this manager spawned, through the worker's own per-child abort chain
(the scope cascades that abort into the worker's subtree and no sibling). `ref` resolves
workerId-first, then profile name, then spawn label, against LIVE workers only. Returns the
resolved identity, or `undefined` when no live worker matches — an already-settled or unknown
reference is never reported as aborted. The runtime cancel acknowledger is the intended
caller; the durable contract around it lives in `supervise/run-layout`.

###### Parameters

###### ref

`string`

###### reason?

`string`

###### Returns

\{ `id`: `string`; `label`: `string`; \} \| `undefined`

##### drainResolved()

> **drainResolved**(): `Promise`\<`number`\>

Post-loop drain: pull every ALREADY-settled, unpulled child into the ledger (publishing each
as a `settled` bus event for the audit trail) WITHOUT awaiting live children. The driver
calls this once its brain loop ends, so a delivered child the brain never awaited still
reaches `finalizeBestDelivered` — a gate-verified delivery must never be lost to the
driver's pull discipline. Analyst-on-settle hooks do NOT fire here (the driver has stopped;
nobody is left to read a finding, and analysts spend real compute). Returns the count.

###### Returns

`Promise`\<`number`\>

##### finishAnalysis()

> **finishAnalysis**(`input`): `Promise`\<`void`\>

Await opted-in manager-end analyst agents inside the original scope and resource limits.
Their findings remain evidence and never replace the manager's output or enter its ledger.

###### Parameters

###### input

###### status

`"done"` \| `"down"`

###### output?

`unknown`

###### reason?

`string`

###### Returns

`Promise`\<`void`\>

##### beginDriverAttempt()

> **beginDriverAttempt**(`attempt`): `void`

Mark the start of one driver attempt, so deliveries are attributed to the turn that got them.

###### Parameters

###### attempt

`number`

###### Returns

`void`

##### endDriverAttempt()

> **endDriverAttempt**(`outcome`): `Promise`\<`void`\>

Mark the end of the current driver attempt. A completed turn acknowledges what it received;
 a failed one leaves its deliveries unacknowledged for the next re-entry to name.

###### Parameters

###### outcome

`"completed"` \| `"failed"`

###### Returns

`Promise`\<`void`\>

##### hasOpenWork()

> **hasOpenWork**(`options?`): `boolean`

True while this manager has work it must hear back about: a worker running, a result or
 question not yet delivered, or a tool call still running past its response fence. A turn
 that ends with open work is a wait, not a completion. Parking can exclude settlement
 notifications already committed through drainResolved; all other pending work still counts.

###### Parameters

###### options?

###### includeSettled?

`boolean`

###### Returns

`boolean`

##### awaitWake()

> **awaitWake**(`input`): `Promise`\<[`ManagerWake`](#managerwake) \| `undefined`\>

Wait, with no model turn, until something reaches this manager's inbox, the heartbeat
 elapses, or the deadline warning comes due; then deliver everything that arrived. Undefined
 when no work is open or the signal aborted.

###### Parameters

###### input

[`AwaitWakeInput`](#awaitwakeinput)

###### Returns

`Promise`\<[`ManagerWake`](#managerwake) \| `undefined`\>

##### awaitSettlement()

> **awaitSettlement**(`workerIds`, `signal?`): `Promise`\<readonly `string`[]\>

Wait in code, with no model turn, until at least one of `workerIds` has settled into this
 manager's ledger; returns the ids that have. Nothing is taken from the inbox: the manager
 still receives each settlement in its own wake. Empty when none of them is live or settled.

###### Parameters

###### workerIds

readonly `string`[]

###### signal?

`AbortSignal`

###### Returns

`Promise`\<readonly `string`[]\>

##### receiveLeadMessage()

> **receiveLeadMessage**(`message`): `boolean`

Queue a steer or answer from this manager's lead for its next wake. False when the message
 is neither. The publish is in-process; a durable subscriber records it.

###### Parameters

###### message

`unknown`

###### Returns

`boolean`

##### queuedLeadMessages()

> **queuedLeadMessages**(): readonly `number`[]

The bus sequence numbers of the lead messages (steers and answers) queued for this manager's
 next wake and not yet delivered.

###### Returns

readonly `number`[]

##### awaitLeadMessage()

> **awaitLeadMessage**(`signal`): `Promise`\<`void`\>

Resolve when the next lead message is queued for this manager, or when `signal` aborts.
 Takes nothing from the inbox.

###### Parameters

###### signal

`AbortSignal`

###### Returns

`Promise`\<`void`\>

##### openToolReceipt()

> **openToolReceipt**(`tool`): `string`

Register a tool call that outlived its response fence; returns the receipt its caller is
 given. The call is open work until [CoordinationTools.settleToolReceipt](#settletoolreceipt).

###### Parameters

###### tool

`string`

###### Returns

`string`

##### settleToolReceipt()

> **settleToolReceipt**(`receipt`, `outcome`): `Promise`\<`void`\>

Publish the outcome of a receipted tool call to the inbox, where the next wake delivers it.

###### Parameters

###### receipt

`string`

###### outcome

\{ `ok`: `true`; `value`: `unknown`; \} \| \{ `ok`: `false`; `error`: `unknown`; \}

###### Returns

`Promise`\<`void`\>

##### reentryState()

> **reentryState**(): [`ManagerReentryState`](runtime.md#managerreentrystate)

The run state a re-entered manager is told, read from this coordinator's own records.

###### Returns

[`ManagerReentryState`](runtime.md#managerreentrystate)

##### checkReads()

> **checkReads**(): readonly [`CheckRead`](#checkread)[]

Every time this manager's completion check ran, oldest first: each `submit_result`, and each
 turn end the manager recorded through [CoordinationTools.recordCheckRead](#recordcheckread).

###### Returns

readonly [`CheckRead`](#checkread)[]

##### recordCheckRead()

> **recordCheckRead**(`read`): [`CheckRead`](#checkread)

Record a check read that happened outside `submit_result`, such as a turn end.

###### Parameters

###### read

###### source

`"submit"` \| `"turn-end"`

###### verdict?

[`CheckVerdict`](runtime.md#checkverdict)

###### unavailable?

`string`

###### Returns

[`CheckRead`](#checkread)

##### blocked()

> **blocked**(): readonly [`BlockedToolReport`](runtime.md#blockedtoolreport)[]

Every `report_blocked` whose probe failed too, in report order. A blocked tool is evidence,
 not a terminal condition: the run goes on, and turns without progress pace it with longer
 barren pauses until the check, the deadline, the budget or a cancel ends it.

###### Returns

readonly [`BlockedToolReport`](runtime.md#blockedtoolreport)[]

***

### AwaitWakeInput

What a manager waits for, from `awaitWake`.

#### Properties

##### attempt?

> `readonly` `optional` **attempt?**: `number`

The driver attempt the wake will start: its deliveries are acknowledged when that turn
 completes, and named again on re-entry when it fails. Omit for the current attempt.

##### signal

> `readonly` **signal**: `AbortSignal`

##### heartbeatMs

> `readonly` **heartbeatMs**: `number`

Wake with no event after this long, so a waiting manager can reconsider.

##### quietWhileProgressing?

> `readonly` `optional` **quietWhileProgressing?**: `boolean`

The wake starts a model turn: a heartbeat that finds every live worker progressing is
 re-armed instead of returned. A caller that uses the heartbeat as a poll bound omits it.

##### debounceMs

> `readonly` **debounceMs**: `number`

After the first event, wait this long for more and deliver them together.

##### deadlineAt?

> `readonly` `optional` **deadlineAt?**: `number`

Epoch ms of a deadline warning: wake once then, with or without an event.

##### alsoWakeOn?

> `readonly` `optional` **alsoWakeOn?**: `Promise`\<`unknown`\>

Something outside the bus that also ends the wait, such as a delivery to the manager's own
 inbox.

***

### ManagerWake

One wake of a manager that ended its turn with work open.

#### Properties

##### reason

> `readonly` **reason**: `"deadline"` \| `"events"` \| `"heartbeat"`

`events`: something reached the inbox. `heartbeat`: the heartbeat elapsed with nothing new.
 `deadline`: the deadline warning came due.

##### events

> `readonly` **events**: readonly (`Record`\<`string`, `unknown`\> & `object`)[]

Everything that reached the inbox since the last turn, in bus order.

##### live

> `readonly` **live**: readonly `Record`\<`string`, `unknown`\>[]

Workers still running.

##### freeSlots

> `readonly` **freeSlots**: `number` \| `null`

How many more workers can start now; `null` when uncapped.

##### environmentWait?

> `readonly` `optional` **environmentWait?**: `object`

Why held environment places do not come free for the workers that wait for one.

###### waiting

> `readonly` **waiting**: `number`

###### for

> `readonly` **for**: readonly `string`[]

##### idleMs

> `readonly` **idleMs**: `number`

How long the manager waited, with no model turn, before this wake.

##### quietHeartbeats?

> `readonly` `optional` **quietHeartbeats?**: `number`

Heartbeats that elapsed with every live worker still progressing, and woke no turn.

***

### QuestionOption

#### Properties

##### label

> `readonly` **label**: `string`

##### tradeoff

> `readonly` **tradeoff**: `string`

***

### Question

#### Extended by

- [`QuestionRecord`](runtime.md#questionrecord)

#### Properties

##### id

> `readonly` **id**: `string`

Names this one question in its run. Runtime draws it and never gives it to another.

##### from

> `readonly` **from**: `string`

##### askedAs?

> `readonly` `optional` **askedAs?**: `string`

The asker's own id for it, when a worker that manages work of its own raised it. The answer
 goes down under this id, the only one the asker knows.

##### level

> `readonly` **level**: [`QuestionLevel`](#questionlevel)

##### question

> `readonly` **question**: `string`

##### reason

> `readonly` **reason**: `string`

##### urgency

> `readonly` **urgency**: [`QuestionUrgency`](#questionurgency)

##### options?

> `readonly` `optional` **options?**: readonly [`QuestionOption`](#questionoption)[]

***

### DelegateError

What killed a delegation, projected for the calling agent: the rejection's name and message.
 `reason` is a four-word code (`driver-failed`), and a code alone is not diagnosable — the
 supervisor attaches the rejection to the result precisely so a caller can read it.

#### Properties

##### name

> **name**: `string`

##### message

> **message**: `string`

***

### DelegateHandlerOptions

**`Stable`**

#### Properties

##### router

> **router**: [`RouterTransportConfig`](runtime.md#routertransportconfig)

The supervisor brain's router substrate (REQUIRED — the default supervisor is router-brained).

##### supervisorProfile

> **supervisorProfile**: `AgentProfile`

Exact executable supervisor identity selected by the trusted composition root.

##### backend

> **backend**: [`ExecutorConfig`](runtime.md#executorconfig)

WHERE the authored workers run. Required for `supervise()` to spawn anything.

##### deliverable?

> `optional` **deliverable?**: [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\>

The completion oracle the authored workers settle against (settled ⟺ delivered).

##### allowedModels?

> `optional` **allowedModels?**: readonly `string`[]

Restrict the run to this subset of models.

***

### McpEventRecord

**`Experimental`**

One immutable journaled record exposed through the subscription surface.

#### Properties

##### sequence

> `readonly` **sequence**: `number`

**`Experimental`**

##### pursuitId

> `readonly` **pursuitId**: `string`

**`Experimental`**

##### kind

> `readonly` **kind**: `"event"` \| `"decision"`

**`Experimental`**

##### observedAt

> `readonly` **observedAt**: `number`

**`Experimental`**

##### digest

> `readonly` **digest**: `string`

**`Experimental`**

##### previousDigest?

> `readonly` `optional` **previousDigest?**: `string`

**`Experimental`**

Digest of the previous record in the journal; absent on the first record.

##### payload

> `readonly` **payload**: `unknown`

**`Experimental`**

The native runtime hook event or decision point, verbatim.

***

### McpEventSource

**`Experimental`**

The native event source. The default adapter wraps a durable `ObserverJournal`.

#### Methods

##### read()

> **read**(): `Promise`\<readonly [`McpEventRecord`](#mcpeventrecord)[]\>

**`Experimental`**

###### Returns

`Promise`\<readonly [`McpEventRecord`](#mcpeventrecord)[]\>

***

### EventSubscription

**`Experimental`**

Registered subscription state. The cursor is the last ACKNOWLEDGED sequence.

#### Properties

##### subscriptionId

> `readonly` **subscriptionId**: `string`

**`Experimental`**

##### key

> `readonly` **key**: `string`

**`Experimental`**

##### kinds

> `readonly` **kinds**: readonly (`"event"` \| `"decision"`)[]

**`Experimental`**

##### cursor

> **cursor**: `number`

**`Experimental`**

##### createdAt

> `readonly` **createdAt**: `number`

**`Experimental`**

##### expiresAt

> `readonly` **expiresAt**: `number` \| `null`

**`Experimental`**

***

### EventSubscriptionStore

**`Experimental`**

Injectable subscription store. The default is in-memory; durable owners may supply their own.

#### Methods

##### get()

> **get**(`subscriptionId`): `Promise`\<[`EventSubscription`](#eventsubscription) \| `null`\>

**`Experimental`**

###### Parameters

###### subscriptionId

`string`

###### Returns

`Promise`\<[`EventSubscription`](#eventsubscription) \| `null`\>

##### findByKey()

> **findByKey**(`key`): `Promise`\<[`EventSubscription`](#eventsubscription) \| `null`\>

**`Experimental`**

###### Parameters

###### key

`string`

###### Returns

`Promise`\<[`EventSubscription`](#eventsubscription) \| `null`\>

##### put()

> **put**(`subscription`): `Promise`\<`void`\>

**`Experimental`**

###### Parameters

###### subscription

[`EventSubscription`](#eventsubscription)

###### Returns

`Promise`\<`void`\>

##### delete()

> **delete**(`subscriptionId`): `Promise`\<`void`\>

**`Experimental`**

###### Parameters

###### subscriptionId

`string`

###### Returns

`Promise`\<`void`\>

***

### SpawnResourceBytes

One successful read: what the child receives, plus the identity the journal records.

#### Properties

##### content

> `readonly` **content**: `string`

The file's text, or its base64 when `encoding` says so.

##### byteLength

> `readonly` **byteLength**: `number`

Size and digest of the file itself, whatever `content` holds.

##### sha256

> `readonly` **sha256**: `string`

##### encoding?

> `readonly` `optional` **encoding?**: `"base64"`

Set when the file is not UTF-8 text.

##### readFrom?

> `readonly` `optional` **readFrom?**: `string`

The absolute path the bytes came from, when the reader knows it.

***

### TemporaryReadFailure

A read the environment could not serve for now: its host agent restarting, its sidecar busy, or
 its service at capacity. Nothing was judged about the file.

#### Properties

##### retryAfterMs?

> `readonly` `optional` **retryAfterMs?**: `number`

The wait the environment asked for, when it named one.

***

### SpawnResourceReader

Where a by-path resource's bytes come from. `describe` names the source in a refusal so a
manager can tell which filesystem was consulted.

#### Properties

##### describe

> `readonly` **describe**: `string`

#### Methods

##### read()

> **read**(`path`): `Promise`\<[`SpawnResourceRead`](#spawnresourceread)\>

###### Parameters

###### path

`string`

###### Returns

`Promise`\<[`SpawnResourceRead`](#spawnresourceread)\>

***

### SpawnResourceEnvironment

The part of an execution environment a by-path resource needs.

#### Properties

##### id

> `readonly` **id**: `string`

#### Methods

##### read()

> **read**(`path`): `Promise`\<`string`\>

###### Parameters

###### path

`string`

###### Returns

`Promise`\<`string`\>

##### exec()?

> `optional` **exec**(`command`, `options?`): `Promise`\<`ExecResult`\>

Runs in the manager's workspace. Without it only text by a root-relative path is readable.

###### Parameters

###### command

`string`

###### options?

`ExecRequest`

###### Returns

`Promise`\<`ExecResult`\>

***

### ResolvedSpawnResourcePath

#### Properties

##### at

> `readonly` **at**: `string`

The `resources` location, e.g. `files[0].resource` or `skills[2]`.

##### path

> `readonly` **path**: `string`

The path as the manager wrote it.

##### byteLength

> `readonly` **byteLength**: `number`

##### sha256

> `readonly` **sha256**: `string`

##### readFrom?

> `readonly` `optional` **readFrom?**: `string`

The absolute path the bytes came from, when the reader knows it.

##### mountedAs?

> `readonly` `optional` **mountedAs?**: `string`

Where the child finds a binary file: base64 text it was told how to restore.

***

### SpawnResourcePathIssue

One resource that could not be read, and the call that would work.

#### Properties

##### at

> `readonly` **at**: `string`

##### reason

> `readonly` **reason**: `string`

##### temporary?

> `readonly` `optional` **temporary?**: [`TemporaryReadFailure`](#temporaryreadfailure)

Set when the read failed only because the environment could not answer for now.

***

### CheckRead

One time the check ran inside the run, whatever started it.

#### Properties

##### read

> `readonly` **read**: `number`

1-based count of check reads in this manager, the unavailable ones included.

##### attempt

> `readonly` **attempt**: `number`

The driver attempt the read belongs to.

##### at

> `readonly` **at**: `number`

Epoch ms.

##### source

> `readonly` **source**: `"submit"` \| `"turn-end"`

`submit`: a `submit_result` call. `turn-end`: the turn ended with no accepted result.

##### verdict?

> `readonly` `optional` **verdict?**: [`CheckVerdict`](runtime.md#checkverdict)

Absent when the check could not run.

##### unavailable?

> `readonly` `optional` **unavailable?**: `string`

Why the check could not run.

## Type Aliases

### LocalHarness

> **LocalHarness** = `Extract`\<`AgentHarnessId`, `MaterializerHarnessId`\>

A harness the local path can launch: a registry row whose profile also lowers through the shared
materializer. `LOCAL_HARNESSES` narrows it at runtime to the rows this path can run unattended
with a chosen model. The id is the shared `HarnessType` vocabulary; the executable comes from the
row's `names.binary`.

***

### SpawnRefusalCause

> **SpawnRefusalCause** = `"model-route"` \| `"bridge-full"` \| `"unmountable-tool"` \| `"unprovisionable-profile"`

Why a pre-flight refused a spawn. Each cause is a distinct, separately countable decision.

***

### QuestionLevel

> **QuestionLevel** = `"worker"` \| `"driver"` \| `"loop"`

***

### QuestionUrgency

> **QuestionUrgency** = `"continue-without"` \| `"blocks-step"` \| `"blocks-run"`

***

### DelegateResult

> **DelegateResult** = \{ `status`: `"winner"`; `out`: `unknown`; `outRef`: `string`; `spentTotal`: [`Spend`](runtime.md#spend-1); \} \| \{ `status`: `"no-winner"`; `reason`: `string`; `error?`: [`DelegateError`](#delegateerror); `spentTotal`: [`Spend`](runtime.md#spend-1); \}

The synchronous result the `delegate` tool returns to the calling agent: the delivered output (or
 the no-winner reason) PLUS the conserved spend of the whole delegation.

***

### SpawnResourceRead

> **SpawnResourceRead** = `object` & [`SpawnResourceBytes`](#spawnresourcebytes) \| \{ `ok`: `false`; `reason`: `string`; `temporary?`: [`TemporaryReadFailure`](#temporaryreadfailure); \}

#### Union Members

`object` & [`SpawnResourceBytes`](#spawnresourcebytes)

***

##### Type Literal

\{ `ok`: `false`; `reason`: `string`; `temporary?`: [`TemporaryReadFailure`](#temporaryreadfailure); \}

###### ok

> `readonly` **ok**: `false`

###### reason

> `readonly` **reason**: `string`

###### temporary?

> `readonly` `optional` **temporary?**: [`TemporaryReadFailure`](#temporaryreadfailure)

Set when the environment could not answer for now, so the same call can succeed later.

***

### ResolveSpawnResourcePathsResult

> **ResolveSpawnResourcePathsResult** = \{ `ok`: `true`; `profile`: `unknown`; `resolved`: readonly [`ResolvedSpawnResourcePath`](#resolvedspawnresourcepath)[]; \} \| \{ `ok`: `false`; `at`: `string`; `reason`: `string`; `issues?`: readonly [`SpawnResourcePathIssue`](#spawnresourcepathissue)[]; \}

#### Union Members

##### Type Literal

\{ `ok`: `true`; `profile`: `unknown`; `resolved`: readonly [`ResolvedSpawnResourcePath`](#resolvedspawnresourcepath)[]; \}

***

##### Type Literal

\{ `ok`: `false`; `at`: `string`; `reason`: `string`; `issues?`: readonly [`SpawnResourcePathIssue`](#spawnresourcepathissue)[]; \}

###### ok

> `readonly` **ok**: `false`

###### at

> `readonly` **at**: `string`

###### reason

> `readonly` **reason**: `string`

###### issues?

> `readonly` `optional` **issues?**: readonly [`SpawnResourcePathIssue`](#spawnresourcepathissue)[]

Every resource refused by this call, the one above first, so one retry can fix them all.

## Variables

### LOCAL\_HARNESSES

> `const` **LOCAL\_HARNESSES**: readonly [`LocalHarness`](#localharness)[]

Every local harness, in registry order: the one list `AGENT_RUNTIME_LOCAL_HARNESSES` and any
 other harness enumeration reads. A row that launches once, unattended, with a chosen model is a
 local harness.

## Functions

### createSiblingSandboxExecutor()

> **createSiblingSandboxExecutor**(`options`): [`DelegationExecutor`](#delegationexecutor)

**`Experimental`**

Wrap a raw sandbox SDK client so the kernel emits
`loop.iteration.dispatch` events with `{ placement: 'sibling', sandboxId }`.

The returned client `.create()` delegates to the underlying client; the
only added behavior is a `describePlacement` tag the kernel reads.

#### Parameters

##### options

[`SiblingSandboxExecutorOptions`](#siblingsandboxexecutoroptions)

#### Returns

[`DelegationExecutor`](#delegationexecutor)

***

### createFleetWorkspaceExecutor()

> **createFleetWorkspaceExecutor**(`options`): [`DelegationExecutor`](#delegationexecutor)

**`Experimental`**

Build an executor that resolves each delegated iteration to an existing
machine in `fleet`. The fleet's shared-workspace policy means the worker
machine sees the caller's filesystem — diffs land in-place with no
cross-sandbox copy step.

#### Parameters

##### options

[`FleetWorkspaceExecutorOptions`](#fleetworkspaceexecutoroptions)

#### Returns

[`DelegationExecutor`](#delegationexecutor)

***

### harnessNativeToolNames()

> **harnessNativeToolNames**(`harness`): readonly `string`[] \| `undefined`

The tool names `harness` publishes natively, or `undefined` when no list has been sourced for it.
The two are different facts and a caller must not read one as the other.

#### Parameters

##### harness

`"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"` \| `"github-copilot"` \| `"qwen-code"` \| `"deepseek-harness"` \| `"goose"` \| `"antigravity"` \| `"bionic"`

#### Returns

readonly `string`[] \| `undefined`

***

### collidesWithHarnessNativeTool()

> **collidesWithHarnessNativeTool**(`name`): readonly `AgentHarnessId`[]

The sourced harnesses that publish `name` natively — empty when the name is clear of all of them.

The comparison folds case. A model resolving a bare word out of a prompt does not hold the
harness's exact casing, so `task` and `Task` are one collision, not two distinct names.

#### Parameters

##### name

`string`

#### Returns

readonly `AgentHarnessId`[]

***

### createKbGate()

> **createKbGate**(`options?`): (`candidate`) => `Promise`\<[`KbGateResult`](#kbgateresult)\>

**`Experimental`**

Build a fail-closed KB gate. The returned function runs the built-in floor
(passage-non-empty → passage-present → value-in-passage → no-circular-citation)
then any consumer judges, returning on the first veto.

#### Parameters

##### options?

[`CreateKbGateOptions`](#createkbgateoptions) = `{}`

#### Returns

(`candidate`) => `Promise`\<[`KbGateResult`](#kbgateresult)\>

***

### createMcpServer()

> **createMcpServer**(`options?`): [`McpServer`](#mcpserver)

**`Experimental`**

Stdio JSON-RPC MCP server exposing the generic `delegate` verb, the `events_*` tools and the caller's extra tools to sandbox coding-harness agents.

#### Parameters

##### options?

[`McpServerOptions`](#mcpserveroptions) = `{}`

#### Returns

[`McpServer`](#mcpserver)

***

### createStdioToolServer()

> **createStdioToolServer**(`options`): [`StdioToolServer`](#stdiotoolserver)

Build the generic stdio JSON-RPC tool server.

#### Parameters

##### options

[`StdioToolServerOptions`](#stdiotoolserveroptions)

#### Returns

[`StdioToolServer`](#stdiotoolserver)

***

### createCoordinationTools()

> **createCoordinationTools**(`opts`): [`CoordinationTools`](#coordinationtools)

Build the driver's MCP tools over a live scope.

#### Parameters

##### opts

[`CoordinationToolsOptions`](#coordinationtoolsoptions)

#### Returns

[`CoordinationTools`](#coordinationtools)

***

### createDelegateHandler()

> **createDelegateHandler**(`options`): (`raw`) => `Promise`\<[`DelegateResult`](#delegateresult)\>

Build the `delegate` tool handler. Closes over the injected supervisor substrate (`router` /
`backend` / `deliverable`); each call routes the agent's intent to `delegate()` and returns the
delivered output with its conserved cost.

#### Parameters

##### options

[`DelegateHandlerOptions`](#delegatehandleroptions)

#### Returns

(`raw`) => `Promise`\<[`DelegateResult`](#delegateresult)\>

***

### hostDirectoryReader()

> **hostDirectoryReader**(`root`): [`SpawnResourceReader`](#spawnresourcereader-1)

The host-directory reader: a manager whose workspace is a directory this process can open. It
 refuses a path that leaves `root`, also through a link, and a file over the size limit.

#### Parameters

##### root

`string`

#### Returns

[`SpawnResourceReader`](#spawnresourcereader-1)

***

### environmentReader()

> **environmentReader**(`environment`): [`SpawnResourceReader`](#spawnresourcereader-1)

The environment reader: a manager running inside a provider environment.

The environment says where the workspace is: `exec` runs there, so its own `pwd` is the root and
its own `realpath` settles symlinks and `..` before anything is read. A provider's `read()` may
resolve a relative path from another directory, so the located absolute path is what it is given.
`read()` returns a string. Bytes it cannot carry are encoded by the environment into a file of
its workspace, read as text, and removed.

A path naming `.sidecar` is refused whatever the provider allows: on a tangle sandbox that tree
holds the guest's control token (#1284).

#### Parameters

##### environment

[`SpawnResourceEnvironment`](#spawnresourceenvironment)

#### Returns

[`SpawnResourceReader`](#spawnresourcereader-1)

***

### resolveSpawnResourcePaths()

> **resolveSpawnResourcePaths**(`profile`, `reader`): `Promise`\<[`ResolveSpawnResourcePathsResult`](#resolvespawnresourcepathsresult)\>

Replace every `{ kind: 'inline', name, path }` under `profile.resources` with the inline
resource its bytes make. Returns the profile unchanged (same reference) when nothing names a
path, so callers pay nothing on the common case.

`reader` is `undefined` when the manager has no workspace to read, in which case a path is refused
with the reason and what to do instead.

#### Parameters

##### profile

`unknown`

##### reader

[`SpawnResourceReader`](#spawnresourcereader-1) \| `undefined`

#### Returns

`Promise`\<[`ResolveSpawnResourcePathsResult`](#resolvespawnresourcepathsresult)\>

## References

### AnalystRegistry

Re-exports [AnalystRegistry](runtime.md#analystregistry)

***

### MakeWorkerAgent

Re-exports [MakeWorkerAgent](runtime.md#makeworkeragent)

***

### WorkerSpawnContext

Re-exports [WorkerSpawnContext](runtime.md#workerspawncontext)

***

### CoordinationEvent

Re-exports [CoordinationEvent](runtime.md#coordinationevent)
