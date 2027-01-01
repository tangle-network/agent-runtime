[**@tangle-network/agent-runtime**](README.md)

***

[@tangle-network/agent-runtime](README.md) / testing

# testing

## Interfaces

### PeerAuditAccess

Run-owned read routing between sibling managers. It grants no mutation tools.

#### Methods

##### register()

> **register**(`nodeId`, `tools`): `void`

###### Parameters

###### nodeId

`string`

###### tools

readonly [`McpToolDescriptor`](mcp.md#mcptooldescriptor)[]

###### Returns

`void`

##### read()

> **read**(`peerId`, `tool`, `args`): `Promise`\<`unknown`\>

###### Parameters

###### peerId

`string`

###### tool

`"observe_agent"` \| `"read_journal"`

###### args

`Record`\<`string`, `unknown`\>

###### Returns

`Promise`\<`unknown`\>

***

### GraphSubtasks

How a run starts an agent graph as ONE subtask of a manager (`run_graph`). `supervise()`
 supplies it when it owns the worker path: the graph's root node then runs as a nested manager
 under the graph's node pinning, inside the caller's reservation.

#### Properties

##### prepare

> `readonly` **prepare**: (`input`) => `Promise`\<[`GraphSubtaskPreparation`](#graphsubtaskpreparation)\>

Validate a graph a manager wrote, or load a stored one by digest, and compose the exact root
 profile the spawn runs. Never throws: a refusal carries its reason.

###### Parameters

###### input

###### graph?

`unknown`

###### graphDigest?

`string`

###### mapItem?

`boolean`

Set by Runtime for a maps edge's item graph, which the run's own graph holds and which may
 therefore carry check nodes. A graph a manager wrote never sets it.

###### Returns

`Promise`\<[`GraphSubtaskPreparation`](#graphsubtaskpreparation)\>

***

### SpawnRefusal

A pre-flight's refusal: the cause it decided on, and the operator-facing evidence for it.

#### Properties

##### cause

> `readonly` **cause**: [`SpawnRefusalCause`](mcp.md#spawnrefusalcause)

##### detail

> `readonly` **detail**: `string`

Names the exact thing that failed — the unrouted wire id, the admission numbers, the tool.

***

### SpawnPreflightContext

What a pre-flight sees: the authored child profile and the spawn it is being asked to admit.

#### Properties

##### label

> `readonly` **label**: `string`

##### key?

> `readonly` `optional` **key?**: `string`

##### task

> `readonly` **task**: `unknown`

##### resources?

> `readonly` `optional` **resources?**: `ResourceRequest`

***

### PriorCoordination

Coordination evidence loaded from prior processes of one durable supervised run.

#### Properties

##### ownerId?

> `readonly` `optional` **ownerId?**: `string`

The owner filter used for this replay. Omitted only for the compatibility all-owner read.

##### questions

> `readonly` **questions**: readonly [`QuestionRecord`](runtime.md#questionrecord)[]

Every question the prior process raised, with answer-status folded in, raise order.

##### findings

> `readonly` **findings**: readonly [`AnalystFindingEvent`](runtime.md#analystfindingevent)[]

Every analyst finding the prior process published, publish order.

##### escalations

> `readonly` **escalations**: readonly [`QuestionEscalationRecord`](runtime.md#questionescalationrecord)[]

Every `ask_parent` escalation the prior process made, raise order. An undelivered one names a
question the run raised that nothing above it received — retained so a resuming operator sees
it, never auto-redelivered.

##### analystDefinitions

> `readonly` **analystDefinitions**: readonly [`DefinedAnalystRecord`](runtime.md#definedanalystrecord)[]

Every lens the prior process DEFINED at run time, definition order. The exact authored bytes
and their digest, so an invented lens can be re-registered and any finding it produced can be
traced to the words that produced it. Re-registration is the owner's decision, never automatic:
the registry may have changed between processes.

##### continuations

> `readonly` **continuations**: readonly [`ContinuationInstruction`](runtime.md#continuationinstruction)[]

Every authorized continuation, in commit order. These are evidence, never replayed to a new
worker automatically.

##### deliveryEvidence

> `readonly` **deliveryEvidence**: readonly [`CoordinationDeliveryEvidence`](#coordinationdeliveryevidence)[]

Delivery intent and result records in commit order, linked to receipts by `receiptId`.

##### mail

> `readonly` **mail**: readonly [`PeerMailEvent`](runtime.md#peermailevent)[]

Every peer-mail attempt the prior process made, delivered and refused alike, in commit order.
Evidence of what siblings told each other; never replayed into a new worker's inbox.

##### records

> `readonly` **records**: readonly [`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>[]

Exact source-bus stamps in durable append order. Bus `seq` restarts with each process; append
order remains the cross-process replay order.

***

### DriverAgentOptions

#### Properties

##### name

> `readonly` **name**: `string`

##### brain

> `readonly` **brain**: [`ToolLoopChat`](runtime.md#toolloopchat)

The driver-LLM seam — ONE inference turn over the conversation + the coordination tool specs
 (the canonical `ToolLoopChat`): a scripted mock offline, the router's tool-calling in
 production, or a sandboxed harness. The same seam every tool-loop uses; no bespoke shape.

##### expectedModel?

> `readonly` `optional` **expectedModel?**: `string`

Profile-declared model for a production Router brain. When set, every turn must report this
exact provider-observed model before its output is accepted. Omitted by scripted test brains.

##### onProviderModel?

> `readonly` `optional` **onProviderModel?**: (`model`) => `void`

Runtime-owned observation sink for the provider identity of each settled driver turn.

###### Parameters

###### model

`string` \| `undefined`

###### Returns

`void`

##### blobs

> `readonly` **blobs**: [`ResultBlobStore`](runtime.md#resultblobstore)

Shared blob store — `observe_agent` reads settled outputs through it.

##### makeWorkerAgent

> `readonly` **makeWorkerAgent**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Resolve a spawned `profile` to a worker LEAF or a driver child (the recursion seam).

##### graphs?

> `readonly` `optional` **graphs?**: [`GraphSubtasks`](#graphsubtasks)

Serve `run_graph` — see `CoordinationToolsOptions.graphs`.

##### authorizeDownMessage?

> `readonly` `optional` **authorizeDownMessage?**: [`AuthorizeDownMessage`](#authorizedownmessage)

##### perWorker

> `readonly` **perWorker**: [`Budget`](runtime.md#budget-11)

Per-child budget reserved from the conserved pool on each spawn.

##### preserveOwnerTurns?

> `readonly` `optional` **preserveOwnerTurns?**: `true`

Allow the manager's own metered turn after child admission reaches its protected share.

##### deliverable?

> `readonly` `optional` **deliverable?**: [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\>

Independent completion check for work the driver performs itself. When present, the driver
 receives `submit_result`; the first passing submission ends the loop and becomes the output.

##### onAcceptedSubmission?

> `readonly` `optional` **onAcceptedSubmission?**: (`result`) => `void`

Receives a result only after this manager's completion check accepted it.

###### Parameters

###### result

`unknown`

###### Returns

`void`

##### analysts?

> `readonly` `optional` **analysts?**: [`AnalystRegistry`](runtime.md#analystregistry)

The analyst lenses available to the driver. Required for `analyzeOnSettle` (and `run_analyst`).
 Unset → no analyst feed (status quo: the driver gets settled outputs, no findings).

##### escalateQuestion?

> `readonly` `optional` **escalateQuestion?**: [`EscalateQuestion`](durable.md#escalatequestion-2)

Where an `ask_parent` question goes when it leaves this manager. Omit = `no-parent`.

##### onChildQuestionInbox?

> `readonly` `optional` **onChildQuestionInbox?**: (`inbox`) => `void`

Receives this manager's intake for questions its child managers raise.

###### Parameters

###### inbox

[`ChildQuestionInbox`](#childquestioninbox)

###### Returns

`void`

##### analyzeOnSettle?

> `readonly` `optional` **analyzeOnSettle?**: readonly (`string` \| [`AnalyzeOnSettleRoute`](durable.md#analyzeonsettleroute))[]

Analyst kind ids run AUTOMATICALLY when a worker settles `done` — each result re-enters as a
 `finding` the driver pulls and composes its next steer from. The UP-leg of the self-improving
 loop. Omit/empty = no auto-analysis (status quo). Requires `analysts`.

##### mapOnSettle?

> `readonly` `optional` **mapOnSettle?**: readonly [`MapOnSettleRoute`](durable.md#maponsettleroute)[]

Maps expanded when their source worker settles (`CoordinationToolsOptions.mapOnSettle`).

##### routeFlow?

> `readonly` `optional` **routeFlow?**: [`RouteFlow`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

The flow this manager runs (`CoordinationToolsOptions.routeFlow`). Requires the runtime flow
 brain, which makes no model call.

##### decideGate?

> `readonly` `optional` **decideGate?**: [`DecideGate`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Answers the gates of `routeFlow` (`CoordinationToolsOptions.decideGate`).

##### sourceEvidenceRefs?

> `readonly` `optional` **sourceEvidenceRefs?**: readonly `string`[]

Trusted source refs for this manager’s existing observe_agent capability.

##### peerAudit?

> `readonly` `optional` **peerAudit?**: [`PeerAuditAccess`](#peerauditaccess)

##### watchWorkers?

> `readonly` `optional` **watchWorkers?**: [`WorkerWatchOptions`](durable.md#workerwatchoptions)

Run the ONLINE detector panel over each worker's LIVE tool trace and raise a `finding` the
 moment it loops/error-storms — mid-run evidence to steer on, not a settle-time post-mortem.
 Omit = no online watching.

##### stallAfterMs?

> `readonly` `optional` **stallAfterMs?**: `number`

Idle time after which `observe_agent` reports a worker as stalled (a derived read; nothing is
 killed). Omit = the runtime default.

##### wake?

> `readonly` `optional` **wake?**: [`ManagerWakePolicy`](durable.md#managerwakepolicy)

How Runtime wakes this driver after a turn that ends with work open. Omit = the defaults in
 `./wake`.

##### continuityByProfile?

> `readonly` `optional` **continuityByProfile?**: `Readonly`\<`Record`\<`string`, [`ContinuityMode`](durable.md#continuitymode)\>\>

Default continuity per worker PROFILE NAME — `'resume'` makes spawns of that name re-attach
 to the node's latest settled worker (see
 `CoordinationToolsOptions.continuityByProfile`); `spawn_worker`'s per-call `continuity`
 argument overrides. Omit = every spawn fresh (status quo).

##### preflightSpawn?

> `readonly` `optional` **preflightSpawn?**: [`SpawnPreflight`](#spawnpreflight)

OPT-IN async gate run before every spawn mints an assignment or reserves budget. See
 `CoordinationToolsOptions.preflightSpawn`.

##### spawnCeilings?

> `readonly` `optional` **spawnCeilings?**: [`SpawnCeilings`](mcp.md#spawnceilings)

What the run admits for a launch — `CoordinationToolsOptions.spawnCeilings`.

##### resolveSpawnProfile?

> `readonly` `optional` **resolveSpawnProfile?**: (`profile`) => `AgentProfile`

Pre-journal profile resolution for `preflightSpawn`; see
 `CoordinationToolsOptions.resolveSpawnProfile`.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

##### composeSpawnProfile?

> `readonly` `optional` **composeSpawnProfile?**: (`profile`) => `AgentProfile`

Composition of each authored child profile before identity is fixed —
 `CoordinationToolsOptions.composeSpawnProfile`.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

##### profiles?

> `readonly` `optional` **profiles?**: `ReadonlyMap`\<`string`, [`SuperviseProfileEntry`](runtime.md#superviseprofileentry)\>

The run's validated profiles table — `CoordinationToolsOptions.profiles`.

##### spawnResourceRoot?

> `readonly` `optional` **spawnResourceRoot?**: `string`

See `CoordinationToolsOptions.spawnResourceRoot`.

##### spawnResourceReader?

> `readonly` `optional` **spawnResourceReader?**: [`SpawnResourceReader`](mcp.md#spawnresourcereader-1)

See `CoordinationToolsOptions.spawnResourceReader`.

##### systemPrompt

> `readonly` **systemPrompt**: `string` \| ((`task`) => `string`)

The driver's stance — a string, or built from the task (the worker-driver prompt /
 the generator). INJECTED so the prompt is a pluggable, optimizable role.

##### nodeTools?

> `readonly` `optional` **nodeTools?**: readonly [`McpToolDescriptor`](mcp.md#mcptooldescriptor)[]

Product-selected tools already bound to this exact supervisor node. The same descriptors are
 served over MCP for external supervisors; this arm projects them into router ToolSpecs.

##### toolNames

> `readonly` **toolNames**: readonly `string`[]

Exact bare names to expose from the coordination, node-tool, and direct-work-tool set.
 Runtime never grants an implicit complete tool set.

##### extraTools?

> `readonly` `optional` **extraTools?**: readonly `object`[]

WORK tools the driver may call DIRECTLY (alongside the coordination verbs) — so the driver is
 not a pure manager but a full agent that can ACT (do simple work itself) OR SPAWN (delegate).
 Each is a router tool spec; their names must not collide with the coordination verbs. Pair with
 `executeExtraTool`. Unset → coordination-only (the prior behavior).

##### executeExtraTool?

> `readonly` `optional` **executeExtraTool?**: (`name`, `args`) => `Promise`\<`string` \| `null` \| `undefined`\>

Runs an `extraTools` call. Returns a string result, or null/undefined to signal "not handled"
 so the call falls through to the coordination dispatch. Required iff `extraTools` is set.

###### Parameters

###### name

`string`

###### args

`Record`\<`string`, `unknown`\>

###### Returns

`Promise`\<`string` \| `null` \| `undefined`\>

##### maxTurns?

> `readonly` `optional` **maxTurns?**: `number`

Max driver turns before the loop force-finalizes on the best settled child. Default: no
 turn-count cap. The loop is bounded by the conserved budget pool (every driver turn is metered
 into it), an absolute deadline, the driver's own stop, and abort, all checked before each
 turn. Without a deadline, a manager stops once it has overdrawn its pool by the pool's size
 again, and a brain that reports no usage keeps a 16-turn bound unless a dollar cap applies. A manager awaits one settlement per turn, so the old default of 16 ended any manager
 with more than about 14 workers and tore its unfinished workers down: on
 a 1 + 20 + 400 tree, 124 of 420 agents settled `down` at 16 and none at 0.

##### now?

> `readonly` `optional` **now?**: () => `number`

Injected clock for the in-loop absolute-deadline guard — keeps the deadline check
 deterministic in tests. Defaults to `Date.now`.

###### Returns

`number`

##### stopRule?

> `readonly` `optional` **stopRule?**: [`StopRule`](runtime.md#stoprule-1)

PROGRESS-derived stop (mechanic D). Today a run ends on a ceiling — iterations, tokens,
dollars, deadline, turn cap — which answers "may it continue?" and never "is it still getting
anywhere?". A stop rule reads the run's own progress (best-so-far over settled work, time
since the last settle, the live worker feed) and ends a run that has stopped learning BEFORE
it exhausts a budget.

Composes with, and can never override, the hard guards: `poolStarved` / `deadlinePassed` /
abort / the driver's own stop are evaluated first, so a rule can only ADD a stop.

THRESHOLDS are the caller's judgment, not this module's — build the rule with
`plateau({window, minDelta})` / `noProgressFor({...})` / `allWorkersStalled({...})` from
`supervise/stop-rules`. Omit ⇒ ceilings only (unchanged behavior).

##### onProgressStop?

> `readonly` `optional` **onProgressStop?**: (`reason`, `request?`) => `void`

Called once with the rule's reason when a `stopRule` ends the run — so a caller can record
 WHY a run stopped early instead of inferring it from an unexhausted budget.

###### Parameters

###### reason

`string`

###### request?

[`RunCancelRequest`](runtime.md#runcancelrequest)

###### Returns

`void`

##### compaction?

> `readonly` `optional` **compaction?**: [`ToolLoopCompactionOptions`](durable.md#toolloopcompactionoptions)

Give the driver brain a chapter-lifecycle on its OWN context window. The LLM-brain front doors
 lose to a dumb-Ralph respawn because the brain re-bills its whole coordination transcript every
 turn — the same context overflow a single steered agent suffers, one level up. With this set,
 once the brain's running conversation exceeds `thresholdTokens` it distills the accumulated
 history to a compact progress note and continues fresh: the supervisor analog of respawning
 against external tracking state, except the live `Scope` roster IS the durable state. Default
 off (no behavior change). `distill` defaults to a self-summary authored by the brain combined
 with the factual settled-worker roster; override to supply your own.

##### onEvent?

> `readonly` `optional` **onEvent?**: (`event`, `record`) => `void` \| `Promise`\<`void`\>

Pass-through subscriber for every coordination bus event: settled/question/finding,
 pre-delivery instruction receipts, and steer/answer delivery outcomes. A durable caller uses
 this to append the coordination log. Omit = no observer.

###### Parameters

###### event

[`CoordinationEvent`](runtime.md#coordinationevent)

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

##### replaySettlements?

> `readonly` `optional` **replaySettlements?**: `boolean`

Re-publish resume-time settlements through the awaited observer before the first brain turn.

##### priorCoordination?

> `readonly` `optional` **priorCoordination?**: [`PriorCoordination`](#priorcoordination)

Questions, findings, and authorized continuation receipts loaded from a prior process.
 Questions seed the ledger (`list_questions`, blocking-stop policy); all three feed the resume
 brief. Continuation receipts are evidence only and are never auto-delivered. Omit = fresh.

##### finalizer?

> `readonly` `optional` **finalizer?**: [`SupervisorFinalizer`](runtime.md#supervisorfinalizer)

How the settled-worker ledger becomes the run's output. Default `bestDelivered` — the single
 highest-scoring DELIVERED child (the exact keep-best every existing caller had). Runs under
 the delivered-only invariant (`runFinalizer`): whatever the finalizer, an undelivered or
 invalid child's output stays unreachable.

##### inbox?

> `readonly` `optional` **inbox?**: [`Inbox`](runtime.md#inbox)

Optional shared manager inbox used by a wrapper that must accept messages before async node
setup finishes. Ordinary callers omit it and the driver owns a fresh inbox.

##### controlDir?

> `readonly` `optional` **controlDir?**: `string`

The durable run directory (`SuperviseOptions.runDir` / the `run-layout` event dir) this driver
ACKNOWLEDGES worker-scoped cancel requests from. Each turn the driver reads the layout's
cancellation inbox once, applies any request naming one of ITS OWN workers through that
worker's existing per-child abort (cascading to the worker's subtree and no sibling), and
writes the durable [runtime.WorkerCancellation](runtime.md#workercancellation) acknowledgement: `cancel_requested` when the
abort is issued, `cancelled` only when the worker reaches a terminal `down` on the settle
path, `not_live` when the worker is already gone — a missing worker never reads as success.
Which requests this driver OWNS is set by [controlScope](#controlscope). Omit = no acknowledger
(in-memory runs keep in-process control via handles).

##### steerDir?

> `readonly` `optional` **steerDir?**: `string`

Durable steer directory when it differs from the run-control directory.

##### onCoordinationTools?

> `readonly` `optional` **onCoordinationTools?**: (`tools`, `coordination`) => `void`

Called with this driver's coordination tool descriptors once they exist and before the brain
 loop starts — the seam a node tool uses to call the same verbs in code
 (`SupervisorToolInvocationContext.verbs`).

###### Parameters

###### tools

readonly [`McpToolDescriptor`](mcp.md#mcptooldescriptor)[]

###### coordination

`Pick`\<[`CoordinationTools`](mcp.md#coordinationtools), `"awaitSettlement"`\>

###### Returns

`void`

##### controlScope?

> `readonly` `optional` **controlScope?**: `"run"` \| `"subtree"`

##### abortRun?

> `readonly` `optional` **abortRun?**: (`reason`, `request?`) => `void`

Abort the WHOLE run — the seam a run-scoped cancel request (`cancelRun`) is applied through.
Wired by `supervise()` to the run's ONE cascade controller (the attached root control), so a
run cancel takes the same path a caller's `RootHandle.abort` takes; there is no second
controller and no poller. Read only by the `'run'`-scoped manager with a `controlDir`; omit
and a run-scoped request stays unanswered.

###### Parameters

###### reason

`string`

###### request?

[`RunCancelRequest`](runtime.md#runcancelrequest)

###### Returns

`void`

***

### RunGraphTestOptions

`RunGraphOptions` with the brain REQUIRED — the shape the `/testing` entry's
 `runGraphWithTestBrain` keeps accepting now that `brain` is a production option.

#### Extends

- [`RunGraphOptions`](runtime.md#rungraphoptions)

#### Properties

##### backend?

> `readonly` `optional` **backend?**: [`ExecutorConfig`](runtime.md#executorconfig)

The backend drives managed flow nodes and supplies the default worker executor.
 A custom `makeLeafAgent` overrides leaf execution only. The backend still receives
 the graph JSON contract for managed nodes, including workers with coordination tools
 or execution seats. Supply at least one of `backend` and `makeLeafAgent`.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`backend`](runtime.md#backend-4)

##### driverBackend?

> `readonly` `optional` **driverBackend?**: [`ExecutorConfig`](runtime.md#executorconfig)

WHERE the ROOT node's harness brain runs — forwarded to `supervise()` verbatim (see
 `SuperviseOptions.driverBackend`). Needed when the root node's profile declares an external
 harness (`codex`, `claude-code`, `opencode`): that root is driven by the harness, not by the
 router brain, and automatic execution supports a local `bridge`. Unlike `supervise()`, this
 does NOT default to `backend`: a graph's `backend` places WORKER nodes, so the root driver
 is selected only by this field. Omit = no harness driver, which is correct for a root whose
 `profile.harness` is omitted or `cli-base` (that root runs on the router brain).

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`driverBackend`](runtime.md#driverbackend)

##### makeLeafAgent?

> `readonly` `optional` **makeLeafAgent?**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Leaf-execution override (offline tests / advanced). `runGraph` still owns node pinning,
 directive delivery, and the edge ledger AROUND this seam — only the leaf `act` is yours.
 Slots INSIDE the kernel's authorized path (`SuperviseOptions.makeLeafAgent`), so a node that
 declares the spawn tool still becomes a nested supervisor even under an offline leaf.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`makeLeafAgent`](runtime.md#makeleafagent)

##### hooks?

> `readonly` `optional` **hooks?**: [`RuntimeHooks`](index.md#runtimehooks)

Caller-side runtime hooks (telemetry, policy, product extensions). Composed AFTER the
 graph's own spawn-binding hook on the SAME event stream — the graph never swallows the
 seam supervise() exposes.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`hooks`](runtime.md#hooks-6)

##### onCoordinationEvent?

> `readonly` `optional` **onCoordinationEvent?**: (`context`, `eventId`, `record`) => `void` \| `Promise`\<`void`\>

Commit each product coordination record before graph routing and flow observation.

###### Parameters

###### context

[`SupervisorNodeContext`](runtime.md#supervisornodecontext)

###### eventId

`` `sha256:${string}` ``

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`onCoordinationEvent`](runtime.md#oncoordinationevent)

##### analysts?

> `readonly` `optional` **analysts?**: [`AnalystRegistry`](runtime.md#analystregistry)

The analyst lens registry `analyzes` edges resolve against. ENVIRONMENT — needed only for
 lens analysts; an analyzes edge naming a graph NODE as its analyst needs no registry.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`analysts`](runtime.md#analysts-1)

##### decideGate?

> `readonly` `optional` **decideGate?**: (`request`) => `Promise`\<[`GateDecision`](runtime.md#gatedecision)\>

Answers a flow gate while the process holds the run; the wait counts against its deadline.
 ENVIRONMENT, like `analysts`; required when the graph declares gates.

###### Parameters

###### request

[`GateRequest`](runtime.md#gaterequest)

###### Returns

`Promise`\<[`GateDecision`](runtime.md#gatedecision)\>

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`decideGate`](runtime.md#decidegate)

##### registry?

> `readonly` `optional` **registry?**: [`PromptRegistry`](runtime.md#promptregistry)

Directive registry. Default: the seeded kernel registry (`kernelPromptRegistry()`).

 NOT `SuperviseOptions.registry`, which is the `SuperviseRegistry` name→value table for
 code-valued options. The two share a name and nothing else, and this one wins here — see
 `GRAPH_REFUSED_SUPERVISE_OPTIONS`.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`registry`](runtime.md#registry-2)

##### journal?

> `readonly` `optional` **journal?**: [`SpawnJournal`](runtime.md#spawnjournal)

The run journal the edge ledger and every spawn/settle ride. Default: in-memory.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`journal`](runtime.md#journal-2)

##### blobs?

> `readonly` `optional` **blobs?**: [`ResultBlobStore`](runtime.md#resultblobstore)

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`blobs`](runtime.md#blobs-3)

##### runId?

> `readonly` `optional` **runId?**: `string`

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`runId`](runtime.md#runid-14)

##### authorizeMessage?

> `readonly` `optional` **authorizeMessage?**: (`input`) => [`AuthorizedDownMessage`](durable.md#authorizeddownmessage)

Product authority over every steer/answer instruction (the filter seam). `runGraph` observes
 what it CHANGES: a narrowed instruction ledgers its steer traversal as `stripped`.

###### Parameters

###### input

[`DownMessageAuthorizationInput`](durable.md#downmessageauthorizationinput) & `object`

###### Returns

[`AuthorizedDownMessage`](durable.md#authorizeddownmessage)

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`authorizeMessage`](runtime.md#authorizemessage)

##### checkPlacement?

> `readonly` `optional` **checkPlacement?**: [`GraphCheckPlacement`](runtime.md#graphcheckplacement)

Where check nodes run: a fresh Sandbox box per check, created by `client` on the check account,
 from each node's `environment`. Absent = locally, in the run's working directory (a loopback
 Bridge `cwd` or a `cli-in-place` workspace).

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`checkPlacement`](runtime.md#checkplacement)

##### checkProcess?

> `readonly` `optional` **checkProcess?**: [`GraphCheckProcess`](https://github.com/tangle-network/agent-runtime/blob/main/src/runtime/supervise/stored-graph-check.ts)

Trusted process executor for a workspace already isolated by the evaluator.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`checkProcess`](runtime.md#checkprocess)

##### checkArtifacts?

> `readonly` `optional` **checkArtifacts?**: [`AgentCandidateOutputArtifactPort`](candidate-execution.md#agentcandidateoutputartifactport)

Trusted readable artifact store for declared check outputs, retained before box cleanup.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`checkArtifacts`](runtime.md#checkartifacts)

##### trigger?

> `readonly` `optional` **trigger?**: `Readonly`\<`Record`\<`string`, `unknown`\>\>

Structured event data for GRAPH_INPUT; bound to the run's task identity, never a shell slot.

###### Inherited from

[`RunGraphTestOptions`](#rungraphtestoptions).[`trigger`](#trigger)

##### derivations?

> `readonly` `optional` **derivations?**: [`DerivationLedger`](durable.md#derivationledger)

The derivation ledger the graph's `derive` nodes memoize through, shared across runs. Required
 when a node declares `derive`.

###### Inherited from

[`RunGraphOptions`](runtime.md#rungraphoptions).[`derivations`](runtime.md#derivations)

##### brain

> `readonly` **brain**: [`ToolLoopChat`](runtime.md#toolloopchat)

The ROOT driver's inference seam — a caller-owned `ToolLoopChat` that makes every root
 model call. Use it when the root's decisions must be caller-owned orchestration (a
 deterministic conversation driver, a persona loop with its own LLM calls) rather than a
 router-derived model call. The graph machinery around the seam is unchanged: node pinning,
 directive delivery, the edge ledger, and the journal twin all run the same shipped path,
 and the root profile keeps prompt control (`prompt-control-execution` materialization —
 `systemPrompt`/`instructions` still apply). What moves to the caller with the brain:
 model selection and provider-identity validation (`expectedModel` cannot be enforced on a
 call the runtime did not place) and per-turn usage reporting (a brain that reports no
 usage meters nothing into the pool). Omit = the router brain derived from the root
 profile — the unchanged default. Mutually exclusive with `driverBackend`, and refused
 when the root profile declares an external harness (that root is driven BY the harness).

###### Overrides

[`RunGraphOptions`](runtime.md#rungraphoptions).[`brain`](runtime.md#brain)

##### runContext?

> `readonly` `optional` **runContext?**: [`InMemoryRunContext`](runtime.md#inmemoryruncontext)

Whole-run persistence and ownership. SQL contexts are acquired before replay and compute.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runContext`](runtime.md#runcontext-2)

##### rootHandle?

> `readonly` `optional` **rootHandle?**: [`RootHandle`](runtime.md#roothandle)\<`unknown`\>

Caller-created live handle for observing, steering, or cancelling this root manager. Runtime
attaches it before execution and detaches it after the join barrier.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`rootHandle`](runtime.md#roothandle-2)

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

Caller-owned cancellation for the complete recursive run. Aborting it cascades through the
root scope and every live child, including acquisition and backend execution.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`signal`](runtime.md#signal-38)

##### execution?

> `readonly` `optional` **execution?**: [`AgentExecutionRef`](runtime.md#agentexecutionref)

Trusted candidate and pursuit attribution for the root. The runtime derives profile/task
digests itself from the exact detached values it executes.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`execution`](runtime.md#execution-5)

##### selectSeat?

> `readonly` `optional` **selectSeat?**: [`SelectSeat`](durable.md#selectseat-2)

Resolve an authored subscription stage to one eligible seat and a backend pinned to its
credential reference. The callback may report stage exhaustion with `resumeAt`; Runtime
advances the authored chain and never writes credentials into its record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`selectSeat`](runtime.md#selectseat-1)

##### useProfilePrimarySeat?

> `readonly` `optional` **useProfilePrimarySeat?**: [`UseProfilePrimarySeat`](durable.md#useprofileprimaryseat-2)

Use the profile's exact harness and model as a single stage of `selectSeat` when the
profile has no authored seat chain. The host supplies the same policy on resume.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`useProfilePrimarySeat`](runtime.md#useprofileprimaryseat-1)

##### resolveDeliverable?

> `readonly` `optional` **resolveDeliverable?**: (`input`) => [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

Resolve the completion check for one exact authorized backend-derived child. The callback runs
after spawn authorization and receives a detached immutable context. It may return `undefined`
to use the run-wide `deliverable`, or `null` to omit this child's assignment check and continuation.
Null does not turn completion into acceptance or erase existing backend/descendant verdicts.
An unchecked child must declare compatible tools: leave `inheritSpawnRights` off and author its
coordination grants without `submit_result` or `read_continuation`. Explicit incompatible
grants remain refused; the authorized profile is never rewritten after this callback.

###### Parameters

###### input

[`AuthorizedSpawnContext`](durable.md#authorizedspawncontext)

###### Returns

[`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDeliverable`](runtime.md#resolvedeliverable-1)

##### coordination?

> `readonly` `optional` **coordination?**: [`CoordinationTransportOptions`](durable.md#coordinationtransportoptions)

Where the coordination MCP binds when the supervisor is harness-driven. Omit = an ephemeral
 port on `127.0.0.1`, which an off-host root cannot reach. A non-loopback host is refused
 unless authentication is configured; provider managers also need a reachable public URL.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`coordination`](runtime.md#coordination-1)

##### peerMail?

> `readonly` `optional` **peerMail?**: `boolean` \| \{ `limits?`: `Partial`\<[`PeerMailLimits`](runtime.md#peermaillimits)\>; \}

OPT-IN peer mail for the run's workers: sibling-to-sibling `send_mail` / `read_mail`, bounded
 and audited (`CoordinationToolsOptions.peerMail`). The runtime mints one capability URL per
 spawn, serves the mail listener beside the coordination MCP, and hands each worker its
 endpoint on [runtime.WorkerSpawnContext.peerMailUrl](runtime.md#peermailurl).

 On the backend-derived worker path the runtime also MOUNTS that endpoint, the way a driver
 receives its coordination MCP: out of band on the bridge's `runtime_attachments`, so the
 authored profile digest never moves, and inside the leaf factory, so `authorizeSpawn` has
 already decided the profile. A `bridge` worker therefore calls `send_mail` / `read_mail` as
 native tools. `provider` workers mount it through their runtime MCP attachment capability. `router` and `router-tools` workers run no MCP client, so the URL
 stays the caller's to use; every other backend refuses the spawn rather than mint a
 capability it can never reach. A caller-owned `makeWorkerAgent` owns its own mount.

 Requires a harness-brained supervisor; a router-brained supervisor is refused rather than
 silently unmailed.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerMail`](runtime.md#peermail-2)

##### peerAudit?

> `readonly` `optional` **peerAudit?**: `boolean`

Let sibling root managers read each other's recorded evidence. No mutation or steering. Default false.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerAudit`](runtime.md#peeraudit-1)

##### traceTools?

> `readonly` `optional` **traceTools?**: `boolean`

False removes observe_agent/read_journal from the root and every authored descendant. Default true.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`traceTools`](runtime.md#tracetools-1)

##### recoverExecutor?

> `readonly` `optional` **recoverExecutor?**: [`ExecutorFactory`](runtime.md#executorfactory-1)\<`unknown`\>

Reconstruct executors for interrupted children on resume, for a run that owns its worker
 factory (`makeWorkerAgent`/`makeLeafAgent`). Backend-derived recursive managers register one
 automatically; a caller-owned factory cannot be, so a leaf whose execution can RE-ATTACH
 across a process boundary (a sandbox session, a CLI bridge session — an executor that
 journals its admission through the retained seam) needs this for a resume to recover the
 in-flight child instead of refusing its key `in-doubt`. The factory receives the
 reconstructed spec and the child's journaled context, including its prior admissions.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`recoverExecutor`](runtime.md#recoverexecutor-2)

##### profileSecurity?

> `readonly` `optional` **profileSecurity?**: `AgentProfileSecurityPolicy`

Security policy applied to every manager-authored child profile before budget reservation.
 The default blocks local and remote MCP, hooks, and connection grants. Pass an explicit
 allowlist to grant remote MCP hosts or other author-controlled capabilities.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileSecurity`](runtime.md#profilesecurity-1)

##### authorizeSpawn?

> `readonly` `optional` **authorizeSpawn?**: (`input`) => [`AuthorizedSpawn`](durable.md#authorizedspawn)

Product authority over one complete manager-authored spawn. The callback sees the detached,
 immutable profile, task, budget, label, and key together, so approving a profile cannot
 authorize a different task. Return the exact allowed profile (which may be narrowed) plus
 trusted candidate/pursuit attribution, or throw to refuse the whole spawn before reservation.

###### Parameters

###### input

###### profile

`AgentProfile`

###### parent

`AgentProfile`

###### parentIdentity

[`NodeExecutionIdentity`](runtime.md#nodeexecutionidentity)

Trusted identity of the manager authorizing this exact child.

###### parentNodeId

`string`

Concrete manager node; never accepted from model-authored tool arguments.

###### assignmentId

`string`

Stable manager-scoped assignment, including deterministic unkeyed siblings.

###### task

`unknown`

###### budget

[`Budget`](runtime.md#budget-11)

###### label

`string`

###### key?

`string`

###### depth

`number`

###### analyst?

`string`

Present (as the analyst id) only when the runtime's analyst-on-settle hook initiated this
 spawn — authored by the runtime, never accepted from a driver's tool arguments. A node-pinning
 authority reads it to admit the analyst node it would refuse as a driver-authored spawn.

###### map?

[`MapSpawnMarker`](runtime.md#mapspawnmarker)

Present only when a map route started this spawn — authored by the runtime, never accepted
 from tool arguments. A node-pinning authority reads it to admit the map's item or join.

###### route?

[`RouteSpawnMarker`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Present only when a flow's entry or routes edge started this spawn — authored by the
 runtime, never accepted from tool arguments. A node-pinning authority reads it to admit the
 node the edge names.

###### continuity?

[`ContinuityMode`](durable.md#continuitymode)

The EFFECTIVE continuity of this spawn, resolved by the coordination layer.

###### Returns

[`AuthorizedSpawn`](durable.md#authorizedspawn)

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`authorizeSpawn`](runtime.md#authorizespawn-1)

##### router?

> `readonly` `optional` **router?**: [`RouterTransportConfig`](runtime.md#routertransportconfig)

The supervisor's router substrate (`profile.harness` omitted or `cli-base`). The profile's
 model wins.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`router`](runtime.md#router-4)

##### profileGuidance?

> `readonly` `optional` **profileGuidance?**: `"profile-kb"`

OPT-IN standing guidance from the profile knowledge base
 (`@tangle-network/agent-interface/profile-kb`). `'profile-kb'` composes harness guidance,
 then model guidance, then the profile's own text into the root profile and into every
 profile a manager spawns, before identity is fixed, so receipts bind the prompt that ran.
 Omit to run profiles exactly as authored: Runtime selects no standing guidance by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileGuidance`](runtime.md#profileguidance-1)

##### graphRegistry?

> `readonly` `optional` **graphRegistry?**: `string`

The graph registry directory (`graph-registry`) whose stored graphs a manager's `run_graph`
 may start by `graphDigest`. Omit and `run_graph` takes graphs as data only.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`graphRegistry`](runtime.md#graphregistry-4)

##### driveHarness?

> `readonly` `optional` **driveHarness?**: [`DriveHarness`](runtime.md#driveharness-2)

Run an external-harness supervisor explicitly. Required for a remote sandbox; optional as a
 caller-owned override for a local bridge.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarness`](runtime.md#driveharness-1)

##### driverRetry?

> `readonly` `optional` **driverRetry?**: [`DriverRetryPolicy`](runtime.md#driverretrypolicy)

How hard a transiently-failed EXTERNAL driver is re-entered before the run ends
`driver-failed`. A harness process SIGKILLed at a bridge timeout, a stream cut mid-turn, or an
upstream 5xx used to end a run of arbitrary length while its budget and deadline sat almost
untouched (#741). A retry re-enters the driver over the SAME scope, coordination server, and
live children; the bridge backend reattaches the harness session by its durable execution id.

Runtime's own refusals (a validation guard, an exhausted budget, an abort, a client-side
transport status) are never retried — they were decisions. Retries stop at the budget, the
deadline, an abort, or a run of attempts that changed nothing at all.

Omit = retry under the defaults. `{ enabled: false }` = the historical behavior where the first
driver failure ends the run. Applies to the root manager and every recursive manager under it.

`driverRetry.pauseRootStops: true` pauses recoverable ROOT stops: no progress, attempt ceilings,
repeated failure, unresolved pending work and spent budget. Each journals one `paused` row
(`replacesStop`, `streak`, `resumeAt`) and waits 5 minutes, doubling to 60. Terminal refusals,
completion, cancellation and declared deadlines still end the run. A root steer ends any pause;
a pool awaiting a refund can pause again. A token or resource deficit that even a full refund
cannot clear ends the drive. Nested managers keep their stops and settle `down` for their
parent. Refused with `driverRetry.enabled: false`. Default off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driverRetry`](runtime.md#driverretry-1)

##### onDriverAttempt?

> `readonly` `optional` **onDriverAttempt?**: (`record`) => `void` \| `Promise`\<`void`\>

Per-attempt record for every external driver in the tree — what makes "failed after N
 attempts, last cause X" visible instead of one backend's last words.

###### Parameters

###### record

[`DriverAttemptRecord`](runtime.md#driverattemptrecord)

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onDriverAttempt`](runtime.md#ondriverattempt-1)

##### continuation?

> `readonly` `optional` **continuation?**: [`ContinuationPolicy`](runtime.md#continuationpolicy)

How an EXTERNAL-harness manager with a completion check is sent back when its turn ends with
the check unmet: `maxBarren`, an optional deadline, and the continuation note's profile and
switches.

A harness owns its own turn loop, so it decides when it is finished — and it can decide that
while the run has produced nothing. Measured on discovery-lab (n = 1,422 settled
runs): 376 of 376 winning runs ended on the driver's own completion, and the completion gate
could only LABEL an undelivered result `valid:false`, never send the driver back for it. By
2026-09-24, 650 recorded inputs had chosen seven different re-prompt counts, and the note the
director heard held no line of the check's verdict.

A continuation is the retry path, not a second loop: same scope, same coordination server,
same live children, and the same budget, deadline, and abort bounds. There is no count: the
loop ends when the check passes, on cancellation, on the budget, or at this deadline when one
is set; with none, no clock ends the run. After
`maxBarren` turns in a row without progress, each further continuation waits a barren pause
first, journaled `barren-pause`. A turn that ends, a blocked tool, and a lost
stream are segment boundaries, never the end of the run. Runtime writes the note from the check's verdict (`src/runtime/supervise/continuation.ts`); the
profile owns its words, and `append` may add a section but never replace one.

Required with `deliverable` (or `resolveDeliverable`) for an external manager, and applied to
every external manager with a completion check in the tree. Refused for a router-brained
manager, which runs its turn loop in process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`continuation`](runtime.md#continuation-5)

##### childSettleGraceMs?

> `readonly` `optional` **childSettleGraceMs?**: `number` \| `null`

How long live children may keep running after the root driver returns or fails, before the join
barrier cascades the abort into them. `null` waits until children settle or the caller cancels.
An explicit run deadline always wins. Omit/`0` = immediate teardown.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`childSettleGraceMs`](runtime.md#childsettlegracems-2)

##### teardownConfirmMs?

> `readonly` `optional` **teardownConfirmMs?**: `number`

How long settlement keeps retrying a child teardown the executor has not confirmed, with
exponential backoff, before naming the child in `teardownUnconfirmed` with the provider
environment ids a sweeper deletes. The window opens with the first release, which counts
against it, and no destroy wait outlasts the later of the window and one release wait
(90 s). `0` makes one attempt only. Default: 90000 (90 seconds).
See `SupervisorOpts.teardownConfirmMs`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`teardownConfirmMs`](runtime.md#teardownconfirmms-4)

##### retainedResume?

> `readonly` `optional` **retainedResume?**: [`RetainedResumeSettings`](runtime.md#retainedresumesettings)

How a released box's confirmation waits on a host that answers 503 with Retry-After. See
 `SupervisorOpts.retainedResume`. Default: honour every Retry-After (at least 1 s apart) until
 the run's deadline.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedResume`](runtime.md#retainedresume-3)

##### retainedAtSettlement?

> `readonly` `optional` **retainedAtSettlement?**: `"release"` \| `"keep"`

What root settlement does with provider environments that settled children still hold for a
retained execution: `'release'` them with one `environment-teardown` receipt each and close
each released child's cursor slot with a terminal record marked `retainedExecution:
'released'`, or `'keep'` them for a later call that resumes this run. Default: `'keep'` with
`runDir` (re-running the same `runDir` and `runId` resumes), `'release'` without it (nothing
can resume an in-memory run). See `SupervisorOpts.retainedAtSettlement`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedAtSettlement`](runtime.md#retainedatsettlement-2)

##### retainRestorePoint?

> `readonly` `optional` **retainRestorePoint?**: `boolean`

With a releasing settlement, keep the root owner's restore point for a later reopen: its newest
workspace checkpoint whose delete was never sent, the environment it was taken from and the
owner's latest environment, each journaled `kept for reopen: restore point <id>`. A reopen
continues in the kept environment while the provider reports it running, else in a new one
created from the checkpoint. The caller owns their end. Default `false`.
See `SupervisorOpts.retainRestorePoint`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainRestorePoint`](runtime.md#retainrestorepoint-2)

##### resolveDriveHarness?

> `readonly` `optional` **resolveDriveHarness?**: [`ResolveDriveHarness`](durable.md#resolvedriveharness-2)

Resolve one custom external-harness session per trusted manager identity. Use this instead of
`driveHarness` when recursive managers must be independently steerable.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDriveHarness`](runtime.md#resolvedriveharness-1)

##### driveHarnessMaterialization?

> `readonly` `optional` **driveHarnessMaterialization?**: [`ProfileMaterializationContract`](agent.md#profilematerializationcontract)

Required with a custom `driveHarness` or `resolveDriveHarness`: declares which complete
AgentProfile axes that path really applies. Built-in bridge driving supplies its own
full-profile contract.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarnessMaterialization`](runtime.md#driveharnessmaterialization-1)

##### resolveSupervisorTools?

> `readonly` `optional` **resolveSupervisorTools?**: [`ResolveSupervisorTools`](runtime.md#resolvesupervisortools-2)

Resolve product-owned tools from the exact trusted manager context. The same descriptors and
handlers are bound to router and external-harness managers; resolution happens once per node.
Each handler receives that manager scope's live cancellation signal in its trusted invocation
context, including recursive parent and root cascades, plus `context.verbs` — that manager's
own coordination verbs, callable in code so a product tool can COMPOSE its children (fan out,
chain, join, retry) in one tool call instead of one model turn per verb. Every verb crosses
the same authorizeSpawn / security / allowedModels gate, pool reservation, worker-slot
queue, journal, and bus the MCP verb crosses, at every depth and on both arms.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveSupervisorTools`](runtime.md#resolvesupervisortools-1)

##### servesToolNames?

> `readonly` `optional` **servesToolNames?**: readonly `string`[]

Product tool vocabulary across nodes for spawn preflight; actual grants remain per node.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`servesToolNames`](runtime.md#servestoolnames-1)

##### escalateQuestion?

> `readonly` `optional` **escalateQuestion?**: [`EscalateQuestion`](durable.md#escalatequestion-2)

Where an `ask_parent` question goes when it leaves a manager (see [EscalateQuestion](durable.md#escalatequestion-2)).

Installed on EVERY manager of the run, at every depth, so a driver's escalation reaches the
product's own inbox — a UI, an operator queue, a human. Omit and every manager reports
`outcome: 'no-parent'` on `ask_parent`, which is the honest reading when nothing above it is
listening: the runtime routes no question to a parent by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`escalateQuestion`](runtime.md#escalatequestion-1)

##### extraTools?

> `readonly` `optional` **extraTools?**: readonly `object`[]

WORK tools the supervisor may call DIRECTLY — so a recursive atom can ACT (do simple work
 itself) OR SPAWN (delegate when it needs parallelism), not be a pure manager. Pair with
 `executeExtraTool`. Router arm only (`profile.harness` omitted or `cli-base`).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`extraTools`](runtime.md#extratools-2)

##### executeExtraTool?

> `readonly` `optional` **executeExtraTool?**: (`name`, `args`) => `Promise`\<`string` \| `null` \| `undefined`\>

Runs an `extraTools` call; null/undefined falls through to the coordination dispatch.

###### Parameters

###### name

`string`

###### args

`Record`\<`string`, `unknown`\>

###### Returns

`Promise`\<`string` \| `null` \| `undefined`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`executeExtraTool`](runtime.md#executeextratool-2)

##### perWorker?

> `readonly` `optional` **perWorker?**: [`Budget`](runtime.md#budget-11)

The root's default slice for a child whose manager names no `budget`. Defaults to a quarter
 of the part of the pool children may reserve (the pool less any owner share). A nested
 manager always divides its own slice that way; `spawn_worker`'s `budget` overrides per spawn.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`perWorker`](runtime.md#perworker-3)

##### reservationPolicy?

> `readonly` `optional` **reservationPolicy?**: [`RecursiveReservationPolicy`](runtime.md#recursivereservationpolicy)

Opt-in owner share: every manager, the root included, keeps this fraction of its own slice
 free of its children's reservations, so its own turns keep budget. Default slices shrink to fit
 beside it. Default: off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`reservationPolicy`](runtime.md#reservationpolicy-3)

##### deadlineCheckIn?

> `readonly` `optional` **deadlineCheckIn?**: [`DeadlineCheckIn`](durable.md#deadlinecheckin-2)

What a child's own time box (a `spawn_worker` `budget.deadlineMs`) does. Default: a check-in;
 the child is told to save its state and submit what it has, and is stopped only once it then
 makes no progress for 30 min. `false` stops it at the time box. The run's own deadline always
 stops every node. See `deadline.ts` `DeadlineCheckIn`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deadlineCheckIn`](runtime.md#deadlinecheckin-3)

##### budgetStopHoldMs?

> `readonly` `optional` **budgetStopHoldMs?**: `number`

How long a keyed worker whose turn ended over its budget keeps its environment for a
 `spawn_worker` of the same key with a larger budget to continue the same session (ms).
 Default 600,000; `0` keeps none. Released earlier by `cancel_worker` or the run's end.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`budgetStopHoldMs`](runtime.md#budgetstopholdms-3)

##### judgeWorker?

> `readonly` `optional` **judgeWorker?**: [`JudgeWorker`](runtime.md#judgeworker-2)

Judge a finished worker whose manager named `goodWhen` on `spawn_worker`, at every depth and
 before the worker's environment is released. The answer is journaled on the worker's `settled`
 record and shown to its manager. It never changes `valid`, `score`, selection, retries or what
 runs next, and a judge that throws or takes over two minutes leaves the output `not-judged`. A
 worker without `goodWhen` is recorded `not-judged` and waits for nothing.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`judgeWorker`](runtime.md#judgeworker-4)

##### runtimeLimits?

> `readonly` `optional` **runtimeLimits?**: [`RuntimeLimits`](runtime.md#runtimelimits)

Named per-call bounds for this run, by name (`RUNTIME_LIMITS` lists them with their
 defaults): a number in the name's unit, `'unlimited'`, or `null` for the default. Every call
 the run makes reads them; an invalid value is refused before any compute. See
 `runtime-limits.ts`; `withRuntimeLimits` sets the same limits around any other entry.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runtimeLimits`](runtime.md#runtimelimits-2)

##### workerSlots?

> `readonly` `optional` **workerSlots?**: `number` \| [`WorkerSlots`](durable.md#workerslots-2)

Bound on concurrently WORKING agents across the whole recursive tree: a number, or one
 `createWorkerSlots` allocator that several runs in this process share. A spawn past it keeps
 its budget slice and waits in a queue (deepest first) instead of being refused, and a manager
 lends its slot to its first running child, so nested waits cannot deadlock. The root holds no
 slot. Omit/`<= 0` = no bound (the conserved pool stays the only bound).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`workerSlots`](runtime.md#workerslots-5)

##### watchWorkers?

> `readonly` `optional` **watchWorkers?**: [`WorkerWatchOptions`](durable.md#workerwatchoptions)

Watch every worker's LIVE tool trace with the online detector panel and raise a `finding` the
moment one loops or error-storms — so the supervisor learns it mid-run (in its next wake)
instead of at settle. Pairs with a steerable worker: the finding is the evidence, `steer_agent`
is the correction. Requires a backend whose executor exposes a trace source (the steerable
sandbox worker and the pi wrapper do); other runtimes are simply not watched.

Omit = off (status quo — no online watching, no extra events).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`watchWorkers`](runtime.md#watchworkers-1)

##### stallAfterMs?

> `readonly` `optional` **stallAfterMs?**: `number`

Idle time after which `observe_agent` reports a running worker as `stalled`. A derived read
 at observation time — nothing is killed or retried. Omit = the runtime default.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stallAfterMs`](runtime.md#stallafterms-3)

##### wake?

> `readonly` `optional` **wake?**: [`ManagerWakePolicy`](durable.md#managerwakepolicy)

How Runtime wakes a manager that ended its turn with work open: the heartbeat, the debounce
 that coalesces events into one wake, and the deadline warning. Omit = the defaults in
 `./wake` (15 min, 2 s, 15 min).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`wake`](runtime.md#wake-1)

##### runDir?

> `readonly` `optional` **runDir?**: `string`

Make the run DURABLE: journal + result blobs + the coordination side-log are file-backed under
this directory (`createFileRunContext`), fsynced per write, and the supervisor reads the prior
tree first. Re-running with the same `runDir` AND the same `runId` resumes only when the exact
root profile/task identity and declared budget match. The original absolute deadline and prior
measured spend are restored before new admission. The built-in driver is resume-aware: children
that already settled, including their exact execution identities, are replayed onto
`Scope.resume` (and into the driver's settled ledger + its first context), keyed assignments
(`spawn_worker`'s `key`) resolve to their committed results instead of re-running, pending
waits re-arm on their original deadlines, and the coordination log loads prior questions,
findings, and instruction receipts. The router arm receives all three in its resume brief; the
external arm seeds prior questions while findings and receipts remain in the durable log.
Instruction receipts are evidence and are never delivered automatically to a replacement
worker. The final result spans both processes' work. Unset = in-memory, fresh every call.

The boundary that remains: work that was IN FLIGHT when the process died is not recovered —
the built-in executors cannot re-attach to a dead process's executions. Each such keyed
assignment resumes as `in-doubt`, its full declared reservation stays charged, and its
token/dollar telemetry remains unknown. Runtime refuses a replacement under that key until the
exact prior execution is recovered, so restart cannot duplicate work or slide the deadline.

`runId` matters here: it defaults to the constant `'supervise'`, which is fine for a single
resumable run per directory but collides across concurrent runs sharing one `runDir`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runDir`](runtime.md#rundir-2)

##### parking?

> `readonly` `optional` **parking?**: [`RunParkingPolicy`](durable.md#runparkingpolicy)

Hand a run whose every live node only waits to the caller's existing keeper: the root on a
long wait, any node on a seat reset at least SEAT_PARK_MIN_MS (5 min) away. Requires runDir
or a SQL runContext. Rejects with RunParkedError after the idle threshold, retaining wakeAt in
the spawn journal without writing a terminal result. The caller must handle parking and
resume the same run (runDir or runContext, and runId) at wakeAt; an earlier resume rejects
again at once. Omit to keep waits in this process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`parking`](runtime.md#parking-1)

##### resume?

> `readonly` `optional` **resume?**: `boolean`

Advanced test seam: opt into resume-first when the durable stores are caller-supplied
(`journal` + `blobs` / `runContext`) instead of derived from `runDir`. The normal durable path
is `runDir` or a `runContext` (see `docs/durability.md`). Exactly what the file
context sets automatically: load the prior tree for `runId` before starting fresh, refuse a
reused id without it. Ignored when `runDir` is also set — the file context owns the flag.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resume`](runtime.md#resume-9)

##### segment?

> `readonly` `optional` **segment?**: `object`

The segment this entry runs the root in. A run keeps one id for its whole life: a turn that
ends, a lost stream and a dead supervisor are boundaries between entries, and a resume may move
the root to another model, provider, reasoning effort or harness, or onto another stack, as a
new segment of the same run. `profile` stays the root profile the run recorded, so its identity,
coordination owner and settled children resume unchanged; the root executes that profile with
`model.provider`, `model.default`, `model.reasoningEffort` and `harness` replaced where given. `stack` names the
package versions the caller runs this entry under, its Runtime among them; Runtime records it
and never reads it. When the segment differs from the one the run last ran, the journal gains
one `root-segment` record with the time and `reason`. A different task, or any other profile
change, is still a resume identity mismatch: that is a new run. A fresh run records its first
segment and refuses a model or harness change: a new run takes them from its profile.

A harness change starts a new native session: a session of one harness cannot continue in
another. The root re-enters with its objective and the run's state, in a workspace restored
from its latest checkpoint when the provider holds one.

###### provider?

> `readonly` `optional` **provider?**: `string`

###### model?

> `readonly` `optional` **model?**: `string`

###### reasoningEffort?

> `readonly` `optional` **reasoningEffort?**: `"medium"` \| `"none"` \| `"minimal"` \| `"low"` \| `"high"` \| `"xhigh"` \| `"ultracode"`

###### harness?

> `readonly` `optional` **harness?**: `"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"`

###### stack?

> `readonly` `optional` **stack?**: `Readonly`\<`Record`\<`string`, `string`\>\>

###### reason

> `readonly` **reason**: `string`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`segment`](runtime.md#segment-1)

##### steerDir?

> `readonly` `optional` **steerDir?**: `string`

Durable steer directory when it differs from the run-control directory.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`steerDir`](runtime.md#steerdir-1)

##### stopRule?

> `readonly` `optional` **stopRule?**: [`StopRule`](runtime.md#stoprule-1) \| \{ `plateau`: [`PlateauOptions`](runtime.md#plateauoptions); \}

PROGRESS-derived stop rule (BOTH arms). Ends a run that has stopped LEARNING before it
exhausts a ceiling — the answer to "a run should end because it is done or stuck, not because
it ran out". It composes with the budget guards and can never override one.

The evaluation boundary differs by arm because the loop does: a router-brained supervisor is
evaluated before each of its own inference turns; a harness-brained supervisor is evaluated on
each worker settle, and a stop aborts its stop signal so the harness ends at its next turn
boundary. Both arms fold the same settled ledger through the same evaluator.

Build it from `supervise/stop-rules`: `plateau({window, minDelta})`,
`noProgressFor({ms, settles})`, `allWorkersStalled({...})`, combined with `anyOf`/`allOf`. The
thresholds are policy and stay with you; the enforcement lives in the runtime. Omit = ceilings
only (unchanged behavior).

A record may declare the plateau rule as data, `{ plateau: { window, minDelta } }`, so no
product module builds it.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stopRule`](runtime.md#stoprule-2)

##### onProgressStop?

> `readonly` `optional` **onProgressStop?**: (`reason`) => `void`

One-shot notification of WHY a `stopRule` ended the run (BOTH arms) — so a caller records the
 reason instead of inferring an early stop from an unexhausted budget.

###### Parameters

###### reason

`string`

###### Returns

`void`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onProgressStop`](runtime.md#onprogressstop-1)

##### maxDepth?

> `readonly` `optional` **maxDepth?**: `number`

Recursion ceiling for the tree (root = 0). The conserved pool is what bounds depth, since each
 level's slice comes out of the level above; this only stops a runaway recursion. Omit =
 `DEFAULT_MAX_DEPTH` (16).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxDepth`](runtime.md#maxdepth-4)

##### maxTurns?

> `readonly` `optional` **maxTurns?**: `number`

Turn cap for the supervisor's OWN loop (BOTH arms). Router arm: inference turns of the
 driver's tool loop. Harness arm: turns the harness reports, counted off its `iteration`
 stream — reaching the cap aborts the stop signal, so the harness ends at its next turn
 boundary rather than mid-request. `0` lifts the cap on both arms and leaves the conserved
 pool, the deadline, and abort as the bounds; a negative value is refused. Omit = the router
 arm's default cap, and no turn cap on the harness arm.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxTurns`](runtime.md#maxturns-2)

##### compaction?

> `readonly` `optional` **compaction?**: [`ToolLoopCompactionOptions`](durable.md#toolloopcompactionoptions)

Give the supervisor brain a chapter-lifecycle on its OWN context window (ROUTER ARM ONLY —
 a harness owns its own context window and its own compaction, so this is refused for a
 harness-brained supervisor rather than silently ignored): once its coordination transcript
 exceeds `thresholdTokens` it distills to a compact progress note and continues, instead of
 re-billing the whole transcript every turn (the cost that makes the LLM-brain front door lose
 to a dumb-Ralph respawn). The live `Scope` roster is the durable state across chapters.
 Default off. `distill` defaults to a brain self-summary + the settled-worker roster.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`compaction`](runtime.md#compaction-1)

##### now?

> `readonly` `optional` **now?**: () => `number`

###### Returns

`number`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`now`](runtime.md#now-16)

##### allowedModels?

> `readonly` `optional` **allowedModels?**: readonly `string`[]

Restrict the run to this subset of models. When set, every configured model — the
 supervisor router model, the profile's model, and the backend's model — must be a member,
 or `supervise()` throws a `ConfigError` before any compute is spent. Unset = unrestricted.

 This is a MODEL-ID filter, not a route filter. The compared values are the bare ids a profile
 declares — `model.default`, `model.small`, `subagents[].model`, `modes[].model`. The composed
 wire id (`harness/provider/model`) is never built here and never compared, so an entry written
 in qualified form matches nothing, and a child that names an allowed id is admitted whatever
 harness and provider its own profile declares. Pin the route with `authorizeSpawn`: it reads
 the authored child profile and may refuse the spawn before any reservation.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`allowedModels`](runtime.md#allowedmodels-2)

##### finalizer?

> `readonly` `optional` **finalizer?**: `string` \| [`SupervisorFinalizer`](runtime.md#supervisorfinalizer)

How the settled-worker ledger becomes the run's output. Default `bestDelivered` — the single
 highest-scoring DELIVERED child (the exact behavior every existing caller had). Alternatives:
 `collectDelivered` (every verified distinct output with provenance — a Pareto set / recorded
 disagreement) or a custom `SupervisorFinalizer`. Whatever the finalizer, it operates on
 structurally DELIVERED outputs only — an undelivered or invalid child stays ineligible. A
 `string` names an entry in `registry.finalizers`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`finalizer`](runtime.md#finalizer-1)

##### otel?

> `readonly` `optional` **otel?**: `Omit`\<[`SupervisorSpanOptions`](runtime.md#supervisorspanoptions), `"runId"` \| `"now"` \| `"namespace"`\>

OPT-IN OTLP tracing: emit one span per supervised node (opened at spawn, closed at settle,
parented to its parent node's span) plus an `LLM` child span per metered driver turn, so the
tree is readable by any trace viewer instead of only by a journal parser. See `otel-spans.ts`.

Omit and the run emits nothing, allocates no recorder, and installs no hook — telemetry is
never a default. Present with no reachable endpoint (no `exportConfig.endpoint` and no
`OTEL_EXPORTER_OTLP_ENDPOINT`) is also a no-op. The spawn journal is untouched either way:
spans are telemetry, never the replay/resume record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`otel`](runtime.md#otel-1)

***

### SuperviseTestOptions

Test-only one-call shape, exported only through the package's explicit `/testing` entry.

#### Extends

- [`SuperviseOptions`](runtime.md#superviseoptions)

#### Properties

##### runContext?

> `readonly` `optional` **runContext?**: [`InMemoryRunContext`](runtime.md#inmemoryruncontext)

Whole-run persistence and ownership. SQL contexts are acquired before replay and compute.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runContext`](runtime.md#runcontext-2)

##### budget

> `readonly` **budget**: [`Budget`](runtime.md#budget-11)

The conserved compute pool for the whole run.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`budget`](runtime.md#budget-21)

##### rootHandle?

> `readonly` `optional` **rootHandle?**: [`RootHandle`](runtime.md#roothandle)\<`unknown`\>

Caller-created live handle for observing, steering, or cancelling this root manager. Runtime
attaches it before execution and detaches it after the join barrier.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`rootHandle`](runtime.md#roothandle-2)

##### signal?

> `readonly` `optional` **signal?**: `AbortSignal`

Caller-owned cancellation for the complete recursive run. Aborting it cascades through the
root scope and every live child, including acquisition and backend execution.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`signal`](runtime.md#signal-38)

##### execution?

> `readonly` `optional` **execution?**: [`AgentExecutionRef`](runtime.md#agentexecutionref)

Trusted candidate and pursuit attribution for the root. The runtime derives profile/task
digests itself from the exact detached values it executes.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`execution`](runtime.md#execution-5)

##### backend?

> `readonly` `optional` **backend?**: [`ExecutorConfig`](runtime.md#executorconfig)

WHERE workers run — derives the worker seam. Provide this OR an explicit `makeWorkerAgent`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`backend`](runtime.md#backend-5)

##### selectSeat?

> `readonly` `optional` **selectSeat?**: [`SelectSeat`](durable.md#selectseat-2)

Resolve an authored subscription stage to one eligible seat and a backend pinned to its
credential reference. The callback may report stage exhaustion with `resumeAt`; Runtime
advances the authored chain and never writes credentials into its record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`selectSeat`](runtime.md#selectseat-1)

##### useProfilePrimarySeat?

> `readonly` `optional` **useProfilePrimarySeat?**: [`UseProfilePrimarySeat`](durable.md#useprofileprimaryseat-2)

Use the profile's exact harness and model as a single stage of `selectSeat` when the
profile has no authored seat chain. The host supplies the same policy on resume.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`useProfilePrimarySeat`](runtime.md#useprofileprimaryseat-1)

##### deliverable?

> `readonly` `optional` **deliverable?**: `string` \| [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\>

The independent completion check for backend-derived workers and direct supervisor
 submissions. Strongly recommended: without it the supervisor cannot submit its own work and
 backend-derived workers fall back to their own validity signal. A `string` names an entry in
 `registry.deliverables`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deliverable`](runtime.md#deliverable-5)

##### resolveDeliverable?

> `readonly` `optional` **resolveDeliverable?**: (`input`) => [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

Resolve the completion check for one exact authorized backend-derived child. The callback runs
after spawn authorization and receives a detached immutable context. It may return `undefined`
to use the run-wide `deliverable`, or `null` to omit this child's assignment check and continuation.
Null does not turn completion into acceptance or erase existing backend/descendant verdicts.
An unchecked child must declare compatible tools: leave `inheritSpawnRights` off and author its
coordination grants without `submit_result` or `read_continuation`. Explicit incompatible
grants remain refused; the authorized profile is never rewritten after this callback.

###### Parameters

###### input

[`AuthorizedSpawnContext`](durable.md#authorizedspawncontext)

###### Returns

[`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\> \| `null` \| `undefined`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDeliverable`](runtime.md#resolvedeliverable-1)

##### registry?

> `readonly` `optional` **registry?**: [`SuperviseRegistry`](runtime.md#superviseregistry)

Name→value tables for the four code-valued options, so a recorded run configuration can name
 them instead of carrying closures. See [SuperviseRegistry](runtime.md#superviseregistry).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`registry`](runtime.md#registry-5)

##### coordination?

> `readonly` `optional` **coordination?**: [`CoordinationTransportOptions`](durable.md#coordinationtransportoptions)

Where the coordination MCP binds when the supervisor is harness-driven. Omit = an ephemeral
 port on `127.0.0.1`, which an off-host root cannot reach. A non-loopback host is refused
 unless authentication is configured; provider managers also need a reachable public URL.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`coordination`](runtime.md#coordination-1)

##### peerMail?

> `readonly` `optional` **peerMail?**: `boolean` \| \{ `limits?`: `Partial`\<[`PeerMailLimits`](runtime.md#peermaillimits)\>; \}

OPT-IN peer mail for the run's workers: sibling-to-sibling `send_mail` / `read_mail`, bounded
 and audited (`CoordinationToolsOptions.peerMail`). The runtime mints one capability URL per
 spawn, serves the mail listener beside the coordination MCP, and hands each worker its
 endpoint on [runtime.WorkerSpawnContext.peerMailUrl](runtime.md#peermailurl).

 On the backend-derived worker path the runtime also MOUNTS that endpoint, the way a driver
 receives its coordination MCP: out of band on the bridge's `runtime_attachments`, so the
 authored profile digest never moves, and inside the leaf factory, so `authorizeSpawn` has
 already decided the profile. A `bridge` worker therefore calls `send_mail` / `read_mail` as
 native tools. `provider` workers mount it through their runtime MCP attachment capability. `router` and `router-tools` workers run no MCP client, so the URL
 stays the caller's to use; every other backend refuses the spawn rather than mint a
 capability it can never reach. A caller-owned `makeWorkerAgent` owns its own mount.

 Requires a harness-brained supervisor; a router-brained supervisor is refused rather than
 silently unmailed.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerMail`](runtime.md#peermail-2)

##### peerAudit?

> `readonly` `optional` **peerAudit?**: `boolean`

Let sibling root managers read each other's recorded evidence. No mutation or steering. Default false.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`peerAudit`](runtime.md#peeraudit-1)

##### traceTools?

> `readonly` `optional` **traceTools?**: `boolean`

False removes observe_agent/read_journal from the root and every authored descendant. Default true.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`traceTools`](runtime.md#tracetools-1)

##### makeWorkerAgent?

> `readonly` `optional` **makeWorkerAgent?**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Override the worker seam directly (tests / advanced) instead of deriving it from `backend`.
 This is caller-owned execution: profile security, spawn authorization, and recursive-driver
 selection below apply only to the backend-derived worker path. `authorizeMessage` still
 governs continuations sent through Runtime's coordination tools.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`makeWorkerAgent`](runtime.md#makeworkeragent-1)

##### makeLeafAgent?

> `readonly` `optional` **makeLeafAgent?**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Override ONLY how an authorized LEAF executes, keeping the whole backend-derived path —
 profile security, spawn authorization, recursive-driver selection, nested supervisors — in
 force. Unlike `makeWorkerAgent`, which replaces that path, this slots inside it: the kernel
 authorizes and classifies every spawn, and a child that is NOT a driver runs through this
 factory instead of `backend`. A child that IS a driver still becomes a nested supervisor, whose
 own leaves use this same factory. Composes with `authorizeSpawn`; `backend` is then optional.
 This is the seam an offline test or a pinning layer (an agent graph) should use.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`makeLeafAgent`](runtime.md#makeleafagent-1)

##### recoverExecutor?

> `readonly` `optional` **recoverExecutor?**: [`ExecutorFactory`](runtime.md#executorfactory-1)\<`unknown`\>

Reconstruct executors for interrupted children on resume, for a run that owns its worker
 factory (`makeWorkerAgent`/`makeLeafAgent`). Backend-derived recursive managers register one
 automatically; a caller-owned factory cannot be, so a leaf whose execution can RE-ATTACH
 across a process boundary (a sandbox session, a CLI bridge session — an executor that
 journals its admission through the retained seam) needs this for a resume to recover the
 in-flight child instead of refusing its key `in-doubt`. The factory receives the
 reconstructed spec and the child's journaled context, including its prior admissions.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`recoverExecutor`](runtime.md#recoverexecutor-2)

##### driverBackend?

> `readonly` `optional` **driverBackend?**: [`ExecutorConfig`](runtime.md#executorconfig)

Run harness-brained supervisors here. Automatic execution supports a local `bridge`, or a
provider advertising runtime MCP attachments with authenticated `coordination.publicUrl`.
 Defaults to `backend`; separate it when managers and workers use different services.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driverBackend`](runtime.md#driverbackend-1)

##### profileSecurity?

> `readonly` `optional` **profileSecurity?**: `AgentProfileSecurityPolicy`

Security policy applied to every manager-authored child profile before budget reservation.
 The default blocks local and remote MCP, hooks, and connection grants. Pass an explicit
 allowlist to grant remote MCP hosts or other author-controlled capabilities.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileSecurity`](runtime.md#profilesecurity-1)

##### authorizeSpawn?

> `readonly` `optional` **authorizeSpawn?**: (`input`) => [`AuthorizedSpawn`](durable.md#authorizedspawn)

Product authority over one complete manager-authored spawn. The callback sees the detached,
 immutable profile, task, budget, label, and key together, so approving a profile cannot
 authorize a different task. Return the exact allowed profile (which may be narrowed) plus
 trusted candidate/pursuit attribution, or throw to refuse the whole spawn before reservation.

###### Parameters

###### input

###### profile

`AgentProfile`

###### parent

`AgentProfile`

###### parentIdentity

[`NodeExecutionIdentity`](runtime.md#nodeexecutionidentity)

Trusted identity of the manager authorizing this exact child.

###### parentNodeId

`string`

Concrete manager node; never accepted from model-authored tool arguments.

###### assignmentId

`string`

Stable manager-scoped assignment, including deterministic unkeyed siblings.

###### task

`unknown`

###### budget

[`Budget`](runtime.md#budget-11)

###### label

`string`

###### key?

`string`

###### depth

`number`

###### analyst?

`string`

Present (as the analyst id) only when the runtime's analyst-on-settle hook initiated this
 spawn — authored by the runtime, never accepted from a driver's tool arguments. A node-pinning
 authority reads it to admit the analyst node it would refuse as a driver-authored spawn.

###### map?

[`MapSpawnMarker`](runtime.md#mapspawnmarker)

Present only when a map route started this spawn — authored by the runtime, never accepted
 from tool arguments. A node-pinning authority reads it to admit the map's item or join.

###### route?

[`RouteSpawnMarker`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Present only when a flow's entry or routes edge started this spawn — authored by the
 runtime, never accepted from tool arguments. A node-pinning authority reads it to admit the
 node the edge names.

###### continuity?

[`ContinuityMode`](durable.md#continuitymode)

The EFFECTIVE continuity of this spawn, resolved by the coordination layer.

###### Returns

[`AuthorizedSpawn`](durable.md#authorizedspawn)

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`authorizeSpawn`](runtime.md#authorizespawn-1)

##### authorizeMessage?

> `readonly` `optional` **authorizeMessage?**: (`input`) => [`AuthorizedDownMessage`](durable.md#authorizeddownmessage)

Product authority over every continuation sent to a live child. When spawn authorization is
enabled, omitting this refuses steer/answer instructions instead of silently extending the
authorized task. The exact worker identity and detached bytes are recorded before delivery.

###### Parameters

###### input

[`DownMessageAuthorizationInput`](durable.md#downmessageauthorizationinput) & `object`

###### Returns

[`AuthorizedDownMessage`](durable.md#authorizeddownmessage)

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`authorizeMessage`](runtime.md#authorizemessage-1)

##### router?

> `readonly` `optional` **router?**: [`RouterTransportConfig`](runtime.md#routertransportconfig)

The supervisor's router substrate (`profile.harness` omitted or `cli-base`). The profile's
 model wins.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`router`](runtime.md#router-4)

##### rootDriverFromBackend?

> `readonly` `optional` **rootDriverFromBackend?**: `boolean`

When `driverBackend` is absent, whether an external-harness ROOT may default to running on
 `backend` (where workers run). `true` (default) keeps the convenience every direct caller has.
 Rooted `runGraph` calls set `false`, so an external root needs an explicit `driverBackend`.
 Flow graphs keep derivation for native child drivers; their root uses Runtime's deterministic
 brain and makes no model call through this backend.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`rootDriverFromBackend`](runtime.md#rootdriverfrombackend)

##### resolveSpawnProfile?

> `readonly` `optional` **resolveSpawnProfile?**: (`profile`) => `AgentProfile`

Pre-journal profile resolution: the profile a driver authored → the profile that will run
 (`CoordinationToolsOptions.resolveSpawnProfile`), for the spawn itself and its pre-flight
 gate alike (#1281). A pinning layer sets this alongside `authorizeSpawn` so the backend
 gate and the authorization see the same canonical profile. Identity-free and synchronous;
 throw to refuse.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveSpawnProfile`](runtime.md#resolvespawnprofile)

##### profileGuidance?

> `readonly` `optional` **profileGuidance?**: `"profile-kb"`

OPT-IN standing guidance from the profile knowledge base
 (`@tangle-network/agent-interface/profile-kb`). `'profile-kb'` composes harness guidance,
 then model guidance, then the profile's own text into the root profile and into every
 profile a manager spawns, before identity is fixed, so receipts bind the prompt that ran.
 Omit to run profiles exactly as authored: Runtime selects no standing guidance by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`profileGuidance`](runtime.md#profileguidance-1)

##### inheritSpawnRights?

> `readonly` `optional` **inheritSpawnRights?**: `boolean`

Whether a spawned profile that declares no Runtime coordination tool receives its manager's
 coordination grants (`spawn_worker`, `observe_agent`, and the rest, plus `submit_result` so it
 can still deliver work it does itself), so every child can lead children of its own. Default
 `false`: every authored profile runs exactly as written, so a child leads only when its author
 grants it `spawn_worker`. A child without Runtime tools answers with its last message, which the
 run's completion check judges, and only such a child can get its work back in the same computer
 once it has finished (`steer_agent`). Under `true`, a child whose author wrote any coordination
 entry, true or false, keeps what was written (a `false` entry is dropped once it has kept the
 child a leaf). A child this run cannot drive as a manager (no driver for its harness, or no
 `router` for a harness-less one) stays a leaf, and so does every child of a run with no
 completion check (`deliverable` or `resolveDeliverable`), since a manager delivers its own work
 only through `submit_result`. Applies to backend-derived workers; a caller-owned
 `makeWorkerAgent` decides its own children.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`inheritSpawnRights`](runtime.md#inheritspawnrights)

##### graphRegistry?

> `readonly` `optional` **graphRegistry?**: `string`

The graph registry directory (`graph-registry`) whose stored graphs a manager's `run_graph`
 may start by `graphDigest`. Omit and `run_graph` takes graphs as data only.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`graphRegistry`](runtime.md#graphregistry-4)

##### promptRegistry?

> `readonly` `optional` **promptRegistry?**: [`PromptRegistry`](runtime.md#promptregistry)

The directive registry a graph subtask (a manager's `run_graph`, and a `maps` edge's `graph`
 item) resolves its edge directives against. `runGraph` passes its own `registry`, so a nested
 flow reads the directives of the graph that started it. Omit and subtasks resolve against the
 seeded kernel registry.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`promptRegistry`](runtime.md#promptregistry-1)

##### driveHarness?

> `readonly` `optional` **driveHarness?**: [`DriveHarness`](runtime.md#driveharness-2)

Run an external-harness supervisor explicitly. Required for a remote sandbox; optional as a
 caller-owned override for a local bridge.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarness`](runtime.md#driveharness-1)

##### driverRetry?

> `readonly` `optional` **driverRetry?**: [`DriverRetryPolicy`](runtime.md#driverretrypolicy)

How hard a transiently-failed EXTERNAL driver is re-entered before the run ends
`driver-failed`. A harness process SIGKILLed at a bridge timeout, a stream cut mid-turn, or an
upstream 5xx used to end a run of arbitrary length while its budget and deadline sat almost
untouched (#741). A retry re-enters the driver over the SAME scope, coordination server, and
live children; the bridge backend reattaches the harness session by its durable execution id.

Runtime's own refusals (a validation guard, an exhausted budget, an abort, a client-side
transport status) are never retried — they were decisions. Retries stop at the budget, the
deadline, an abort, or a run of attempts that changed nothing at all.

Omit = retry under the defaults. `{ enabled: false }` = the historical behavior where the first
driver failure ends the run. Applies to the root manager and every recursive manager under it.

`driverRetry.pauseRootStops: true` pauses recoverable ROOT stops: no progress, attempt ceilings,
repeated failure, unresolved pending work and spent budget. Each journals one `paused` row
(`replacesStop`, `streak`, `resumeAt`) and waits 5 minutes, doubling to 60. Terminal refusals,
completion, cancellation and declared deadlines still end the run. A root steer ends any pause;
a pool awaiting a refund can pause again. A token or resource deficit that even a full refund
cannot clear ends the drive. Nested managers keep their stops and settle `down` for their
parent. Refused with `driverRetry.enabled: false`. Default off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driverRetry`](runtime.md#driverretry-1)

##### onDriverAttempt?

> `readonly` `optional` **onDriverAttempt?**: (`record`) => `void` \| `Promise`\<`void`\>

Per-attempt record for every external driver in the tree — what makes "failed after N
 attempts, last cause X" visible instead of one backend's last words.

###### Parameters

###### record

[`DriverAttemptRecord`](runtime.md#driverattemptrecord)

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onDriverAttempt`](runtime.md#ondriverattempt-1)

##### continuation?

> `readonly` `optional` **continuation?**: [`ContinuationPolicy`](runtime.md#continuationpolicy)

How an EXTERNAL-harness manager with a completion check is sent back when its turn ends with
the check unmet: `maxBarren`, an optional deadline, and the continuation note's profile and
switches.

A harness owns its own turn loop, so it decides when it is finished — and it can decide that
while the run has produced nothing. Measured on discovery-lab (n = 1,422 settled
runs): 376 of 376 winning runs ended on the driver's own completion, and the completion gate
could only LABEL an undelivered result `valid:false`, never send the driver back for it. By
2026-09-24, 650 recorded inputs had chosen seven different re-prompt counts, and the note the
director heard held no line of the check's verdict.

A continuation is the retry path, not a second loop: same scope, same coordination server,
same live children, and the same budget, deadline, and abort bounds. There is no count: the
loop ends when the check passes, on cancellation, on the budget, or at this deadline when one
is set; with none, no clock ends the run. After
`maxBarren` turns in a row without progress, each further continuation waits a barren pause
first, journaled `barren-pause`. A turn that ends, a blocked tool, and a lost
stream are segment boundaries, never the end of the run. Runtime writes the note from the check's verdict (`src/runtime/supervise/continuation.ts`); the
profile owns its words, and `append` may add a section but never replace one.

Required with `deliverable` (or `resolveDeliverable`) for an external manager, and applied to
every external manager with a completion check in the tree. Refused for a router-brained
manager, which runs its turn loop in process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`continuation`](runtime.md#continuation-5)

##### childSettleGraceMs?

> `readonly` `optional` **childSettleGraceMs?**: `number` \| `null`

How long live children may keep running after the root driver returns or fails, before the join
barrier cascades the abort into them. `null` waits until children settle or the caller cancels.
An explicit run deadline always wins. Omit/`0` = immediate teardown.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`childSettleGraceMs`](runtime.md#childsettlegracems-2)

##### teardownConfirmMs?

> `readonly` `optional` **teardownConfirmMs?**: `number`

How long settlement keeps retrying a child teardown the executor has not confirmed, with
exponential backoff, before naming the child in `teardownUnconfirmed` with the provider
environment ids a sweeper deletes. The window opens with the first release, which counts
against it, and no destroy wait outlasts the later of the window and one release wait
(90 s). `0` makes one attempt only. Default: 90000 (90 seconds).
See `SupervisorOpts.teardownConfirmMs`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`teardownConfirmMs`](runtime.md#teardownconfirmms-4)

##### retainedResume?

> `readonly` `optional` **retainedResume?**: [`RetainedResumeSettings`](runtime.md#retainedresumesettings)

How a released box's confirmation waits on a host that answers 503 with Retry-After. See
 `SupervisorOpts.retainedResume`. Default: honour every Retry-After (at least 1 s apart) until
 the run's deadline.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedResume`](runtime.md#retainedresume-3)

##### retainedAtSettlement?

> `readonly` `optional` **retainedAtSettlement?**: `"release"` \| `"keep"`

What root settlement does with provider environments that settled children still hold for a
retained execution: `'release'` them with one `environment-teardown` receipt each and close
each released child's cursor slot with a terminal record marked `retainedExecution:
'released'`, or `'keep'` them for a later call that resumes this run. Default: `'keep'` with
`runDir` (re-running the same `runDir` and `runId` resumes), `'release'` without it (nothing
can resume an in-memory run). See `SupervisorOpts.retainedAtSettlement`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainedAtSettlement`](runtime.md#retainedatsettlement-2)

##### retainRestorePoint?

> `readonly` `optional` **retainRestorePoint?**: `boolean`

With a releasing settlement, keep the root owner's restore point for a later reopen: its newest
workspace checkpoint whose delete was never sent, the environment it was taken from and the
owner's latest environment, each journaled `kept for reopen: restore point <id>`. A reopen
continues in the kept environment while the provider reports it running, else in a new one
created from the checkpoint. The caller owns their end. Default `false`.
See `SupervisorOpts.retainRestorePoint`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`retainRestorePoint`](runtime.md#retainrestorepoint-2)

##### resolveDriveHarness?

> `readonly` `optional` **resolveDriveHarness?**: [`ResolveDriveHarness`](durable.md#resolvedriveharness-2)

Resolve one custom external-harness session per trusted manager identity. Use this instead of
`driveHarness` when recursive managers must be independently steerable.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveDriveHarness`](runtime.md#resolvedriveharness-1)

##### driveHarnessMaterialization?

> `readonly` `optional` **driveHarnessMaterialization?**: [`ProfileMaterializationContract`](agent.md#profilematerializationcontract)

Required with a custom `driveHarness` or `resolveDriveHarness`: declares which complete
AgentProfile axes that path really applies. Built-in bridge driving supplies its own
full-profile contract.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`driveHarnessMaterialization`](runtime.md#driveharnessmaterialization-1)

##### resolveSupervisorTools?

> `readonly` `optional` **resolveSupervisorTools?**: [`ResolveSupervisorTools`](runtime.md#resolvesupervisortools-2)

Resolve product-owned tools from the exact trusted manager context. The same descriptors and
handlers are bound to router and external-harness managers; resolution happens once per node.
Each handler receives that manager scope's live cancellation signal in its trusted invocation
context, including recursive parent and root cascades, plus `context.verbs` — that manager's
own coordination verbs, callable in code so a product tool can COMPOSE its children (fan out,
chain, join, retry) in one tool call instead of one model turn per verb. Every verb crosses
the same authorizeSpawn / security / allowedModels gate, pool reservation, worker-slot
queue, journal, and bus the MCP verb crosses, at every depth and on both arms.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resolveSupervisorTools`](runtime.md#resolvesupervisortools-1)

##### servesToolNames?

> `readonly` `optional` **servesToolNames?**: readonly `string`[]

Product tool vocabulary across nodes for spawn preflight; actual grants remain per node.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`servesToolNames`](runtime.md#servestoolnames-1)

##### escalateQuestion?

> `readonly` `optional` **escalateQuestion?**: [`EscalateQuestion`](durable.md#escalatequestion-2)

Where an `ask_parent` question goes when it leaves a manager (see [EscalateQuestion](durable.md#escalatequestion-2)).

Installed on EVERY manager of the run, at every depth, so a driver's escalation reaches the
product's own inbox — a UI, an operator queue, a human. Omit and every manager reports
`outcome: 'no-parent'` on `ask_parent`, which is the honest reading when nothing above it is
listening: the runtime routes no question to a parent by itself.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`escalateQuestion`](runtime.md#escalatequestion-1)

##### onCoordinationEvent?

> `readonly` `optional` **onCoordinationEvent?**: (`context`, `eventId`, `record`) => `void` \| `Promise`\<`void`\>

Awaited product transaction hook for every coordination record. `eventId` is stable across a
lost acknowledgement and durable restart; the record is not pull-visible until this commits.

###### Parameters

###### context

[`SupervisorNodeContext`](runtime.md#supervisornodecontext)

###### eventId

`` `sha256:${string}` ``

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onCoordinationEvent`](runtime.md#oncoordinationevent-1)

##### extraTools?

> `readonly` `optional` **extraTools?**: readonly `object`[]

WORK tools the supervisor may call DIRECTLY — so a recursive atom can ACT (do simple work
 itself) OR SPAWN (delegate when it needs parallelism), not be a pure manager. Pair with
 `executeExtraTool`. Router arm only (`profile.harness` omitted or `cli-base`).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`extraTools`](runtime.md#extratools-2)

##### executeExtraTool?

> `readonly` `optional` **executeExtraTool?**: (`name`, `args`) => `Promise`\<`string` \| `null` \| `undefined`\>

Runs an `extraTools` call; null/undefined falls through to the coordination dispatch.

###### Parameters

###### name

`string`

###### args

`Record`\<`string`, `unknown`\>

###### Returns

`Promise`\<`string` \| `null` \| `undefined`\>

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`executeExtraTool`](runtime.md#executeextratool-2)

##### perWorker?

> `readonly` `optional` **perWorker?**: [`Budget`](runtime.md#budget-11)

The root's default slice for a child whose manager names no `budget`. Defaults to a quarter
 of the part of the pool children may reserve (the pool less any owner share). A nested
 manager always divides its own slice that way; `spawn_worker`'s `budget` overrides per spawn.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`perWorker`](runtime.md#perworker-3)

##### reservationPolicy?

> `readonly` `optional` **reservationPolicy?**: [`RecursiveReservationPolicy`](runtime.md#recursivereservationpolicy)

Opt-in owner share: every manager, the root included, keeps this fraction of its own slice
 free of its children's reservations, so its own turns keep budget. Default slices shrink to fit
 beside it. Default: off.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`reservationPolicy`](runtime.md#reservationpolicy-3)

##### deadlineCheckIn?

> `readonly` `optional` **deadlineCheckIn?**: [`DeadlineCheckIn`](durable.md#deadlinecheckin-2)

What a child's own time box (a `spawn_worker` `budget.deadlineMs`) does. Default: a check-in;
 the child is told to save its state and submit what it has, and is stopped only once it then
 makes no progress for 30 min. `false` stops it at the time box. The run's own deadline always
 stops every node. See `deadline.ts` `DeadlineCheckIn`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deadlineCheckIn`](runtime.md#deadlinecheckin-3)

##### budgetStopHoldMs?

> `readonly` `optional` **budgetStopHoldMs?**: `number`

How long a keyed worker whose turn ended over its budget keeps its environment for a
 `spawn_worker` of the same key with a larger budget to continue the same session (ms).
 Default 600,000; `0` keeps none. Released earlier by `cancel_worker` or the run's end.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`budgetStopHoldMs`](runtime.md#budgetstopholdms-3)

##### judgeWorker?

> `readonly` `optional` **judgeWorker?**: [`JudgeWorker`](runtime.md#judgeworker-2)

Judge a finished worker whose manager named `goodWhen` on `spawn_worker`, at every depth and
 before the worker's environment is released. The answer is journaled on the worker's `settled`
 record and shown to its manager. It never changes `valid`, `score`, selection, retries or what
 runs next, and a judge that throws or takes over two minutes leaves the output `not-judged`. A
 worker without `goodWhen` is recorded `not-judged` and waits for nothing.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`judgeWorker`](runtime.md#judgeworker-4)

##### runtimeLimits?

> `readonly` `optional` **runtimeLimits?**: [`RuntimeLimits`](runtime.md#runtimelimits)

Named per-call bounds for this run, by name (`RUNTIME_LIMITS` lists them with their
 defaults): a number in the name's unit, `'unlimited'`, or `null` for the default. Every call
 the run makes reads them; an invalid value is refused before any compute. See
 `runtime-limits.ts`; `withRuntimeLimits` sets the same limits around any other entry.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runtimeLimits`](runtime.md#runtimelimits-2)

##### workerSlots?

> `readonly` `optional` **workerSlots?**: `number` \| [`WorkerSlots`](durable.md#workerslots-2)

Bound on concurrently WORKING agents across the whole recursive tree: a number, or one
 `createWorkerSlots` allocator that several runs in this process share. A spawn past it keeps
 its budget slice and waits in a queue (deepest first) instead of being refused, and a manager
 lends its slot to its first running child, so nested waits cannot deadlock. The root holds no
 slot. Omit/`<= 0` = no bound (the conserved pool stays the only bound).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`workerSlots`](runtime.md#workerslots-5)

##### analysts?

> `readonly` `optional` **analysts?**: `string` \| [`AnalystRegistry`](runtime.md#analystregistry)

Analyst lenses available to the driver. Required for `analyzeOnSettle`. Unset → status quo
 (the driver receives settled worker outputs, no analyst findings). A `string` names an entry in
 `registry.analysts`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`analysts`](runtime.md#analysts-4)

##### analyzeOnSettle?

> `readonly` `optional` **analyzeOnSettle?**: readonly (`string` \| [`AnalyzeOnSettleRoute`](durable.md#analyzeonsettleroute))[]

Analyst kind ids run AUTOMATICALLY when a worker settles `done` — each re-enters as a `finding`
 the driver receives in its next wake and composes its next steer from. The self-improving UP-leg,
 threaded to the driver at this level (propagate to sub-drivers via a recursive `makeWorkerAgent`).
 Omit/empty = status quo (no analyst feed). Requires `analysts`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`analyzeOnSettle`](runtime.md#analyzeonsettle)

##### mapOnSettle?

> `readonly` `optional` **mapOnSettle?**: readonly [`MapOnSettleRoute`](durable.md#maponsettleroute)[]

Maps the runtime expands when their source worker settles: fan-out over a list in the
 source's result, then one join. An AgentGraph's `maps` edges set it; see `MapOnSettleRoute`.
 Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`mapOnSettle`](runtime.md#maponsettle)

##### routeFlow?

> `readonly` `optional` **routeFlow?**: [`RouteFlow`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

The flow the root manager runs: an AgentGraph with `entry` sets it, together with its
 runtime-owned root, which makes no model call. See `RouteFlow`. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`routeFlow`](runtime.md#routeflow)

##### checkNodes?

> `readonly` `optional` **checkNodes?**: [`GraphCheckNodes`](runtime.md#graphchecknodes)

The leaves of `routeFlow`'s check nodes: a route spawn of one runs its command, not an agent.
 An AgentGraph's check nodes set it. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`checkNodes`](runtime.md#checknodes)

##### deriveNodes?

> `readonly` `optional` **deriveNodes?**: [`GraphDeriveNodes`](runtime.md#graphderivenodes)

The derive nodes of `routeFlow`: each spawn of one memoizes through the run's derivation
 ledger. An AgentGraph's derive declarations set it. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`deriveNodes`](runtime.md#derivenodes)

##### decideGate?

> `readonly` `optional` **decideGate?**: [`DecideGate`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Answers each gate visit of `routeFlow`; `runGraph` sets it from `RunGraphOptions.decideGate`,
 replaying a decision the run journal already holds. Omit = none.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`decideGate`](runtime.md#decidegate-1)

##### watchWorkers?

> `readonly` `optional` **watchWorkers?**: [`WorkerWatchOptions`](durable.md#workerwatchoptions)

Watch every worker's LIVE tool trace with the online detector panel and raise a `finding` the
moment one loops or error-storms — so the supervisor learns it mid-run (in its next wake)
instead of at settle. Pairs with a steerable worker: the finding is the evidence, `steer_agent`
is the correction. Requires a backend whose executor exposes a trace source (the steerable
sandbox worker and the pi wrapper do); other runtimes are simply not watched.

Omit = off (status quo — no online watching, no extra events).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`watchWorkers`](runtime.md#watchworkers-1)

##### stallAfterMs?

> `readonly` `optional` **stallAfterMs?**: `number`

Idle time after which `observe_agent` reports a running worker as `stalled`. A derived read
 at observation time — nothing is killed or retried. Omit = the runtime default.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stallAfterMs`](runtime.md#stallafterms-3)

##### wake?

> `readonly` `optional` **wake?**: [`ManagerWakePolicy`](durable.md#managerwakepolicy)

How Runtime wakes a manager that ended its turn with work open: the heartbeat, the debounce
 that coalesces events into one wake, and the deadline warning. Omit = the defaults in
 `./wake` (15 min, 2 s, 15 min).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`wake`](runtime.md#wake-1)

##### continuityByProfile?

> `readonly` `optional` **continuityByProfile?**: `Readonly`\<`Record`\<`string`, [`ContinuityMode`](durable.md#continuitymode)\>\>

Default continuity per worker PROFILE NAME: `'resume'` makes each spawn of that name after
 the first re-attach to the node's most recent SETTLED worker — a NEW live worker whose spawn
 context carries the prior worker's identity (`WorkerSpawnContext.resume`), which the executor
 seam re-attaches with. `spawn_worker`'s per-call `continuity` argument overrides in either
 direction; `runGraph` derives this from delegates-edge `continuity`. Omit = every spawn is
 `'fresh'` (status quo). See `CoordinationToolsOptions.continuityByProfile` for the
 refusal semantics (no-prior / while-live / with-key) and the process-local resume boundary.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`continuityByProfile`](runtime.md#continuitybyprofile)

##### blobs?

> `readonly` `optional` **blobs?**: [`ResultBlobStore`](runtime.md#resultblobstore)

Worker output store. Defaults to in-memory.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`blobs`](runtime.md#blobs-8)

##### runDir?

> `readonly` `optional` **runDir?**: `string`

Make the run DURABLE: journal + result blobs + the coordination side-log are file-backed under
this directory (`createFileRunContext`), fsynced per write, and the supervisor reads the prior
tree first. Re-running with the same `runDir` AND the same `runId` resumes only when the exact
root profile/task identity and declared budget match. The original absolute deadline and prior
measured spend are restored before new admission. The built-in driver is resume-aware: children
that already settled, including their exact execution identities, are replayed onto
`Scope.resume` (and into the driver's settled ledger + its first context), keyed assignments
(`spawn_worker`'s `key`) resolve to their committed results instead of re-running, pending
waits re-arm on their original deadlines, and the coordination log loads prior questions,
findings, and instruction receipts. The router arm receives all three in its resume brief; the
external arm seeds prior questions while findings and receipts remain in the durable log.
Instruction receipts are evidence and are never delivered automatically to a replacement
worker. The final result spans both processes' work. Unset = in-memory, fresh every call.

The boundary that remains: work that was IN FLIGHT when the process died is not recovered —
the built-in executors cannot re-attach to a dead process's executions. Each such keyed
assignment resumes as `in-doubt`, its full declared reservation stays charged, and its
token/dollar telemetry remains unknown. Runtime refuses a replacement under that key until the
exact prior execution is recovered, so restart cannot duplicate work or slide the deadline.

`runId` matters here: it defaults to the constant `'supervise'`, which is fine for a single
resumable run per directory but collides across concurrent runs sharing one `runDir`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runDir`](runtime.md#rundir-2)

##### parking?

> `readonly` `optional` **parking?**: [`RunParkingPolicy`](durable.md#runparkingpolicy)

Hand a run whose every live node only waits to the caller's existing keeper: the root on a
long wait, any node on a seat reset at least SEAT_PARK_MIN_MS (5 min) away. Requires runDir
or a SQL runContext. Rejects with RunParkedError after the idle threshold, retaining wakeAt in
the spawn journal without writing a terminal result. The caller must handle parking and
resume the same run (runDir or runContext, and runId) at wakeAt; an earlier resume rejects
again at once. Omit to keep waits in this process.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`parking`](runtime.md#parking-1)

##### resume?

> `readonly` `optional` **resume?**: `boolean`

Advanced test seam: opt into resume-first when the durable stores are caller-supplied
(`journal` + `blobs` / `runContext`) instead of derived from `runDir`. The normal durable path
is `runDir` or a `runContext` (see `docs/durability.md`). Exactly what the file
context sets automatically: load the prior tree for `runId` before starting fresh, refuse a
reused id without it. Ignored when `runDir` is also set — the file context owns the flag.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`resume`](runtime.md#resume-9)

##### segment?

> `readonly` `optional` **segment?**: `object`

The segment this entry runs the root in. A run keeps one id for its whole life: a turn that
ends, a lost stream and a dead supervisor are boundaries between entries, and a resume may move
the root to another model, provider, reasoning effort or harness, or onto another stack, as a
new segment of the same run. `profile` stays the root profile the run recorded, so its identity,
coordination owner and settled children resume unchanged; the root executes that profile with
`model.provider`, `model.default`, `model.reasoningEffort` and `harness` replaced where given. `stack` names the
package versions the caller runs this entry under, its Runtime among them; Runtime records it
and never reads it. When the segment differs from the one the run last ran, the journal gains
one `root-segment` record with the time and `reason`. A different task, or any other profile
change, is still a resume identity mismatch: that is a new run. A fresh run records its first
segment and refuses a model or harness change: a new run takes them from its profile.

A harness change starts a new native session: a session of one harness cannot continue in
another. The root re-enters with its objective and the run's state, in a workspace restored
from its latest checkpoint when the provider holds one.

###### provider?

> `readonly` `optional` **provider?**: `string`

###### model?

> `readonly` `optional` **model?**: `string`

###### reasoningEffort?

> `readonly` `optional` **reasoningEffort?**: `"medium"` \| `"none"` \| `"minimal"` \| `"low"` \| `"high"` \| `"xhigh"` \| `"ultracode"`

###### harness?

> `readonly` `optional` **harness?**: `"opencode"` \| `"claude-code"` \| `"kimi-code"` \| `"codex"` \| `"amp"` \| `"factory-droids"` \| `"pi"` \| `"prime"` \| `"hermes"` \| `"openclaw"` \| `"nanoclaw"` \| `"nanocode"` \| `"exo"` \| `"acp"` \| `"cursor"` \| `"grok"` \| `"cli-base"` \| `"gemini"`

###### stack?

> `readonly` `optional` **stack?**: `Readonly`\<`Record`\<`string`, `string`\>\>

###### reason

> `readonly` **reason**: `string`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`segment`](runtime.md#segment-1)

##### steerDir?

> `readonly` `optional` **steerDir?**: `string`

Durable steer directory when it differs from the run-control directory.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`steerDir`](runtime.md#steerdir-1)

##### journal?

> `readonly` `optional` **journal?**: [`SpawnJournal`](runtime.md#spawnjournal)

Override the spawn journal directly (advanced; `runDir` is the ordinary durable path). Pair
 with `blobs` — a journal whose result payloads live in a different store cannot replay.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`journal`](runtime.md#journal-6)

##### stopRule?

> `readonly` `optional` **stopRule?**: [`StopRule`](runtime.md#stoprule-1) \| \{ `plateau`: [`PlateauOptions`](runtime.md#plateauoptions); \}

PROGRESS-derived stop rule (BOTH arms). Ends a run that has stopped LEARNING before it
exhausts a ceiling — the answer to "a run should end because it is done or stuck, not because
it ran out". It composes with the budget guards and can never override one.

The evaluation boundary differs by arm because the loop does: a router-brained supervisor is
evaluated before each of its own inference turns; a harness-brained supervisor is evaluated on
each worker settle, and a stop aborts its stop signal so the harness ends at its next turn
boundary. Both arms fold the same settled ledger through the same evaluator.

Build it from `supervise/stop-rules`: `plateau({window, minDelta})`,
`noProgressFor({ms, settles})`, `allWorkersStalled({...})`, combined with `anyOf`/`allOf`. The
thresholds are policy and stay with you; the enforcement lives in the runtime. Omit = ceilings
only (unchanged behavior).

A record may declare the plateau rule as data, `{ plateau: { window, minDelta } }`, so no
product module builds it.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`stopRule`](runtime.md#stoprule-2)

##### onProgressStop?

> `readonly` `optional` **onProgressStop?**: (`reason`) => `void`

One-shot notification of WHY a `stopRule` ended the run (BOTH arms) — so a caller records the
 reason instead of inferring an early stop from an unexhausted budget.

###### Parameters

###### reason

`string`

###### Returns

`void`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`onProgressStop`](runtime.md#onprogressstop-1)

##### maxDepth?

> `readonly` `optional` **maxDepth?**: `number`

Recursion ceiling for the tree (root = 0). The conserved pool is what bounds depth, since each
 level's slice comes out of the level above; this only stops a runaway recursion. Omit =
 `DEFAULT_MAX_DEPTH` (16).

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxDepth`](runtime.md#maxdepth-4)

##### maxTurns?

> `readonly` `optional` **maxTurns?**: `number`

Turn cap for the supervisor's OWN loop (BOTH arms). Router arm: inference turns of the
 driver's tool loop. Harness arm: turns the harness reports, counted off its `iteration`
 stream — reaching the cap aborts the stop signal, so the harness ends at its next turn
 boundary rather than mid-request. `0` lifts the cap on both arms and leaves the conserved
 pool, the deadline, and abort as the bounds; a negative value is refused. Omit = the router
 arm's default cap, and no turn cap on the harness arm.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`maxTurns`](runtime.md#maxturns-2)

##### compaction?

> `readonly` `optional` **compaction?**: [`ToolLoopCompactionOptions`](durable.md#toolloopcompactionoptions)

Give the supervisor brain a chapter-lifecycle on its OWN context window (ROUTER ARM ONLY —
 a harness owns its own context window and its own compaction, so this is refused for a
 harness-brained supervisor rather than silently ignored): once its coordination transcript
 exceeds `thresholdTokens` it distills to a compact progress note and continues, instead of
 re-billing the whole transcript every turn (the cost that makes the LLM-brain front door lose
 to a dumb-Ralph respawn). The live `Scope` roster is the durable state across chapters.
 Default off. `distill` defaults to a brain self-summary + the settled-worker roster.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`compaction`](runtime.md#compaction-1)

##### runId?

> `readonly` `optional` **runId?**: `string`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`runId`](runtime.md#runid-20)

##### now?

> `readonly` `optional` **now?**: () => `number`

###### Returns

`number`

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`now`](runtime.md#now-16)

##### allowedModels?

> `readonly` `optional` **allowedModels?**: readonly `string`[]

Restrict the run to this subset of models. When set, every configured model — the
 supervisor router model, the profile's model, and the backend's model — must be a member,
 or `supervise()` throws a `ConfigError` before any compute is spent. Unset = unrestricted.

 This is a MODEL-ID filter, not a route filter. The compared values are the bare ids a profile
 declares — `model.default`, `model.small`, `subagents[].model`, `modes[].model`. The composed
 wire id (`harness/provider/model`) is never built here and never compared, so an entry written
 in qualified form matches nothing, and a child that names an allowed id is admitted whatever
 harness and provider its own profile declares. Pin the route with `authorizeSpawn`: it reads
 the authored child profile and may refuse the spawn before any reservation.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`allowedModels`](runtime.md#allowedmodels-2)

##### finalizer?

> `readonly` `optional` **finalizer?**: `string` \| [`SupervisorFinalizer`](runtime.md#supervisorfinalizer)

How the settled-worker ledger becomes the run's output. Default `bestDelivered` — the single
 highest-scoring DELIVERED child (the exact behavior every existing caller had). Alternatives:
 `collectDelivered` (every verified distinct output with provenance — a Pareto set / recorded
 disagreement) or a custom `SupervisorFinalizer`. Whatever the finalizer, it operates on
 structurally DELIVERED outputs only — an undelivered or invalid child stays ineligible. A
 `string` names an entry in `registry.finalizers`.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`finalizer`](runtime.md#finalizer-1)

##### hooks?

> `readonly` `optional` **hooks?**: [`RuntimeHooks`](index.md#runtimehooks)

Lifecycle observers for the whole recursive tree (`Scope` re-seeds them into every nested
 scope). Composed with the `otel` recorder below when both are set. Omit = no observers, which
 is the behavior every existing caller has.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`hooks`](runtime.md#hooks-9)

##### otel?

> `readonly` `optional` **otel?**: `Omit`\<[`SupervisorSpanOptions`](runtime.md#supervisorspanoptions), `"runId"` \| `"now"` \| `"namespace"`\>

OPT-IN OTLP tracing: emit one span per supervised node (opened at spawn, closed at settle,
parented to its parent node's span) plus an `LLM` child span per metered driver turn, so the
tree is readable by any trace viewer instead of only by a journal parser. See `otel-spans.ts`.

Omit and the run emits nothing, allocates no recorder, and installs no hook — telemetry is
never a default. Present with no reachable endpoint (no `exportConfig.endpoint` and no
`OTEL_EXPORTER_OTLP_ENDPOINT`) is also a no-op. The spawn journal is untouched either way:
spans are telemetry, never the replay/resume record.

###### Inherited from

[`SuperviseOptions`](runtime.md#superviseoptions).[`otel`](runtime.md#otel-1)

##### brain

> `readonly` **brain**: [`ToolLoopChat`](runtime.md#toolloopchat)

***

### SupervisorAgentTestDeps

Test-only dependency shape. It is exported only through the package's explicit `/testing`
entry; production supervisor surfaces cannot replace profile-derived model execution.

#### Extends

- [`SupervisorAgentDeps`](runtime.md#supervisoragentdeps)

#### Properties

##### peerMailUrl?

> `readonly` `optional` **peerMailUrl?**: `string`

Parent post office bound to this manager's worker identity.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`peerMailUrl`](runtime.md#peermailurl-1)

##### resources?

> `readonly` `optional` **resources?**: `ResourceRequest`

The machine this manager was asked for (`WorkerSpawnContext.resources`).

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`resources`](runtime.md#resources-11)

##### blobs

> `readonly` **blobs**: [`ResultBlobStore`](runtime.md#resultblobstore)

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`blobs`](runtime.md#blobs-9)

##### makeWorkerAgent

> `readonly` **makeWorkerAgent**: [`MakeWorkerAgent`](runtime.md#makeworkeragent)

Resolve a spawned worker `profile` to a leaf agent — the recursion seam (same for both arms).

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`makeWorkerAgent`](runtime.md#makeworkeragent-2)

##### graphs?

> `readonly` `optional` **graphs?**: [`GraphSubtasks`](#graphsubtasks)

Serve `run_graph` (both arms) — see `CoordinationToolsOptions.graphs`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`graphs`](runtime.md#graphs)

##### authorizeDownMessage?

> `readonly` `optional` **authorizeDownMessage?**: [`AuthorizeDownMessage`](#authorizedownmessage)

Product authorization for every down-leg continuation to a child.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`authorizeDownMessage`](runtime.md#authorizedownmessage)

##### perWorker

> `readonly` **perWorker**: [`Budget`](runtime.md#budget-11)

Per-child budget reserved from the conserved pool on each spawn.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`perWorker`](runtime.md#perworker-4)

##### preserveOwnerTurns?

> `readonly` `optional` **preserveOwnerTurns?**: `true`

Keep an inference turn available when recursive admission holds budget for this manager.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`preserveOwnerTurns`](runtime.md#preserveownerturns)

##### onProviderModel?

> `readonly` `optional` **onProviderModel?**: (`model`) => `void`

Runtime-owned sink for provider identity observed by this manager's own turns.

###### Parameters

###### model

`string` \| `undefined`

###### Returns

`void`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onProviderModel`](runtime.md#onprovidermodel)

##### deliverable?

> `readonly` `optional` **deliverable?**: [`DeliverableSpec`](runtime.md#deliverablespec)\<`unknown`\>

Independent completion check for direct driver work (`submit_result`).

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`deliverable`](runtime.md#deliverable-6)

##### onAcceptedSubmission?

> `readonly` `optional` **onAcceptedSubmission?**: (`result`) => `void`

Receives a result only after this manager's completion check accepted it.

###### Parameters

###### result

`unknown`

###### Returns

`void`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onAcceptedSubmission`](runtime.md#onacceptedsubmission)

##### onUnassessedOutput?

> `readonly` `optional` **onUnassessedOutput?**: (`result`) => `void`

Reports that a nested unchecked manager returned its own harness evidence, not a checked
finalizer result. Recursive settlement must preserve the absence of a quality verdict.

###### Parameters

###### result

`unknown`

###### Returns

`void`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onUnassessedOutput`](runtime.md#onunassessedoutput)

##### router?

> `readonly` `optional` **router?**: [`RouterTransportConfig`](runtime.md#routertransportconfig)

Router substrate for a router-brained supervisor (`harness` omitted or `cli-base`). The
 profile's model wins.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`router`](runtime.md#router-5)

##### driveHarness?

> `readonly` `optional` **driveHarness?**: [`DriveHarness`](runtime.md#driveharness-2)

Required to run an external-harness supervisor: runs the harness as the driver.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`driveHarness`](runtime.md#driveharness-4)

##### driverRetry?

> `readonly` `optional` **driverRetry?**: [`DriverRetryPolicy`](runtime.md#driverretrypolicy)

How hard a transiently-failed EXTERNAL driver is re-entered before the run ends
 `driver-failed` (#741). Retries reuse the same scope, coordination server, and live children;
 the bridge backend reattaches the harness session by its durable execution id. Omit = retry
 under the defaults; `{ enabled: false }` = the historical first-failure-ends-the-run behavior.
 The router arm is unaffected: its transport already retries.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`driverRetry`](runtime.md#driverretry-2)

##### pauseRootStops?

> `readonly` `optional` **pauseRootStops?**: `boolean`

This manager is a ROOT that pauses where `driverRetry` would stop it
 (`driverRetry.pauseRootStops`). `supervise()` sets it on the root's deps alone; nested
 managers' deps never carry it, so they keep their stops.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`pauseRootStops`](runtime.md#pauserootstops-1)

##### registeredProfile?

> `readonly` `optional` **registeredProfile?**: `AgentProfile`

The profile this manager was registered with, when it executes another segment of it (a resumed root moved
 to another model or harness, `SuperviseOptions.segment`). Its materialization stays attributed to the
 registered profile, as a seat's does to the profile that authored the seat; the executed profile is its
 effective profile. Omit = the executed profile is the registered one.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`registeredProfile`](runtime.md#registeredprofile)

##### onDriverAttempt?

> `readonly` `optional` **onDriverAttempt?**: (`record`) => `void` \| `Promise`\<`void`\>

Per-attempt record for the external driver — how an operator sees "failed after N attempts"
 instead of one backend's last words.

###### Parameters

###### record

[`DriverAttemptRecord`](runtime.md#driverattemptrecord)

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onDriverAttempt`](runtime.md#ondriverattempt-2)

##### onDriverLoopSettled?

> `readonly` `optional` **onDriverLoopSettled?**: (`record`) => `void`

Called once when the external driver loop ends, returned or thrown, with what it did.

###### Parameters

###### record

[`DriverContinuationRecord`](runtime.md#drivercontinuationrecord)

###### Returns

`void`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onDriverLoopSettled`](runtime.md#ondriverloopsettled)

##### continuation?

> `readonly` `optional` **continuation?**: [`ContinuationPolicy`](runtime.md#continuationpolicy)

How an EXTERNAL manager with `deliverable` is sent back when its turn ends with the check
 unmet: `maxBarren`, an optional deadline, and the note's profile and switches (`src/runtime/supervise/continuation.ts`).
 Required with `deliverable` on the external arm, refused without one, and refused for a
 router-brained supervisor, which runs its own turn loop in process. The harness owns its own
 turn loop, so it can end while the run has delivered nothing — 376 of 376 winning
 discovery-lab runs ended on the driver's own completion. A continuation reuses the
 retry path: same scope, same coordination server, same live children, same bounds.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`continuation`](runtime.md#continuation-6)

##### continuationDir?

> `readonly` `optional` **continuationDir?**: `string`

Where this manager's continuation files go (`<dir>/<n>/note.md`, `verdict.json`,
 `panel.jsonl`). Omit to keep them in memory, where `read_continuation` still serves them.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`continuationDir`](runtime.md#continuationdir)

##### rootStreamPath?

> `readonly` `optional` **rootStreamPath?**: `string`

The root manager's `root-stream.jsonl`; the question panel reads it as the director's trace.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`rootStreamPath`](runtime.md#rootstreampath)

##### nodeContext?

> `readonly` `optional` **nodeContext?**: [`SupervisorNodeContextSeed`](runtime.md#supervisornodecontextseed)

Trusted identity for this manager. Required with node-scoped tools or observation.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`nodeContext`](runtime.md#nodecontext)

##### resolveSupervisorTools?

> `readonly` `optional` **resolveSupervisorTools?**: [`ResolveSupervisorTools`](runtime.md#resolvesupervisortools-2)

Resolve product-owned tools for this exact manager. Static `extraTools` remain a router-only
 compatibility seam and deliberately receive no new recursive authority.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`resolveSupervisorTools`](runtime.md#resolvesupervisortools-3)

##### observeNodeEvent?

> `readonly` `optional` **observeNodeEvent?**: [`ObserveSupervisorNodeEvent`](runtime.md#observesupervisornodeevent)

Awaited product observation, enriched with this manager's actual live node context.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`observeNodeEvent`](runtime.md#observenodeevent)

##### replaySettlements?

> `readonly` `optional` **replaySettlements?**: `boolean`

Replay resume-time settlements through `observeNodeEvent` before the manager starts.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`replaySettlements`](runtime.md#replaysettlements)

##### extraTools?

> `readonly` `optional` **extraTools?**: readonly `object`[]

WORK tools the supervisor may call DIRECTLY (router arm) — so it can do simple work ITSELF and
 only delegate when it needs parallelism. Pair with `executeExtraTool`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`extraTools`](runtime.md#extratools-3)

##### executeExtraTool?

> `readonly` `optional` **executeExtraTool?**: (`name`, `args`) => `Promise`\<`string` \| `null` \| `undefined`\>

Runs an `extraTools` call; null/undefined falls through to the coordination dispatch.

###### Parameters

###### name

`string`

###### args

`Record`\<`string`, `unknown`\>

###### Returns

`Promise`\<`string` \| `null` \| `undefined`\>

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`executeExtraTool`](runtime.md#executeextratool-3)

##### analysts?

> `readonly` `optional` **analysts?**: [`AnalystRegistry`](runtime.md#analystregistry)

Analyst lenses available to the driver (both arms). Required for `analyzeOnSettle`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`analysts`](runtime.md#analysts-6)

##### escalateQuestion?

> `readonly` `optional` **escalateQuestion?**: [`EscalateQuestion`](durable.md#escalatequestion-2)

Where an `ask_parent` question goes when it leaves this manager. Omit and `ask_parent` reports
 `no-parent` — there is no runtime path that routes a question to a parent by itself.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`escalateQuestion`](runtime.md#escalatequestion-2)

##### onChildQuestionInbox?

> `readonly` `optional` **onChildQuestionInbox?**: (`inbox`) => `void`

Receives this manager's intake for questions its child managers raise.

###### Parameters

###### inbox

[`ChildQuestionInbox`](#childquestioninbox)

###### Returns

`void`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onChildQuestionInbox`](runtime.md#onchildquestioninbox)

##### analyzeOnSettle?

> `readonly` `optional` **analyzeOnSettle?**: readonly (`string` \| [`AnalyzeOnSettleRoute`](durable.md#analyzeonsettleroute))[]

Analyst kinds run on each worker-settle → a `finding` the driver composes its next steer from
 (the self-improving UP-leg). Unset/empty = status quo (no analyst feed). Requires `analysts`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`analyzeOnSettle`](runtime.md#analyzeonsettle-1)

##### mapOnSettle?

> `readonly` `optional` **mapOnSettle?**: readonly [`MapOnSettleRoute`](durable.md#maponsettleroute)[]

Maps expanded when their source worker settles (both arms). Omit = none.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`mapOnSettle`](runtime.md#maponsettle-1)

##### routeFlow?

> `readonly` `optional` **routeFlow?**: [`RouteFlow`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

The flow this root manager runs (router arm only; see `RouteFlow`). Omit = none.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`routeFlow`](runtime.md#routeflow-1)

##### decideGate?

> `readonly` `optional` **decideGate?**: [`DecideGate`](https://github.com/tangle-network/agent-runtime/blob/main/src/mcp/tools/coordination-route-contracts.ts)

Answers the gates of `routeFlow` (`SuperviseOptions.decideGate`).

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`decideGate`](runtime.md#decidegate-2)

##### sourceEvidenceRefs?

> `readonly` `optional` **sourceEvidenceRefs?**: readonly `string`[]

Trusted source refs for this manager’s existing observe_agent capability.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`sourceEvidenceRefs`](runtime.md#sourceevidencerefs-1)

##### peerAudit?

> `readonly` `optional` **peerAudit?**: [`PeerAuditAccess`](#peerauditaccess)

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`peerAudit`](runtime.md#peeraudit-2)

##### watchWorkers?

> `readonly` `optional` **watchWorkers?**: [`WorkerWatchOptions`](durable.md#workerwatchoptions)

Run the ONLINE detector panel over each worker's LIVE tool trace (both arms) so the driver
 learns a worker is looping mid-run instead of at settle. Omit = no online watching.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`watchWorkers`](runtime.md#watchworkers-2)

##### stallAfterMs?

> `readonly` `optional` **stallAfterMs?**: `number`

Idle time after which `observe_agent` reports a worker as stalled. Omit = runtime default.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`stallAfterMs`](runtime.md#stallafterms-4)

##### wake?

> `readonly` `optional` **wake?**: [`ManagerWakePolicy`](durable.md#managerwakepolicy)

How Runtime wakes this manager after it ends a turn with work open (both arms). Omit = the
 defaults in `./wake`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`wake`](runtime.md#wake-2)

##### continuityByProfile?

> `readonly` `optional` **continuityByProfile?**: `Readonly`\<`Record`\<`string`, [`ContinuityMode`](durable.md#continuitymode)\>\>

Default continuity per worker PROFILE NAME (both arms) — `'resume'` re-attaches spawns of
 that name to the node's latest settled worker; `spawn_worker`'s per-call `continuity`
 overrides. Omit = every spawn fresh (status quo).

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`continuityByProfile`](runtime.md#continuitybyprofile-1)

##### stopRule?

> `readonly` `optional` **stopRule?**: [`StopRule`](runtime.md#stoprule-1)

PROGRESS-derived stop rule (BOTH arms). Ends a run that has stopped learning BEFORE it
 exhausts a ceiling; it can never keep a run alive past one. Router arm: evaluated before each
 driver inference turn. External arm: evaluated on each worker settle, and a stop aborts
 `stopSignal` so the harness ends at its next turn boundary. Build it with `plateau` /
 `noProgressFor` / `allWorkersStalled` from `supervise/stop-rules` — the thresholds are the
 caller's judgment. Omit = ceilings only.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`stopRule`](runtime.md#stoprule-3)

##### onProgressStop?

> `readonly` `optional` **onProgressStop?**: (`reason`, `request?`) => `void`

One-shot notification of WHY a `stopRule` ended the run (BOTH arms).

###### Parameters

###### reason

`string`

###### request?

[`RunCancelRequest`](runtime.md#runcancelrequest)

###### Returns

`void`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onProgressStop`](runtime.md#onprogressstop-2)

##### maxTurns?

> `readonly` `optional` **maxTurns?**: `number`

Turn cap for the supervisor's own loop. Router arm: driver inference turns (see
 `DriverAgentOptions.maxTurns`). External arm: the cap belongs to the harness loop, so
 `supervise()` applies it in the drive seam it builds and this field is not read here.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`maxTurns`](runtime.md#maxturns-3)

##### compaction?

> `readonly` `optional` **compaction?**: [`ToolLoopCompactionOptions`](durable.md#toolloopcompactionoptions)

Give the supervisor brain a chapter-lifecycle on its OWN context window (ROUTER ARM ONLY; a
 harness-brained supervisor is refused at construction rather than silently ignoring it) — it
 distills its coordination transcript to a compact progress note once it exceeds the threshold,
 instead of re-billing the whole thing every turn. See `DriverAgentOptions.compaction`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`compaction`](runtime.md#compaction-2)

##### onEvent?

> `readonly` `optional` **onEvent?**: (`event`, `record`) => `void` \| `Promise`\<`void`\>

Pass-through subscriber for every coordination bus event (both arms) — the seam a durable
 caller hooks its coordination log onto.

###### Parameters

###### event

[`CoordinationEvent`](runtime.md#coordinationevent)

###### record

[`BusRecord`](runtime.md#busrecord)\<[`CoordinationEvent`](runtime.md#coordinationevent)\>

###### Returns

`void` \| `Promise`\<`void`\>

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`onEvent`](runtime.md#onevent-1)

##### priorCoordination?

> `readonly` `optional` **priorCoordination?**: [`PriorCoordination`](#priorcoordination)

Questions, findings, and authorized continuation receipts loaded from a prior process.
 Router arm: questions seed the ledger and all evidence enters the resume brief. External arm:
 questions seed the ledger; receipts remain durable evidence and are never auto-delivered.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`priorCoordination`](runtime.md#priorcoordination)

##### loadPriorCoordination?

> `readonly` `optional` **loadPriorCoordination?**: () => `Promise`\<[`PriorCoordination`](#priorcoordination)\>

Deferred owner-scoped replay for a recursive supervisor. Its stable owner is known while the
parent authorizes the child, but loading remains asynchronous; Runtime calls this before the
nested brain can publish or act on coordination state.

###### Returns

`Promise`\<[`PriorCoordination`](#priorcoordination)\>

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`loadPriorCoordination`](runtime.md#loadpriorcoordination)

##### finalizer?

> `readonly` `optional` **finalizer?**: [`SupervisorFinalizer`](runtime.md#supervisorfinalizer)

How the settled ledger becomes the run's output (both arms). Default `bestDelivered` — the
 exact keep-best every existing caller had. Always runs under the delivered-only invariant.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`finalizer`](runtime.md#finalizer-2)

##### coordination?

> `readonly` `optional` **coordination?**: [`CoordinationTransportOptions`](durable.md#coordinationtransportoptions)

Where the coordination MCP binds (external arm). Omit = an ephemeral loopback port, which is
 unreachable from an off-host harness. A non-loopback host fails closed — see
 `assertCoordinationBinding`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`coordination`](runtime.md#coordination-2)

##### preflightSpawn?

> `readonly` `optional` **preflightSpawn?**: [`SpawnPreflight`](#spawnpreflight)

OPT-IN async gate run before every spawn mints an assignment or reserves budget — the one
 pre-journal point that may ask the backend a question (does this bridge route the child's
 wire id; is it already at admission capacity). `supervise` derives one automatically for a
 bridge backend; see `CoordinationToolsOptions.preflightSpawn`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`preflightSpawn`](runtime.md#preflightspawn)

##### spawnCeilings?

> `readonly` `optional` **spawnCeilings?**: [`SpawnCeilings`](mcp.md#spawnceilings)

What the run admits for a launch — `CoordinationToolsOptions.spawnCeilings`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`spawnCeilings`](runtime.md#spawnceilings)

##### resolveSpawnProfile?

> `readonly` `optional` **resolveSpawnProfile?**: (`profile`) => `AgentProfile`

Pre-journal profile resolution for `preflightSpawn`: the authored profile → the profile that
 will run, so the gate judges the canonical profile. See
 `CoordinationToolsOptions.resolveSpawnProfile`.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`resolveSpawnProfile`](runtime.md#resolvespawnprofile-1)

##### composeSpawnProfile?

> `readonly` `optional` **composeSpawnProfile?**: (`profile`) => `AgentProfile`

Composition of each authored child profile before identity is fixed —
 `CoordinationToolsOptions.composeSpawnProfile`.

###### Parameters

###### profile

`AgentProfile`

###### Returns

`AgentProfile`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`composeSpawnProfile`](runtime.md#composespawnprofile)

##### profiles?

> `readonly` `optional` **profiles?**: `ReadonlyMap`\<`string`, [`SuperviseProfileEntry`](runtime.md#superviseprofileentry)\>

The run's validated profiles table — `CoordinationToolsOptions.profiles`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`profiles`](runtime.md#profiles-2)

##### spawnResourceRoot?

> `readonly` `optional` **spawnResourceRoot?**: `string`

See `CoordinationToolsOptions.spawnResourceRoot`: the directory a spawn's inline resource
 `path` resolves under. Set only for a manager whose workspace this process can read.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`spawnResourceRoot`](runtime.md#spawnresourceroot)

##### spawnResourceReader?

> `readonly` `optional` **spawnResourceReader?**: [`SpawnResourceReader`](mcp.md#spawnresourcereader-1)

See `CoordinationToolsOptions.spawnResourceReader`: the manager's own environment as the
 source of a by-path resource, for a manager whose workspace is a sandbox this process
 cannot open.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`spawnResourceReader`](runtime.md#spawnresourcereader)

##### peerMail?

> `readonly` `optional` **peerMail?**: `boolean` \| \{ `limits?`: `Partial`\<[`PeerMailLimits`](runtime.md#peermaillimits)\>; \}

OPT-IN peer mail (external arm): serve the sibling `send_mail` / `read_mail` post office
 beside the coordination MCP and mint each spawn a capability URL on
 `WorkerSpawnContext.peerMailUrl`. A router-brained supervisor is refused: it serves no
 listener, so there is no post office a worker could reach.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`peerMail`](runtime.md#peermail-3)

##### controlDir?

> `readonly` `optional` **controlDir?**: `string`

Durable control directory. Both arms acknowledge worker requests; external managers observe
 them throughout the harness invocation. See `DriverAgentOptions.controlDir`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`controlDir`](runtime.md#controldir)

##### steerDir?

> `readonly` `optional` **steerDir?**: `string`

Durable steer directory when it differs from the run-control directory.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`steerDir`](runtime.md#steerdir-2)

##### controlScope?

> `readonly` `optional` **controlScope?**: `"run"` \| `"subtree"`

Which cancel requests this manager's acknowledger owns: `'run'` (default; the tree root —
 its own direct-child node ids plus label/profile-name references) or `'subtree'` (a nested
 manager — exact direct-child node ids only). Exactly one manager owns any request, so two
 acknowledgers can never apply one operation. See `DriverAgentOptions.controlScope`.

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`controlScope`](runtime.md#controlscope)

##### abortRun?

> `readonly` `optional` **abortRun?**: (`reason`, `request?`) => `void`

Abort the whole run — the seam a run-scoped cancel request is applied through (both arms,
 `'run'` scope only). See `DriverAgentOptions.abortRun`.

###### Parameters

###### reason

`string`

###### request?

[`RunCancelRequest`](runtime.md#runcancelrequest)

###### Returns

`void`

###### Inherited from

[`SupervisorAgentDeps`](runtime.md#supervisoragentdeps).[`abortRun`](runtime.md#abortrun)

##### brain

> `readonly` **brain**: [`ToolLoopChat`](runtime.md#toolloopchat)

***

### AgentProfileImprovementFixture

Complete private state for exercising profile activation and restore in consumer tests.

#### Properties

##### proposal

> **proposal**: [`AgentProfileImprovementProposalFixture`](#agentprofileimprovementproposalfixture)

##### baselineProfile

> **baselineProfile**: `AgentProfile`

##### candidateProfile

> **candidateProfile**: `AgentProfile`

##### recommendedSize

> **recommendedSize**: `"nano"` \| `"small"` \| `"medium"` \| `"large"`

## Type Aliases

### GraphSubtaskPreparation

> **GraphSubtaskPreparation** = \{ `ok`: `true`; `profile`: `AgentProfile`; `root`: `string`; `nodes`: `ReadonlyArray`\<`string`\>; \} \| \{ `ok`: `false`; `reason`: `string`; \}

A graph a manager asked `run_graph` to run, validated and composed by the run that owns the
 worker path, or the reason it was refused.

#### Union Members

##### Type Literal

\{ `ok`: `true`; `profile`: `AgentProfile`; `root`: `string`; `nodes`: `ReadonlyArray`\<`string`\>; \}

###### ok

> `readonly` **ok**: `true`

###### profile

> `readonly` **profile**: `AgentProfile`

The exact profile the spawn runs: the root node's pinned profile with the graph brief.

###### root

> `readonly` **root**: `string`

###### nodes

> `readonly` **nodes**: `ReadonlyArray`\<`string`\>

***

##### Type Literal

\{ `ok`: `false`; `reason`: `string`; \}

***

### SpawnPreflight

> **SpawnPreflight** = (`profile`, `context`) => `Promise`\<[`SpawnRefusal`](#spawnrefusal) \| `undefined`\>

The gate `CoordinationToolsOptions.preflightSpawn` installs.

#### Parameters

##### profile

`AgentProfile`

##### context

[`SpawnPreflightContext`](#spawnpreflightcontext)

#### Returns

`Promise`\<[`SpawnRefusal`](#spawnrefusal) \| `undefined`\>

***

### AuthorizeDownMessage

> **AuthorizeDownMessage** = (`input`) => [`AuthorizedDownMessage`](durable.md#authorizeddownmessage)

Product decision over an exact continuation before it is durably recorded or delivered.

#### Parameters

##### input

[`DownMessageAuthorizationInput`](durable.md#downmessageauthorizationinput)

#### Returns

[`AuthorizedDownMessage`](durable.md#authorizeddownmessage)

***

### ChildQuestionInbox

> **ChildQuestionInbox** = (`assignmentId`, `question`) => `Promise`\<[`QuestionEscalationOutcome`](durable.md#questionescalationoutcome)\>

A manager's intake for an `ask_parent` question raised by a worker it spawned that manages work
of its own. `assignmentId` is the assignment the parent gave that worker. The question joins the
parent's questions under that worker's id, so the parent's next wake carries it and
`answer_question` delivers the answer back down to the asker.

#### Parameters

##### assignmentId

`string`

##### question

[`QuestionRecord`](runtime.md#questionrecord)

#### Returns

`Promise`\<[`QuestionEscalationOutcome`](durable.md#questionescalationoutcome)\>

***

### CoordinationDeliveryEvidence

> **CoordinationDeliveryEvidence** = `Extract`\<[`CoordinationEvent`](runtime.md#coordinationevent), \{ `type`: `"delivery-attempt"` \| `"steer"` \| `"answer"`; \}\>

Durable delivery evidence retained in commit order. An attempt without a later event carrying
the same `receiptId` has an unknown outcome after a crash and is never replayed.

***

### AgentProfileImprovementProposalFixture

> **AgentProfileImprovementProposalFixture** = `Omit`\<`AgentImprovementProposal`, `"evaluation"`\> & `object`

A proposal produced by Runtime's opaque profile-improvement path.

#### Type Declaration

##### evaluation

> **evaluation**: `AgentProfileImprovementMeasuredComparison`

## Functions

### driverAgent()

> **driverAgent**(`opts`): [`Agent`](runtime.md#agent)\<`unknown`, `unknown`\>

Build the intelligent recursive driver. Its `act` is the LLM tool-loop; spawn it as a
`driverChild` (`driver-executor.ts`) to run it inside a nested scope, recursively.

#### Parameters

##### opts

[`DriverAgentOptions`](#driveragentoptions)

#### Returns

[`Agent`](runtime.md#agent)\<`unknown`, `unknown`\>

***

### runGraphWithTestBrain()

> **runGraphWithTestBrain**(`graph`, `opts`): `Promise`\<[`GraphResult`](runtime.md#graphresult)\<`unknown`\>\>

Alias for graph tests written before `RunGraphOptions.brain` was production. The production
 entry accepts the same shape; this wrapper only keeps the `/testing` import path working.

#### Parameters

##### graph

[`AgentGraph`](runtime.md#agentgraph)

##### opts

[`RunGraphTestOptions`](#rungraphtestoptions)

#### Returns

`Promise`\<[`GraphResult`](runtime.md#graphresult)\<`unknown`\>\>

***

### superviseWithTestBrain()

> **superviseWithTestBrain**(`profile`, `task`, `opts`): `Promise`\<\{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"deadline"` \| `"stopped"` \| `"aborted"` \| `"budget-exhausted"` \| `"all-children-down"` \| `"no-children-spawned"` \| `"no-result-selected"`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"cancelled"`; `source`: `string`; `cancellationReason`: `string`; `operationId?`: `string`; `operator?`: `string`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `reason`: `"driver-failed"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error`: [`NoWinnerError`](runtime.md#nowinnererror); `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"winner"`; `out`: `unknown`; `outRef`: `string`; `verdict?`: `DefaultVerdict`; `tree`: [`TreeView`](runtime.md#treeview); `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `spentBreakdown?`: \{ `driverInference`: [`Spend`](runtime.md#spend-1); `childWork`: [`Spend`](runtime.md#spend-1); \}; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \}\>

Deterministic scripted-brain path for tests. Not exported from Runtime's main entry.

#### Parameters

##### profile

`AgentProfile`

##### task

`unknown`

##### opts

[`SuperviseTestOptions`](#supervisetestoptions)

#### Returns

`Promise`\<\{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"deadline"` \| `"stopped"` \| `"aborted"` \| `"budget-exhausted"` \| `"all-children-down"` \| `"no-children-spawned"` \| `"no-result-selected"`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error?`: `undefined`; `finalCheckError?`: [`NoWinnerError`](runtime.md#nowinnererror); `reason`: `"cancelled"`; `source`: `string`; `cancellationReason`: `string`; `operationId?`: `string`; `operator?`: `string`; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"no-winner"`; `reason`: `"driver-failed"`; `tree`: [`TreeView`](runtime.md#treeview); `downCount`: `number`; `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `leakedReservations?`: readonly [`LeakedReservation`](runtime.md#leakedreservation)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `error`: [`NoWinnerError`](runtime.md#nowinnererror); `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \} \| \{ `kind`: `"winner"`; `out`: `unknown`; `outRef`: `string`; `verdict?`: `DefaultVerdict`; `tree`: [`TreeView`](runtime.md#treeview); `spentTotal`: [`Spend`](runtime.md#spend-1); `usage?`: [`SettledUsage`](runtime.md#settledusage-1); `rootStream?`: [`RootStreamReceipt`](runtime.md#rootstreamreceipt); `rootHarnessTranscript?`: [`HarnessTranscriptEvidence`](runtime.md#harnesstranscriptevidence); `continuation?`: [`DriverContinuationRecord`](runtime.md#drivercontinuationrecord); `execution?`: [`AgentExecutionRef`](runtime.md#agentexecutionref); `providerModel?`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); `teardownUnconfirmed?`: readonly [`UnconfirmedTeardown`](runtime.md#unconfirmedteardown)[]; `spendGaps?`: readonly [`SpendGap`](runtime.md#spendgap)[]; `fleetYield`: [`FleetYield`](runtime.md#fleetyield); `spentSplit?`: \{ `root`: [`Spend`](runtime.md#spend-1); `children`: [`Spend`](runtime.md#spend-1); \}; `spentBreakdown?`: \{ `driverInference`: [`Spend`](runtime.md#spend-1); `childWork`: [`Spend`](runtime.md#spend-1); \}; `rootProviderModel`: [`ProviderModelExecutionEvidence`](runtime.md#providermodelexecutionevidence); \}\>

***

### supervisorAgentWithTestBrain()

> **supervisorAgentWithTestBrain**(`profile`, `deps`): [`Agent`](runtime.md#agent)\<`unknown`, `unknown`\>

Scripted-brain construction for deterministic tests. Not exported from Runtime's main entry.

#### Parameters

##### profile

`AgentProfile`

##### deps

[`SupervisorAgentTestDeps`](#supervisoragenttestdeps)

#### Returns

[`Agent`](runtime.md#agent)\<`unknown`, `unknown`\>

***

### loadAgentImprovementProposalFixture()

> **loadAgentImprovementProposalFixture**(): `AgentImprovementProposal`

Load an isolated, production-validated Runtime proposal for consumer tests.

#### Returns

`AgentImprovementProposal`

***

### loadAgentProfileImprovementFixture()

> **loadAgentProfileImprovementFixture**(): [`AgentProfileImprovementFixture`](#agentprofileimprovementfixture)

Load an isolated profile proposal and its private activation state for consumer tests.

#### Returns

[`AgentProfileImprovementFixture`](#agentprofileimprovementfixture)

## References

### ToolLoopCallContext

Re-exports [ToolLoopCallContext](runtime.md#toolloopcallcontext)

***

### ToolLoopChat

Re-exports [ToolLoopChat](runtime.md#toolloopchat)
