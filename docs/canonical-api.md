# `@tangle-network/agent-runtime`: Canonical API Reference

<!-- This file maps common jobs to the right public API.
Generated signatures and the complete export list live in docs/api/.
Run pnpm docs:freshness after editing this file. -->

> **Version 18.0.2.**
> [`docs/api/primitive-catalog.md`](./api/primitive-catalog.md) lists every export and import path.
> Read `package.json` `peerDependencies` for the compatible `agent-eval`, `agent-interface`, and `sandbox` versions.
> Portable profile and tool-part types come from `@tangle-network/agent-interface`.
>
> **`./kernel` is the execution kernel**: `package.json` maps it to `src/runtime/index.ts`. Everything below labelled `/kernel` lives there — the recursive atom (`Scope`/`Supervisor`), the executor registry, budget conservation, the finalizer seam, analyst wiring, and the round-synchronous loop.
>
> **Read this before writing any orchestration, optimization, or measurement code in this repo.** If you are about to write a persona⟷agent conversation runner, a "skill optimizer", a "profile-seam", a depth-vs-breadth A/B harness, a bootstrap loop, or a `new Sandbox(...)` + stream + read dance: **stop**, it already exists, and a parallel copy will silently break one of the guarantees the existing primitives enforce: equal compute per compared arm ("equal-k"), the attempt-picker never being the grader ("selector≠judge"), complete usage capture, or eval running the same code path as production.

## Router Auto execution and evidence

Use `createExecutor({ backend: 'router-tools', ... })` with an exact profile.
Declare `model.default: 'tangle/auto'` and an inline policy in `model.metadata.extraBody.auto`.
Use the Router Auto base URL and buffered transport.
Runtime checks strategy and assessment models against `allowedModels` before dispatch.
It checks each reported child model against the declared policy.
It checks policy ID and revision; Router owns normalization and the policy digest.
Consumers must compare that digest with their frozen Router policy before using the result.
Preset references require resolution into an inline policy before execution.

`onProviderResponse` receives each buffered HTTP attempt before response decoding.
The receipt preserves its full body, endpoint, call identity, times, status, and response headers.
Authentication and cookie headers are excluded.
Network failures have no HTTP status and retain their error.
Native transcripts preserve these receipts outside the model conversation.
Final outputs also retain received HTTP receipts.
A failed attempt still retains its transcript.
Observer failures stop the executor and do not authorize another paid request.

Auto response usage covers the final generation only.
Runtime marks aggregate token and dollar usage unknown.
Any observed final-generation dollar subtotal is a lower bound, not a complete Auto total.
Use the returned physical generation identifiers to join authoritative billing records.
A receipt header cost does not prove complete campaign billing.

## 1. Mental model: the spine

> **Legend**: five terms the rest of this doc leans on, in plain terms:
> - **profile**: an `AgentProfile`: the whole agent as data (prompt + skills + tools + mcp + knowledge/memory). Internal design docs also call this the agent's "genome".
> - **driver ⟷ worker**: one agent (the driver) spawns and steers other agents (workers) and reads their output; both are the same building block playing different roles.
> - **conserved budget pool**: one shared compute budget split across workers, so two different topologies cost the same and a comparison is fair.
> - **combinator**: a reusable topology shape (`loopUntil` = depth/refine, `fanout` = breadth/sample) you compose instead of hand-writing a loop.
> - **holdout**: fresh problems held back from tuning, so a measured win can't be memorization.

The system is four steps, each with a named entry point:

1. **Describe the agent as data.** A **profile** is the whole agent, each part in its own field ([how to write one](https://github.com/tangle-network/agent-sdk/blob/main/packages/agent-interface/docs/agent-profile.md)).
2. **Run it.** A driver steers workers over rounds: `runPersonified` composes a combinator (`loopUntil`, `fanout`, …) over the `Supervisor`, spending K rounds against one persistent, journaled artifact from a *conserved budget pool*, so any two topologies you compare cost the same by construction.
3. **Score it on a benchmark.** Either the `ADAPTERS` registry driven by `runGate` over the Supervisor, or an `AgenticSurface` driven by `runBenchmark`/`runAgentic`.
4. **Improve it on three partitions.**
   `improve(profile, { executionRef, method, trainScenarios, selectionScenarios, testScenarios, agent })` runs a complete agent-eval `OptimizationMethod`.
   The method receives train and selection cases only.
   Runtime materializes each surface as a complete detached profile and passes that profile to `agent`.
   `executionRef` identifies the callback, component mapping, model, tools, and closure settings.
   Agent Eval scores the selected profile on the untouched final test.
   Runtime returns `ship` only when the paired interval clears the required lift and all spend is accounted for.
   `searchHistory` is the method's search ledger, verified from its bytes: every scored candidate as a node, every evaluation as a cell, and GEPA's parents as edges.
   `searchHistories` holds every verified ledger behind the winner, including each stage's ledger when Eval composed the method.
   `improve(profile, { method: searchMethod({ proposer, maxExpansions, lanes }), claim, ... })` runs Runtime's native search on Eval's search kernel instead: a policy, an allocator, and a proposer, with parent-to-child Interface diffs on every edge and one claim on the sealed test split.
   A producer can pass `recordCell({ cell, search, result })` to bind its RunRecord during each scored cell settlement. The callback receives final attempt accounting and trace identity; a failed callback stops the search before the cell settles. Pass `executionRunId(artifact)` when a cell ran a nested AgentGraph so its graph run id reaches `traceRef.execRunId`.
   Pass `finalEvidence` with a ledger shared across related campaigns to reserve final units before development and record the sealed candidate roster before test dispatch. Native search returns that receipt and permits an interrupted claim to resume only from its identical durable plan; a fresh adaptive attempt cannot reuse exposed final units.
   Its `lanes` say where cells run (shared boxes, dedicated environments, subscription seats or the router) and under which cost rule; a hard lane caps each cell's paid calls.
   Use `surface: 'agent-profile'` to search the complete profile.
   Use `profileComponents` to select one field or a group, with exact read/apply validation.
   Set `profileComponents.encoding: 'json'` when Omni includes engines that accept only text.
   The default encoding preserves GEPA's named-component search.
   For several complete profiles or other composite candidates, use Eval's existing candidate surface and execution callback.
   Scenarios can represent complete learning episodes; keep the final assessment outside all adaptation and scope selection.

Two standing rules: the model that picks the best attempt is never the model that grades it, and observation attaches to the *loop* via `RuntimeHooks`, never to the portable profile. A durable `Supervisor` replays a crashed tree from its journal after coordinator restart; committed work is reused while in-flight keyed work remains `in-doubt` until its exact prior execution is recovered.
Configure `recoverExecutor` for retained provider children when using the lower-level supervisor.
An expired run still reconciles its committed records and reaches deadline settlement.
Recovery does not grant more execution time.
The built-in nonsteering provider path in `supervise` supplies recovery for children, nested managers, and the root manager invocation.
Recovered built-in workers retain their completion checks; new retained results persist the checked verdict before their result record is committed. Historical results without a verdict remain unchecked.
Live descendants regain their original reservations before the parent resumes, without waiting for their terminal results.
Recovery uses original durable inputs and exact provider references; missing proof leaves the invocation unresolved.
The file run lock supports one local coordinator and generation-fenced durable writes.
Shared-SQL ownership remains the cross-host lease path.

(The original one-sentence compressed form of this spine is preserved in [design.md](./design.md).)

Two substrates implement the same recursive-atom over the one `Executor` port and share `defaultSelectWinner`: a deliberate pair, **do not invent a third**.
The reactive `Supervisor`/`Scope` plus personify combinators drive dynamic agent trees; the round-synchronous `runAgentRounds` kernel is one leaf backend.
`inlineSandboxClient` adapts any non-box `Executor` into a `SandboxClient` for `runAgentRounds`, and `settledToIteration` bridges reactive `Settled` results into the kernel's `Iteration`.
It is separate from `runToolLoop` and `streamToolLoop` in `/tool-loop`, which run one chat turn and fold tool calls back into it.

## 1.5 The AgentProfile rule: author the profile, the substrate materializes it

[Write an AgentProfile](https://github.com/tangle-network/agent-sdk/blob/main/packages/agent-interface/docs/agent-profile.md) says which field each part of an agent belongs in, and what each harness does with it.
Skills remain separate resources that the harness opens when needed; do not concatenate them into the system prompt.
Package-owned skills can remain in their source repository.
Reference the skill by an immutable commit and Runtime resolves it before a worktree worker starts:

```ts
import { defineGitHubResource, type AgentProfile } from '@tangle-network/agent-interface'

const tracesSkillsRef = process.env.TRACES_SKILLS_REF
if (!tracesSkillsRef) throw new Error('TRACES_SKILLS_REF must be an immutable commit')

const profile: AgentProfile = {
  name: 'trace-reviewer',
  resources: {
    failOnError: true,
    skills: [
      defineGitHubResource('skills/inspect-agent-traces/SKILL.md', {
        repository: 'tangle-network/traces',
        ref: tracesSkillsRef,
        name: 'inspect-agent-traces',
      }),
    ],
  },
}
```

The shared materializer normalizes the fetched markdown and mounts it in the selected agent's native skill directory.
The original profile remains unchanged, and the exact mounted bytes are covered by the materialization receipt.

Provider turns carry an exact inline profile in `AgentTurnInput.profile`.
Large profile resources do not belong in bounded `providerOptions` metadata.
Runtime validates the turn before environment creation and binds its profile digest into retained admission identity. `assertProfileMaterializes(profile, harness, context)` from `/agent` or `/kernel` checks harness support without processes or I/O. Use it before admission when an adapter has no optional `validateProfile`; the provider remains authoritative for its execution capabilities and complete profile materialization.
A request-schema refusal ends the driver attempt without repeated provisioning.
A capacity refusal pauses the driver, before dispatch or on a retained reconciliation's exact-result read (`upstream_unavailable`, `provider_quota_exhausted` or HTTP 429), and never counts toward `pending-unresolved`; an owner's reconciliation resumes after the replay position its last `driver-attempt` record carries (`record.observed`).
A credential command (`acct sandbox resolve`) that exits non-zero before any dispatch ran nothing; it pauses the driver as `credential-unavailable` and never counts toward `pending-unresolved`. Other failures before dispatch are not paused this way.
A permanent unsupported credential-route refusal (`model_credential_refused`) before dispatch
ends the driver after one attempt; after admission it does not settle the execution.
A dispatch that Sandbox did not admit, because another execution owns the session or turn, was refused before it ran, and stops the driver with that refusal named, including when root-stop pausing is enabled.
Post-admission uncertainty still requires reconciliation. Repeated failures permit abandonment only after the exact native execution is confirmed `cancelled` or `not_live`; an intent without a dispatched reference or an unconfirmed stop retains its original identity. A confirmed abandonment is journaled before a new invocation starts.
Ten failures in a row over at least 5 minutes, without progress, that leave invocations pending for one cause end the driver with `stop: 'pending-unresolved'` and its `pendingCause`, journaled on the `driver-attempt` record, whether or not their abandonments were confirmed and inside the outage window too; so does an invocation that fails reconciliation the same way twice once `maxConsecutiveFailures` abandonments in a row are spent. The owner reconciles the execution before re-driving the run.
With `driverRetry.pauseRootStops`, an opted-in root pauses on that stop instead and the run stays open until a cancel.
An abort error that neither the run's signal nor the manager's own stop issued is a lost stream: it is retried under the outage window and the failure bounds, for every caller.

Author persistent agent configuration through its profile.
Use existing steering and execution controls for changes during work.
Self-verification can use instructions, skills, or supported native hooks that run checks and feed failures back.
Iteration, delegation, and audits can likewise be authored through the profile and composed with existing runtime controls.
Do not add a duplicate worker loop for behavior the maintained execution path already supports.

The sandbox substrate materializes profiles into supported harness configuration.
Author the portable profile and use the shared materializer instead of building a separate harness-specific realizer.
Supported fields, native hooks, and session reload behavior depend on the selected backend.
A missing materialization capability belongs in the owning substrate.

The supervisor authors complete worker profiles and uses existing coordination controls to revise work from observed results.
Include the instructions, skills, tools, resources, subagents, and model settings needed for each task.
A hired worker that carries hooks, MCP servers or connections is refused unless the owner of the run allowed them.
See [adaptation boundaries](./learning-flywheel.md#adaptation-boundaries) for model requests, sandbox prompts, steering acknowledgements, and session reload limits.

## 2. Decision table: "I want to ___ → use ___ → NOT ___"

This table is judgment-only: it maps an intent to the ONE primitive to reach for and the thing NOT to build. It is not an inventory: **for the full list of what exists (every export, its import path, its one-line summary) see the generated `docs/api/primitive-catalog.md`; for full signatures, the per-module `docs/api/` pages.** Each row tags its import subpath; a row is a LOCAL export of this package unless tagged with a substrate package (`agent-eval/contract`, `agent-eval/campaign`, `@tangle-network/sandbox`) or `bench`.

### "A loop" is not one thing: read this before reaching for one

A general "loop" primitive is the single most common modelling error in this repo; it has produced a `defineLoop` facade **twice** (see [`archive/loop-facade-postmortem.md`](./archive/loop-facade-postmortem.md)). "Iterate agents toward a goal" splits on **one question: is the structure FIXED (you write the shape, it's code) or DYNAMIC (a model decides the shape at runtime)?** How many agents (1 vs N) is *orthogonal*: every shape below is 1..N agents, so "two agents (proposer→verifier)" is not special, it's a 2-stage chain.

**FIXED shape → a combinator you compose:**

| You want… | Shape | Use (`/kernel`) |
|---|---|---|
| refine ONE artifact over rounds until a check passes | depth | `loopUntil` |
| try N independent attempts, keep the best | breadth | `fanout` |
| ordered stages, each feeds the next: this is what "propose → verify" is | chain | `pipeline` |
| many independent views of one artifact, then aggregate | ensemble | `panel` |
| expand only the promising branches | adaptive search | `widen` + `flatWidenGate` |

**DYNAMIC shape → this is orchestration, NOT a loop.** When an LLM decides *at runtime* what to spawn next and when to stop (decompose a messy goal, react to each result, no fixed round count), it is a reactive tree, not a loop: `Scope` + Supervisor in-process (`supervise` / `runPersonified`), or `createCoordinationTools` for a sandbox driver. Its topology is *data*, so no fixed-round "loop" grammar can describe it.

**The trap** is a single grammar (`defineLoop`, a `runXxxLoop`) spanning all of the above: there can't be one, because some are code and one is a model deciding. No new loop primitive lands without a tiny executable proof, **over real agents**, of the exact substrate join it claims to simplify.

A child can satisfy its own assignment while its parent's objective remains incomplete.
When the parent declares a `deliverable`, its finalizer's candidate must pass that check before the parent completes.
The default selects the highest-scoring child that also passes the parent's check.
Custom finalizers assemble their candidate before the check.
Set `deliverable.requireSubmission` when this manager must decide what to submit.
The manager can review a worker's output and submit it through `submit_result`.
Child validity and delivery counts remain unchanged.
A nested external child without a completion check retains its terminal harness report when no checked finalizer output exists.
Its parent's wake input labels that report `assessment: 'unassessed'` and provides the existing `observe_agent` read.
The durable settlement carries no quality verdict.
A raw report cannot satisfy a declared check, become a checked delivery, or reset checked-delivery progress.
An external director with a check must declare a `continuation` policy, and Runtime then sends it back from a rejected candidate within its existing resource limits.
The policy holds `maxBarren` and an optional `deadline`; there is no continuation count and no default.
With no `deadline` on the policy and no `budget.deadlineMs`, Runtime arms no root or worker deadline timer: only a terminal driver refusal, the check passing, cancellation, or a spent token, iteration or dollar budget ends the run.
`driverRetry.pauseRootStops: true` turns recoverable root stops into waits that alarm: `no-progress`, `max-attempts`, `repeated-failure`, `pending-unresolved` and `budget-exhausted` each journal one `paused` row with `replacesStop`, `streak` and `resumeAt`, and the root waits 5 minutes, doubling per stop-pause in a row up to 60 and never past a declared deadline, before its next drive.
Progress resets that streak; a root steer ends any pause at once, a budget pause included, and a pool waiting for a refund can pause again while the steer stays queued for the next turn. A cancel settles the run.
If even a full refund of all reservations would leave zero or less on a capped token or named resource balance, the root ends with `budget-exhausted`. Unknown usage of a capped named resource also closes admission. Unspent reservations that can still fund a turn remain eligible for a pause.
A terminal driver refusal still ends the run immediately without a pause or another attempt; otherwise a solve, a cancel or a declared deadline ends it, and the settle record's `continuation.stopPauses` counts the pauses.
`driverRetry` reaches every manager, but only the root reads the field, so a nested manager keeps its stops; `supervise()` refuses `driverRetry.pauseRootStops` with `driverRetry.enabled: false`.
Runtime writes the continuation note from the check's verdict: its `FAIL` lines, the items that pass, what changed, and optionally the question panel's verified findings and the bar.
The policy's `profile` owns every instruction word, and `append` may add a section but never replace one.
Successful continuations do not consume `driverRetry.maxAttempts`; that limit counts failed invocations across the driver run.
An upstream out of capacity (a quota, a rate limit, an overload), or a check that could not run, pauses the driver instead; a pause is bounded only by the deadline, the budget and cancellation.
After `maxBarren` re-entered drives in a row without progress, the driver pauses before each further continuation and re-enters: 5 minutes, doubling per further barren drive up to 60, bounded only by the deadline, the budget and cancellation, and consuming neither `driverRetry.maxAttempts` nor the streak.
Each such pause journals one `barren-pause` row against the manager (`attempt`, `streak`, `pauseMs`, `resumeAt`, `lastProgressAt`) for an operator alarm, and the re-entry tells the root its last turns delivered nothing and to wait on long work of its own inside the turn.
Progress is a delivery or a rise in the check's best composite, and it resets the streak and the pause; a barren streak never ends a run.
A progress `stopRule` that fired ends it too, and the settle record's `continuation.closedBy` is `stop-rule`.
A manager with a check is never served `stop`: it ends through `submit_result` or a bound, and a profile that grants it `stop` is refused before any compute.
A run settles on a terminal condition: a terminal driver refusal, a deadline the caller set, a cancel, an exhausted budget, or a result the check accepts.
Each has its own no-winner reason: a passed `budget.deadlineMs` is `deadline`, a spent pool is `budget-exhausted`, and a cancel is `aborted` or `cancelled`.
The driver loop reads the abort before the failure: a drive the deadline cut ends `deadline`, and a cancelled one ends `aborted`, never `terminal-error`.
A turn that ends, a lost stream, a blocked tool and a dead supervisor are boundaries the root is re-entered across, by `resume` for a dead supervisor.
A supervisor that resumes a run an earlier process drove journals one `root-reentered` record naming the root's workers that were open and those it re-placed (`ResumedWork.reentered`, the one source for both), and enters the root's first drive as `run-reentered` with that list. A drive counts toward `maxBarren` only if it began after the root's harness reported a model event in the new process (`DriveHarness` `onModelEvent`), so a root that speaks and then stays barren for `maxBarren` drives is still paused; a harness that never reports one is never paused for a barren streak on that run.
A thrown parent check reports a validation error through the existing driver failure record; a `CheckUnavailableError` pauses instead.

**Executor roles.** `runGraph` is the team executor: every multi-agent topology, rooted or a flow, runs through it. `supervise()` is its substrate (one profile-authored manager over a conserved pool) and the front door for a single supervisor. Hand-wiring `createSupervisor().run` is the anti-pattern listed below. `runAgentRounds` runs one agent's sessions and is not a team executor.

| I want to… | Use (import) | Do NOT build |
|---|---|---|
| Run one product chat turn with streamed events, ordered persistence hooks, and stable execution/turn identity | `handleChatTurn(...)` + `deriveExecutionId(...)`: `/durable`; pass the derived id as both `executionId` and `turnId` on initial dispatch | importing the broad package entry from an edge worker, treating `executionId` alone as dispatch idempotency, or rebuilding framing and persistence ordering in the product |
| Run a profile-authored supervisor toward a goal | `supervise(profile, task, { budget, backend? })`: `/kernel` — the profile supplies the standing prompt and capability grants; Runtime adds no default supervisor policy | hand-wiring `createSupervisor().run` + `blobs`/`perWorker`/`journal`/`executors`; reaching for lower-level calls before you need a specific counterparty |
| Bound how many agents of a tree, or of several trees in one process, work at once | `supervise(..., { workerSlots: n })` or one `createWorkerSlots(n)` allocator passed as `workerSlots` to each run: `/kernel` — a spawn past the bound keeps its budget slice and waits in a queue (deepest first, then oldest) instead of being refused; a manager lends its slot to its first running child, so nested waits cannot deadlock. The bound counts working agents, not live managers. | a fail-closed live-worker cap, per-depth reserved slots, a lab-side launcher that retries refused spawns, or a second counter per nested manager |
| Bound how many worker environments are open at once across a nested team | `supervise(..., { environmentPlaces: n })`, or a `createEnvironmentPlaces(n)` allocator whose `open`, `waiting` and `waitsFor` a host reads: `/kernel` — a manager that waits for its workers checkpoints, gives its environment back and continues in a new one, so a team of any depth finishes with one. A place is free only once the provider confirms the environment gone, across a restart too. The root's own environment is not counted. A manager needs a provider that creates from a checkpoint. | counting `workerSlots` as environments (a waiting manager keeps its own past that bound), a launcher that retries refused spawns, or freeing a place when a delete was only requested |
| Let queued work wait for its first machine for as long as the provider has no room | `backend: { backend: 'provider', provider, firstPlacementWait: 'until-placed' }` in a run without a deadline: `/kernel` — only a refusal for room, or a create without an answer after one, only before the first environment, under the same create key, with pauses up to 5 minutes | raising `capacityRetryWindowMs`, which also widens the wait of every read and rate limit |
| Keep recursive managers able to infer while children hold their slices | `supervise(..., { reservationPolicy: { ownerShare: 0.2 } })`: `/kernel` — each manager keeps that share of its own budget for its own inference: its turns spend that share first, and its children may reserve the rest. Child ceilings and conservation remain unchanged. | a lab-side reservation waiver or changing immutable child budgets after registration |
| Score a supervised sandbox worker by an executable check **against its live box** | `supervise(..., { backend: { backend: 'sandbox', sandboxClient, validator } })`: `/kernel` — the leaf forwards it to the composed `runAgentRounds`, which calls `validate(output, ctx)` with `ctx.box` still alive, and the verdict lands on the worker's settle | a post-settle hook (the box is destroyed by then), a second scoring loop beside `depthStrategy`, or pairing `validator` with `steering` (refused: a steerable session composes no loop to score) |
| Continue an external-harness director until its completion check passes | `supervise(..., { deliverable, continuation: { deadline?, maxBarren, profile, failures, panel, bar, session? } })`: `/kernel` — required with a check; Runtime writes the note from the check's verdict and the profile's words, reuses the same coordination server and live children, and the same harness session only where the backend proves it (see "A re-entered director is told the run"). `session: 'fresh'` instead starts a new harness session on every re-entry, in the same environment with its files, whose only input is the full re-entry task; `'native'` is the default. Successful turns do not consume failure retries. After `maxBarren` barren turns in a row, each further continuation waits a `barren-pause` first. The settle record's `continuation.continuations` records every note with the check's verdict before and after it. | a second `supervise()` call, a caller-side continuation loop, a note written by the product in place of Runtime's, a prompt-owned round counter or nonce, a continuation count, or treating a completed turn as a completed task |
| Run a multi-agent research configuration (solo, tree, swarm, peers, Stateless Language Agents) as one reviewable, digest-pinned value | `compileSearchSpec(spec, inputs)` with a `SearchSpec` or one of the `searchPresets` (solo, tree, swarm, peers, sla): `/kernel` — seven axes (state, context, select, workers, comms, evaluate, stop) compile onto exactly one existing call, `supervise` or `runGraph`, through options those calls already take; unknown and contradictory axes are refused before compute, and the compiled root records `searchSpecDigest(spec)` as `execution.correlation.searchSpecDigest`, which its registration (the root `spawned` record) and settle record (`execution`) carry. See [`design/search-spec.md`](./design/search-spec.md). | a product-side expansion of topology keys into profiles and options, a preset as a code path, a second runner, or a spec field the compiled call never reads |
| Load an authored YAML/JSON graph | `loadGraphFile(path, { params, trigger, seat, resolveSeat, needs })`, then `graphFromStored(loaded.graph)`: `/kernel`. The host injects Bridge inventory and the Interface seat parser; one global seat override applies to every node. `check` uses existing RouteWhen data or an independent command. `on` stays deployment metadata outside the graph digest. See [stored graph files](./stored-graphs.md). | a product YAML parser, private harness detector, worker-authored success receipt, or copied model catalog |
| Run a static root, workers, and analysts as reviewable `AgentProfile` nodes with versioned edge directives | `runGraph(graph, options)`: `/kernel` | a second graph executor, prompt-only roles, or pretending a static graph can discover new nodes while running |
| Run a fixed pipeline, a conditional route, a bounded repair loop, a stop rule or a human gate | `runGraph` with `entry` and `routes` edges: `/kernel` — `entry: [{ node, task }]` makes a flow graph: Runtime spawns every entry at once and, on each usable settle of a node, fires the first of its `routes` edges whose `when` holds (`{ pointer, equals \| in \| exists }` over JSON scalars, or `all`); the target's task is `{ from: { node, result }, evidence }`, and a spawn of a node that already settled in this flow (a back edge) names that node's latest settled worker as `successorOf`. `{ stop: reason }` ends the run with no winner `'stopped'` and `GraphResult.stopped`; `{ finish: reason }` makes the settle part of the output `{ [node]: latest usable result }`, which `deliverable` judges. `maxTraversals` bounds a repair loop and `continuity: 'resume'` continues the target's session. A fork (`to: [a, b, …]`) spawns every listed node in one traversal, each under key `route:<edge>#<traversal>:<node>`; a join (`from: [a, b, …]`, no `when`, the only routes edge leaving each member) fires once every member has settled usably since it last fired, and the target's task is `{ from: { nodes: <members in declared order> }, evidence }` with each member's latest result in `evidence`, so it does not depend on which member settled last and a resumed run derives the same task. A route into a node that still runs throws `GraphRouteError` with reason `target-live`. A maps edge's `graph` item and a `run_graph` subtask may be flow graphs (`entry` on the topology): inside a maps item every `{ item: true }` entry task becomes the item, and a down settle ends that item only, so `onItemFailure` decides the join. No node is a root and no model call is placed for the order; refusals (an uncapped routes cycle, an unreachable node, a default edge that is not last, …) come before compute, and a settle no edge matches throws `GraphRouteError` with reason `unrouted`. A human gate is `gates: [{ id, question, choices }]` (two or more choices, an id no node uses): a routes edge into it awaits `RunGraphOptions.decideGate({ gate, visit, question, choices, evidence })` while the process holds the run, with the reaching edge's evidence and its source's result; one edge per choice leaves it with `when: { pointer: '/choice', equals: <choice> }`. `{ kind: 'choose', choice, by }` routes on that edge (a `finish` outputs `{ [gate]: { choice, by } }`); `{ kind: 'stop', reason, by }` ends the run like a `stop` edge, with `stopped.edge` `gate:<id>`. Each decision is one `routes` ledger row `gate:<id>` (traversal = visit) carrying `gate: { by, choice \| stop }`, plus its journal twin; a journaled visit is replayed, never re-asked. The wait counts against the run's deadline: an undecided gate at the deadline ends the run as a down node does, with no decision row. `decideGate` is required with gates, and gates are refused in a maps item's graph and a `run_graph` subtask | a root brain that parses wake lines, an offline root, or a model root for a fixed order, or a held process waiting days on a human (a Platform workflow `wait.*` / `decision` action) |
| Compute a content-addressed result once across runs and processes (transcribe an episode, extract a dataset, run a model over a fixed input) and replay it afterwards, with lineage from any input digest | `openDerivationLedger({ store, objects?, leaseMs?, retry? })` over `createSqliteDerivationStore(db)` or `createPostgresDerivationStore(db, { listen })`, then `ledger.derive({ transform, inputs, params }, run)`: `/durable`, or `/derive` for the ledger alone (it loads only Node's own modules and also exports `SqlAdapter`). The key is a `contentAddress` over the transform's code digest, model and salt, the inputs' digests with their roles, and the params; one holder computes a key under a fence and publishes by compare-and-set, so a holder paused past its lease cannot publish. `input` failures stay sticky, `transient` ones retry and never stick. Bulk outputs go to the object store; `ledger.lineage` answers readers, producers and closures. A stored graph node opts in with `derive: {}` and `RunGraphOptions.derivations`. See [durability](durability.md#content-addressed-derivations) | a cache keyed by file path or run id, a lock file or `SELECT … FOR UPDATE` around a computation, a second hashing helper, or a product table that records which inputs a result read |
| Run a graph as an operator-owned durable run (lock, `result.json`, observer journal, resume after a restart) | `superviseGraphPursuit(graph, { pursuitId, runDir, runId, ... })`: `/durable` — the graph twin of `supervisePursuit`: the same run-directory records over `runGraph`'s own path; `result.json` holds the graph's supervised result and the edge ledger stays the journal's `edge` events | a caller-side lock, settle file or restart loop around `runGraph({ runDir })` |
| Fan a graph out over a list known only at run time (N ideas → N deliveries, n² pairwise judgments) and join the results | a `maps` edge in `runGraph`'s `AgentGraph` (or a `run_graph` graph): `{ kind: 'maps', from, pointer, to \| graph, join, directive, maxItems, concurrency, onItemFailure, itemBudget? }` — when `from` settles, the runtime runs one item per element of the array at `pointer`, at most `concurrency` at a time, through the same admission and pinning a spawn takes, then the `join` node with ordered `{ results, failures }`. The driver spends no turn on it. `concurrency` throttles; over-`maxItems` lists, non-arrays and unsatisfiable concurrency are refused with a ledger row; `'all-or-refuse'` or `'settled-subset'` decides the join after a failed item | a driver calling `spawn_worker` once per item, a `Promise.all` over `runGraph` calls (a second pool), or a static `parallel` stage padded to the longest list |
| Let a director run a graph as ONE subtask instead of one worker | grant `agent_runtime_coordination_run_graph` and call `run_graph({ graph, deliverable, budget? })` (or `graphDigest` with `SuperviseOptions.graphRegistry`): `/kernel` — the graph's root node runs as a nested manager inside one reservation from the caller's pool, each node runs its pinned profile plus its edge directive, the subtask settles with `{ deliverable, edges }`, and its edge events land in the run journal with `graph` naming the graph's root node. Checks and graders stay the run's, never nodes | `runGraph` from inside a tool handler (a second conserved pool), or a graph spawned as plain `spawn_worker` children with no pinning or ledger |
| Drive a graph's ROOT with a persona loop that makes its own model calls | `runGraph(graph, { brain })`: `/kernel` — `brain: ToolLoopChat` is caller data for a router-brained root; node pinning, directive delivery, the edge ledger, and the journal twin stay the same shipped path, and the root profile keeps prompt control (`systemPrompt`/`instructions` still apply). Model selection, provider-identity validation, and usage reporting move to the caller with the brain | routing a production run through the `/testing` entry, a bespoke driver loop beside the graph, a brain that only orders fixed stages (that is a flow graph: `entry` and `routes` edges), or pairing `brain` with `driverBackend` / an external-harness root / `entry` (all refused: two answers to who makes the root's calls) |
| Run a profile through a topology shape over the keystone Supervisor, end-to-end | `runPersonified({ persona, shape, task, budget })`: `/kernel` | a hand-rolled `createSupervisor().run` + seam-wiring helper |
| Address a supervisor run's durable state on disk, or steer a live worker from another process | `supervisorRunsRoot(root)` / `supervisorRunDir(root, id)` / `writeWorkerSteer(root, runId, workerId, { operationId, message, ... })` / `readWorkerSteerAcknowledgement(eventDir, operationId)`: `/kernel` — one caller-owned operation id admits one canonical request; an identical retry replays it, changed content conflicts, and the runtime records one delivery acknowledgement. Delivery does not establish model consumption or behavioral effect. `readWorkerSteerRequests(...)` lists admitted work. The `<root>/.agent/supervisor/<id>` path remains the contract `traces analyze --supervisor-run-dir` reads. | inventing a run-dir layout, joining `.agent/supervisor` by hand, retrying a steer under a new operation id, or treating a queued request as delivered before its acknowledgement |
| Cancel one worker from another process and read the acknowledged effect | `cancelWorker(eventDir, worker, operationId)` / `readWorkerCancellation(eventDir, operationId)`: `/kernel` — retry-safe by `operationId` lookup; the owning manager applies the abort to exactly that worker's subtree and records `cancel_requested` → `cancelled` / `not_live` (reusing `RetainedRunEffect`), with the `terminated` set naming every node proven dead since the abort was issued. An exact node id is addressable at ANY depth (the manager that parents it owns it); a label or profile name is resolved by the root manager against its own children. Run end expires every open request: `not_live` when it was never applied, `unknown` when the abort went out but the settle was not observed | writing an unread cancel file and calling it done, minting a second four-state cancellation vocabulary, killing the worker's process from outside, giving two managers one request to race on, or treating a missing worker as a successful cancel |
| Cancel a WHOLE supervisor run from another process and read the acknowledged effect | `cancelRun(eventDir, operationId, { operator, reason })` / `readRunCancellation(eventDir, operationId)`: `/kernel` — the root manager uses the run's existing cascade controller. The run observes filesystem notifications through descendant drain, regardless of director type. Router managers also check at turn boundaries. Every external manager checks durable cancellation before each attempt, including nested retries. A new request must name its `operator`; a replay of a request written before that rule is answered as before. Explicit cancellation produces `reason: 'cancelled'` with its source, operation ID and operator. The first abort cause wins. `deadlineMs` sets an observation target; acknowledgements report `appliedAfterMs` and `deadlineExceeded`. The observer always cascades eagerly. Its shared 100 ms fallback scan covers missed filesystem notifications. Acknowledgements name the actual applying path. Scheduler delays can exceed the target; it does not guarantee remote cleanup. `supervise()` records `cancelled` for confirmed termination, `unknown` with affected node IDs for unconfirmed teardown, or `not_live` when it settled independently. Retained child deliveries remain in the journal. | an unread cancel file, a separate cancellation execution path, deleting delivered evidence, or treating a queued request as a cancelled run |
| Wait for wall-clock time, a human, or an external event without holding a process or a box | a Platform workflow `wait.*` action (Agent Dev Container `products/platform`): Platform's run, suspension, timer and outbox stores own the sleep and wake the run. Runtime keeps no timers: a manager that ends its turn with work open is woken in-process by its own children's settlements (`wake`). | a sleeping node in the supervise tree, a timer or poll loop in the supervisor process, or a second scheduler beside Platform's |
| Loop a worker over one evolving artifact, K rounds, stop-when-good | `loopUntil(seed, spec)` as the `shape`: `/kernel` | a `while(!done){runWorker();decide()}` hand-loop or "multi-attempt refine driver" |
| Run a worker agent under test conversing with a **simulated-user persona**, K rounds, worker-only metered | `runPersonaConversation({ worker, persona, backendFor, systemPromptOf })`: root `.` (also `/kernel`) | a hand-rolled per-agent `dispatchWithSurface` bridge / eval-dispatch loop |
| Run **two `AgentProfile`s head-to-head** with a separate resumable session for each actor | `runConversation(...)` from root `.` | a hand-rolled two-agent turn loop |
| Drop a persona⟷agent conversation into an eval matrix as its dispatch | `runPersonaDispatch` → `runProfileMatrix({ dispatch })`: root `.` / `agent-eval/campaign` | a per-agent custom dispatch bridge |
| Best-of-N / parallel-research / map-reduce at equal compute | `fanout(items, opts)`: `/kernel` | `Promise.all` over N calls + manual argmax/merge (bypasses the budget pool → breaks equal-k) |
| Produce-then-gate with a real checker | `verify(spec)`: `/kernel` | "generate, then self-check with the same model, ship if ok" (collapses selector+judge) |
| Judge a run's artifact with a check the run cannot reach or influence | `runIsolatedCheck({ workspaceRoot, tree, command, maxInputBytes, maxInputEntries, box: { client, builderAccounts, environment, resources } })`: `/kernel` — a fresh isolated Sandbox box, with blocked egress and no injected secrets, on an account the run holds no key to; refused before any box exists when the check key's account is one the run holds a key to; optional input byte and entry limits; an explicit `resources.memoryMB` is checked against the API-reported grant before upload; `result.box.inputDigest` names the bytes judged | running the check in the run's own box or tree, on any key of the run's account (every key of an account reaches every box of it), or reading a verdict file the run could write |
| Compare protected local commands by workload-tree CPU under an existing delegated Linux placement | `measurePairedCommands(...)`: `/kernel` composes `runIsolatedCheck`, one sequential CPU session, fixed-case identity/ABBA cycles and Eval Student-t intervals; retains unsuccessful calls, counter endpoints and unknown precision. The caller owns domain correctness, fixed design, placement and registered comparator. | wall clocks inside candidate code, parent-wide CPU, independent consumer measurement loops, dropped outliers or treating engineering controls as proof of statistical coverage |
| Multi-judge review / rubric quorum over one artifact | `panel(spec)`: `/kernel` | a judge ensemble that feeds one judge's score into another |
| Fixed sequential chain (plan→implement→…) | `pipeline(stages)`: `/kernel` | hand-chained `await`s passing outputs along |
| Adaptive tree search / progressive widening | `widen(spec)` + `flatWidenGate()`: `/kernel` | a best-first/MCTS that reads child *scores* to expand (selector=judge); keep `flatWidenGate()` until your gate is proven |
| Define the profile record for a personified run | `definePersona(input)`: `/kernel`; its root must carry a complete exact `AgentProfile`, which Runtime parses and freezes at definition time | a "profile-seam" / agent-config wrapper carrying model+prompt+tools+role |
| Make a worker self-verify / iterate / audit | a **hook / process / skill on its authored `AgentProfile`**: §1.5 | a per-round judge, a `while(!done)` loop, or a bash hill-climb (it's a profile lever) |
| Run an authored profile with Claude Code, Codex, OpenCode, or another supported harness | author the `AgentProfile` with `@tangle-network/agent-interface`; `@tangle-network/sandbox` materializes it for the selected harness | a harness-specific profile or config writer |
| Have the supervisor design its workers | author a **full `AgentProfile`** per sub-task (prompt+skills+tools+mcp+hooks+subagents): `/kernel` | author a bare `systemPrompt` string (a worker can't act on levers it has no levers for) |
| Write a custom driver Agent and run it directly | `createSupervisor().run(root, task, opts)`: `/kernel` | a bespoke orchestrator that spawns sub-agents and tallies cost (equal-compute claim breaks there) |
| Run depth-vs-breadth (or a custom strategy) over a stateful tool domain | `runAgentic({ surface, task, mode\|strategy, budget })`: `/kernel` | a hand-rolled `Supervisor.run` + journal/registry, or a depth/breadth loop |
| Author a new topology/strategy compactly | `defineStrategy(name, body)` using `ctx.shot()`+`ctx.critique()`: `/kernel` | a 70-line driver with `scope.spawn`/`scope.next` ceremony, or trusting a body-returned score |
| Compare strategies + get a significance report on a domain | `runBenchmark({ environment, tasks, worker, strategies })`: `/kernel` | your own strategy-comparison loop / paired-bootstrap / Pareto math |
| Add a stateful tool-using domain | implement `AgenticSurface` (5 hooks: open/tools/call/score/close): `/kernel` | a bespoke per-benchmark agent runner / tool-loop harness |
| Run a sandbox coding rollout, round-synchronous (fresh box per round) | `runAgentRounds(options)`: `/kernel` | a `new Sandbox()`+acquire+stream+parse+delete loop, or a 2nd winner-selector |
| Bind a per-turn sandbox SDK option to a whole run — a session credential (`backend.model.authMode` + `authFiles`), a per-turn `timeoutMs`, platform `context` | `ExecCtx.promptOptions` (SDK `PromptOptions` minus `sessionId`/`signal`): `/kernel` — forwarded verbatim into EVERY `streamPrompt` of every iteration, every lineage turn, and every turn of a steerable worker (the same object reaches the steerable seam as `loopCtx.promptOptions`); one reader validates it before any box exists, removes the kernel-owned `sessionId`+`signal`, and the kernel applies its own last | writing credentials into the profile or the create options to reach one turn, a per-call options builder beside the kernel, a caller-chosen `sessionId` (every fanout iteration would share one server session), or passing a non-object (it fails loud rather than dropping the credential) |
| Run **agent-eval fixture folders** through Runtime `runAgentRounds` | agent-eval fixture loading/planning, then `loopCampaignDispatch(...)`: `/kernel`; it starts the Runtime cell inside Eval's paid-call lifecycle | a one-off `runCampaign` dispatch, or attaching a completed `LoopResult` after paid work already ran |
| Run a **recursive `supervise()` tree** through an agent-eval profile matrix | `superviseDispatch({ toTask, toSuperviseOptions, ... })`: `/kernel`; it admits the tree through Eval before Runtime spends, then records its receipt only when Runtime proves one model. Mixed or unknown trees fail instead of being relabelled. | a Lab receipt mapper, a second scheduler, or attaching a completed `SupervisedResult` after paid work already ran |
| Run + **resume** ONE persistent box across turns | `openSandboxRun(client, opts, deliverable)`: `/kernel` | a per-domain `new Sandbox`+`box.fs.read`+delete copy |
| Give one retained environment an explicit model send budget | Set `environment.providerOptions.modelSendBudget` on `startRetainedRun(...)` in `/kernel`. Keep the same creation key and terms on replay. Runtime checks provider support and matches the environment’s authorization digest before dispatch. | sharing a fixed authorization across independently created workers or assuming a supervisor token limit enforces a per-send cap |
| Start a retry-safe detached run, or dispatch the first turn of an accepted portable transfer | `startRetainedRun(...)`: `/kernel`; ordinary starts create an environment. For a transfer, supply the exact `turn.contextTransfer` and matching `contextTransferReceipt`; Runtime attaches through `provider.get(receipt.environmentId, { contextTransfer })`, requires `contextTransfer.attach`, and binds the accepted environment, session, execution and run without creating or destroying that destination. The provider owns authoritative receipt lookup and accepted model resolution. `startRetainedRunInEnvironment(...)` starts an ordinary fresh harness chat after verifying retained ownership; only `continueNative(...)` claims same-chat continuity. Both paths persist exact coordinates before and after dispatch. A missing or inconsistent reply may hide live work. Recover from the environment admission before considering a new dispatch. | allocating a replacement after a transfer, accepting a request without its receipt, dropping the request or receipt during recovery, using a product turn ID as a provider run ID, or appending to an unverified native session |
| Run **ONE agent turn** on any substrate: box (`streamPrompt`), cli-bridge/router `Executor`, or in-process chat backend: as ONE normalized `RuntimeStreamEvent` stream with a guaranteed terminal result+usage event; opt into in-stream `tool_call`/`tool_result` with `preserveToolParts`, or tap the raw sandbox events with `onRawEvent` | `streamAgentTurn(backend, prompt, { signal, timeoutMs, preserveToolParts?, onRawEvent? })` + `collectAgentTurn(stream)`: `/kernel` | a per-provider stream→event mapper zoo, a hand-faked box around a non-box executor, or raw fetch leaking through the turn abstraction |
| Stop a running worker and know whether the BACKEND accepted it | `scope.cancel(nodeId, { operationId })` / `Executor.cancel`: `/kernel` — the answer carries `status` (`accepted \| rejected \| already-terminal \| unknown`) plus the run `effect`, and a local abort never reads as acceptance | `Executor.teardown` (it releases local resources and proves nothing about remote compute or billing), or treating an aborted iterator as a cancelled provider run |
| Show the provider's OWN subagents (a runner's child tasks) as a tree | the canonical `child-task` events `streamAgentTurn` publishes — the Agent Interface child-task event verbatim, carrying the provider's own child and update identity, deduped per turn: `/kernel` | inferring children from tool names, transcript text, or array position, or minting Runtime node ids for tasks Runtime did not spawn |
| Render a RUNNING executor's live output (harness text, reasoning, tool calls and results) | the `text_delta` / `reasoning_delta` / `tool_call` / `tool_result` events `streamAgentTurn` already yields; an executor publishes them as `UsageEvent` `{ kind: 'progress' }` carrying an `ExecutorProgressEvent`: `/kernel` | reading CLI Bridge trace files, re-parsing box events in the client, or polling `Executor.progress()` for output |
| Bound what one completion may bill — visible answer, hidden reasoning, or both together | the completion ceilings on `AgentProfile.model` (visible, reasoning, total; Agent Interface `agent-profile.ts`), lowered per path by `createExecutor` and refused with a `ConfigError` before transport when the selected path cannot enforce one | a `model.metadata` token field (removed: providers disagree on what it bounds), or clamping a ceiling down to what a backend happens to accept |
| Use an exact profile and Runtime executor where `runAgentTaskStream` or a conversation expects an `AgentExecutionBackend` | `createProfileExecutionBackend({ profile, executor: createExecutor(config) })`: root `.`; the adapter preserves conversation authorization, recursion-depth, and trace headers | a provider-specific backend constructor or an adapter that reads a second model/prompt configuration |
| Pick the **execution transport a driven loop runs on** (`sandbox` box / cli-bridge / router) from a product flag | `resolveSandboxClient({ backend })`: `/kernel` | a per-product `if (backend === 'router') …` branch re-wiring `createExecutor` + `inlineSandboxClient` |
| Adapt an exact `AgentProfile` to agent-eval's `ChatClient` without moving credentials or execution policy into Eval | `profileChatClient({ profile, executor, context })`: `/kernel` | a provider fetch configured separately from the profile, or request fields that override the profile's model policy |
| Pick / register a leaf backend, or bring your own agent | `createExecutor({ backend })` / `createExecutorRegistry()` / implement `Executor`: `/kernel` | a per-vendor adapter or closed `inline\|sandbox\|cli` switch (won't report through the `UsageEvent` channel) |
| Run workers on a Tangle box — or any provider's boxes — through the `AgentEnvironmentProvider` contract (`createTangleProvider` in production), carrying a caller-owned session credential (`backend.model.authMode` + `authFiles`), a per-turn `timeoutMs`, or platform `context` on every turn | `createExecutor({ backend: 'provider', provider })`: `/kernel` — Runtime depends on no provider package, so any object satisfying the contract composes the same way. Provider graphs opt into `outputFormat: 'json'`: exact final-assistant JSON is application data, while native events, usage and capture stay in durable execution evidence. Direct provider executors keep the envelope by default. JSON requires Runtime evidence retention and a native terminal receipt; steering is refused before creation. Create fields ride the neutral create input through `ProviderSeam.defaults`; per-turn configuration rides `ProviderSeam.promptOptions` — the same field and the same name the sandbox path spells `ExecCtx.promptOptions` — merged UNDER every streamed turn on the plain and the steerable provider path alike, with the mapped turn's own field winning and the runtime's abort signal applied last. `ProviderSeam.validator` scores the worker while the environment is STILL ALIVE, so the check can read files or run commands in the environment it grades. `create` resolving is the provider's readiness promise; this seam adds no wait of its own. Worked offline wiring: [`examples/provider-executor`](../examples/provider-executor/) | wrapping the `SandboxClient` to reach a create field (the wrapper is invisible to every record the run produces), writing a session credential into the `AgentProfile`, a turn-level model override (refused: the materialization record names the profile's model), or a second readiness poll around a provider that already promises a ready environment |
| Run many cheap workers of one tree in a few boxes instead of one box each | `createExecutor({ backend: 'provider', provider, shared: sharedBoxPlacement({ client, box, workersPerBox }) })` or the same `shared` on `supervise(..., { backend })`: `/kernel` — each accepted opencode worker is its own process with its own directory, HOME, materialized profile and transcript in a pooled box; `sharedBoxRefusal(profile)` keeps a dedicated box for managers, repository or credential-bearing profiles, tool grants, MCP, hooks and replaced system prompts. Each worker of a supervised node sends `x-tangle-client: agent-runtime-node/<nodeId>`, so the box key's router `by_client` rows price each worker. Call `close()` when the run settles | sidecar sessions in one box (7 of 8 concurrent sessions read another session's instructions), raising `workersPerBox` past what the box's 512-task pids limit holds, or a lab-side pool that the run records cannot see |
| Carry one portable model identity across direct and CLI Bridge execution | Set `model.provider` and use either a bare `model.default` or one qualified by that exact provider. Runtime removes only the matching provider prefix at a direct provider boundary. CLI Bridge receives the complete `runner/provider/model` route. | stripping the first path segment without checking the provider, or rewriting the model in a product client |
| Run a worker as a **conversation on a bare `/v1/chat/completions` endpoint** (no sandbox), with session continuity for `continuity: 'resume'` graphs | `chatTransportExecutor(options)` + `chatWorkerSeam({ url, sessions?, deliverable? })` + `createChatSessionStore()`: `/kernel` | a leaf-seam fake of a chat worker, a multishot transcript loop outside the kernel (no ledger, no conserved pool), or a resume that re-primes a fresh session |
| Optimize text or named components with upstream GEPA | `officialGepa({ recipe, ... })`, passed as `improve(...).method` from root `.` | a local GEPA approximation, prompt mutation loop, or silent fallback when Python is unavailable |
| Optimize one text surface with Microsoft SkillOpt | `officialSkillOpt({ trainer, optimizer, ... })`, passed as `improve(...).method` from root `.` | Runtime-owned SkillOpt search or a silent local fallback |
| Bind another Eval text optimizer to Runtime's evidence and candidate controls | `externalTextOptimizer({ name, optimizer, settings, create, ... })` from root `.`. Supply a descriptor for structured artifacts that require redaction. | copying the official wrappers' privacy or search-ledger handling |
| Propose the next version of a profile's prompt, instructions, skill or named text components in a native search | `reflectiveProfileProposer({ model, chat, pricing, frame, evidence? })` from root `.`, passed as `searchMethod({ proposer })`: one priced call per proposal under `optimizerMethod`, reading the parents, their train cells and the caller's train-only `evidence` | a proposer written in each consumer, a proposer that reads selection or test results, or an unpriced proposer call |
| Search one profile coordinate natively, with lineage and one sealed claim | `searchMethod({ proposer, maxExpansions, lanes, policy?, allocation? })`, passed as `improve(...).method` with `claim` from root `.`; every node is an exact profile, every edge its parent-to-child Interface diffs, and the ledger is the only checkpoint | a second node or lineage type in Runtime, a promotion on a selection score, or a hand-written generation loop |
| Cite a shipped search as a profiles-table promotion, or decide a closed search again | `result.promotion` from `improve()` with `searchMethod`, listed as `{ profile: result.candidate.profile, promotion }`; `decideSearchImprovement({ searchDir })` from root `.` for a closed search's directory, with no model call | rebuilding the paired decision or the sealed experiment from the ledger's cells, renaming the shipped profile (its digest then names no arm), or re-running a search to apply a new ship rule |
| Run search cells on shared boxes, dedicated environments, subscription seats or the router, under fleet bounds | `sharedBoxLane` / `dedicatedLane` / `subscriptionLane` / `routerLane` in `searchMethod({ lanes })`, with `createWorkerSlots` and `createBudgetPool` passed to the `improve()` call; throw `SearchEnvironmentFault` for an environment fault; key remote work by `ctx.search.runId` | a per-caller rerun loop, a spend guard beside the ledger, or a cell that retries its own faults |
| Improve one profile coordinate | `improve(profile, { surface, executionRef, method, trainScenarios, selectionScenarios, testScenarios, judges, agent, costCeiling })` from root `.`; `executionRef` binds saved work to executable behavior, `agent` receives the exact complete candidate profile, and the total-cost option limits the whole run | an implicit per-surface optimizer, a method that sees final-test cases, an unmeasured profile mutation, or separate optimizer and final-test spend limits |
| Train model weights and return a receipted candidate | `improve(profile, { mode: 'training', ... })` or `createProfileImprovementHarness(...).train(...)` from root `.`; use `createCommandProfileTrainer` for a pinned local command, or provide a managed trainer and verified serving port | a second optimizer, Runtime-owned GPU deployment, rewritten Eval transcripts, or treating a trained checkpoint as a promotion verdict |
| Inspect observed optimizer package, model, usage, cost, and resumed-run evidence before proposing a change | `createOptimizationActivationReceipt(result)` from `/intelligence` | reconstructing optimizer evidence from logs or trusting caller-authored metadata |
| Compare complete optimization methods directly | `compareOptimizationMethods(...)` from `agent-eval/campaign` | comparing one method's training score to another method's final score |
| Improve repository code | `improve({ surface: 'code', code, scenarios, judge, agent, budget })` from root `.` | passing code through a text optimizer or managing candidate worktrees in product code |
| Decide ship/hold on a candidate (campaign context) | `defaultProductionGate({ holdoutScenarios, deltaThreshold })`; compose with `heldOutGate` / `composeGate`: `agent-eval/contract` | a raw `h1>h0` point comparison on the training set |
| Decide ship/hold between two strategies from a **`BenchmarkReport`** (per-task cells) | Eval's `decidePairedPromotion` or `heldoutSignificance` over the paired per-task cells | comparing two strategies' mean scores directly; re-deriving the bootstrap |
| Search for a better strategy and claim once on sealed tasks | `runStrategyEvolution({ environment, train, selection, test, claim, executionRef, worker, author, root?, policy?, allocation? })`: `/kernel`; Eval's search kernel with `beam` and `asha` by default, one node per strategy source, the ledger as the only checkpoint and the report as its projection | a generation loop with its own checkpoint or archive, a champion picked on the tasks the author saw, or a promotion on a selection score |
| Add or run a benchmark from the CLI/harness | `ADAPTERS` / `resolveAdapter(key)`, run via `bench/src/gate-cli.mts` | a per-script `switch(bench)` or a local benchmark-factory map |
| Wire a new benchmark | create a `RuntimeBenchmark` with `runtimeBenchmark` in `bench`, then pass it to `runGate` or `runBenchmarks` | a bespoke per-benchmark run script with its own scoring |
| Measure a topology on a benchmark at equal compute | `runGate(cfg)` (or `runAgentic`/`runBenchmark`): equal-k holds via the conserved budget pool: `bench`/`/kernel` | a batch-blind/batch-oracle/compare zoo, your own usage capture, or equal-k bookkeeping |
| Observe a run's full cost/time | `createWaterfallCollector()` → `anytimeReport()`: `/kernel` | a per-step cost/token tally by inspecting events yourself (drifts from billed totals) |
| Meter **one `openSandboxRun` cell's token/cost usage** (the metering seam for bench cells) | `sumSandboxUsage(events)`: `/kernel` (folds a `SandboxUsageLedger` over the run's events: the canonical usage events via `extractLlmCallEvent`, plus the harness-native usage decoders via `decodeHarnessUsage(event, harness)` — codex reports a turn's tokens only inside its own `turn.completed` raw event, and counts its reasoning tokens inside that record's output total; a canonical usage event for the same turn wins, so the turn is charged once. Never throws: an unreadable receipt reports `tokensKnown:false` plus the reason) | a per-bench usage tally re-parsing raw sandbox events (misses usage → integrity-guard rejects the cell); a second per-harness usage reader, or adding a harness's reasoning count to its output count |
| Read what a run cost the PLATFORM, not just the model | `Spend.boxMinutes` + `Spend.boxMinutesProvenance` on any sandbox-executor result: `/kernel` — box wall time from acquire to an acknowledged delete, carried with `'observed' | 'estimated' | 'uncaptured'` so a derived number never reads as a platform receipt. Absent on work that ran no box; absent, never `0`, when a box ran unmeasured. `Spend.usd` now carries the SDK's own per-prompt `costUsd` off the terminal event, with `usdKnown: true` only when the platform reported a number | deriving box minutes yourself from a placement journal's timestamps; reading a subscription-seat run's `$0` as its full cost; budgeting against box minutes (the pool does not reserve an estimate — see `budget.ts`) |
| Meter **one cli-bridge turn** (any harness) | already metered by the bridge executor: `/kernel` — a turn's usage frames are read first, and a turn whose stream carried none is credited from the SAME turn's materialization receipt, where cli-bridge publishes what its scoped-loopback endpoint counted (`inference.observation.usage`, with the prompt-cache split). The frames WIN, so a turn reporting both is charged once; a receipt that names no prompt or completion total leaves the turn `tokensKnown:false` and puts the reason on the artifact's `tokensUnknownReason` | a per-harness bridge usage decoder in the runtime (the bridge already normalizes at the source — a second reader would decode the same fact twice), or reading an opencode turn's missing usage frame as a free turn |
| Meter **one box turn** through the headline entrypoints (`runAgentTask`, `runAgentTaskStream`, `handleChatTurn`, `collectAgentTurn`) | already metered by the same `SandboxUsageLedger` inside the box turn: `/kernel` | a per-consumer usage tally over `mapSandboxEvent` output (sees only the canonical events, so a codex box reports zero) |
| Stand up a **product eval leaderboard** (declare `cases` + `prompt` + `score` → harness×model matrix + ranked board): START HERE (product leaderboards) | `defineLeaderboard(spec)`: `/kernel` (every default overridable: `backends`/`dispatch`/`judges` seams; `runProfileMatrix` stays public as the escape floor; `toBenchmarkAdapter()` registers it into a benchmark registry) | the hand-rolled `expandProfileAxes` + `loopDispatch` + `runProfileMatrix` assembly (~650 lines/product) with its stale cell-cache, zero-token stub-cell, and missing-model-snapshot footguns |
| Render a **multi-profile × multi-axis benchmark leaderboard** (ranked board + score matrix + SVG/HTML charts) from an EXISTING fleet of matrix runs | `leaderboard(records)` + `renderLeaderboardMarkdown` / `renderLeaderboardSvg` / `renderLeaderboardHtml`: `/kernel` (feed it `runProfileMatrix().records`, any domain; `defineLeaderboard` calls these for you) | a per-benchmark report/chart renderer; hand-rolled SVG/markdown tables; a curated subset of axes |
| Read ONE execution's complete tree — every node's ids, usage by token class, cost with provenance, timing, receipts, and the run's inclusive and exclusive totals | `projectPursuit(records)` over a `FileObserverJournal` (or `supervisePursuit(...)`, which returns the projection, holds `supervise.lock` for the call, and leaves `result.json` at settle or `failure.json` on a throw beside `observer.jsonl`): `/durable` — a node's settled spend already contains the child work its nested tree reported, so `totals.inclusive` sums the run's top-level nodes and `totals.exclusiveByNode` telescopes back to it; a channel no provider reported stays ABSENT and the node is named in `spendGaps` | combining `loadTopSnapshot`/`TopSnapshot` (`/tui`) with root stream events to build totals — that projection is the experimental operator view over on-disk run state, carries no model-call identity, and double counts when joined; or a second per-node cost tally |
| Reopen a wrongly settled run under its own run id | `supervisePursuit(profile, task, { runDir, runId, budget, ..., reopen: { operator, reason, operationId, budget? } })`: `/durable` — under the directory lock Runtime archives `result.json` byte for byte to `settles/<n>.json`, journals one `reopened` row (with `reopen.budget` when set, which later resumes must match), moves the settled cancel operation aside so a new `cancelRun` is accepted, and resumes the journal: settled children replay by key and earlier spend is debited once. A reopen refused for its budget or reservation policy writes nothing. Retry-safe by `operationId`. A deadline is still measured from the original root instant, so drop or move it in `reopen.budget` to keep a reopened run from settling `deadline` at once. A run that has not settled accepts that one change, a later deadline or none, through the same call; any other changed limit is refused, and a stop already requested is still applied | a fork or a new run id to undo a wrong settle, deleting `result.json` by hand, or a caller-side archive |
| Start a version of a settled run with one profile change (a run-level fork) | `supervisePursuit(parentProfile, parentTask, { runDir, runId, budget, ..., fork: { runDir: parentRunDir, settleDigest, change } })`: `/durable` — `settleDigest` is the sha256 of the parent's `result.json`, the call's profile, task and budget must equal the parent's recorded root, and `change` is one Interface profile diff with an id. Runtime records the parent, the seal, the change and the lineage in the root's `execution.correlation` (`RUN_FORK_CORRELATION_KEYS`). See [the fork rules](#a-run-level-fork-starts-from-the-parents-sealed-root). | copying or re-keying a parent run directory, a `parent` or `diff` field on a record, a caller-written fork correlation key, or a restart that differs from its parent in more than the recorded change |
| Keep improving a pursuit across versions until an outside judge stops improving (the version loop) | `supervisePursuit(profile, task, { runDir, runId, budget, ..., versions: { judge, next, stop: { patience, maxVersions, maxUsd, deadlineMs, minImprovement?, identicalFailures? } } })`: `/durable` — the chain runs on agent-eval's search kernel (`runSearch` with `incumbent({ patience, minImprovement })`): each version is a node, each change an edge, and each run and verdict a cell. `judge` is a digest-pinned `VersionJudge` Runtime calls after each version settles, outside its tree; `next` returns the one Interface profile diff the next version applies to the kept version's profile; each later version is a run-level fork of the kept version at `<runDir>.v<n>`, and the search ledger at `<runDir>.search/ledger.jsonl` is the chain's only record and checkpoint. See [the version loop](#a-version-loop-continues-a-pursuit-until-its-judge-stops-improving). | an operator or Lab script that waits for a settle, judges by hand and presses the next version; a restart loop; a judge that runs inside the judged tree; a chain with no dollar or time cap; a second lineage file beside the ledger |
| Make a run findable across systems by its pursuit id while it runs (start, liveness, settle, spend) | `supervisePursuit(profile, task, { ..., observerDelivery: { baseUrl, apiKey, subjectKey, attributes? } })`: `/durable` — Runtime posts its own projection to Intelligence's `POST /v1/ingest/pursuit-observer` at start, every `intervalMs` (default 60 s) and at settle or failure; Intelligence keys it `runtime-observer:pursuit:<pursuitId>`, records the delivering key's id, and sums known spend. Delivery is fail-open and reported once. `attributes` are the caller's flat facts (program, idea) recorded unread | a run catalog, key-name convention or folder scan that rediscovers runs; a second Intelligence client; making a run depend on Intelligence being reachable |
| Attach a human terminal to the EXACT process one supervised worker is running in | `scope.interactive(nodeId)` in-process, or `attachWorker(eventDir, nodeId, { providers })` after restart: `/kernel` — returns that child's `RetainedInteractiveRunHandle` (type, resize, ordered replay, detach, acknowledged close, all bound to its admitted execution) when its executor published an exact retained reference. `attachWorker` reloads the runtime-owned binding, verifies the worker remains live in the spawn journal, resolves the named provider, and reconstructs only that reference. Both APIs return a typed `unavailable` reason when they cannot prove an exact live process. | starting a second CLI process that resumes the same conversation and calling it attachment; guessing a provider session from conversation metadata; reading a headless worker's missing session as an empty terminal; a per-runner attach API beside this one |
| Run a provider-owned interactive worker under a real Supervisor and reconnect it after a coordinator restart | `workerFromInteractiveProvider(provider, options)` with `supervise(..., { makeWorkerAgent, runDir })`: `/kernel` — Runtime persists credential-free admissions, stable process identity, control acknowledgements, and the exact binding that `attachWorker` reloads. The provider remains authoritative for the environment, process, terminal, and native session. | launching a provider process from Braid, writing `.agent/supervisor` from the client, persisting secrets, or inventing a second operation-id/replay protocol |
| Attach N observers to a running loop | `composeRuntimeHooks(...)`: root export | a second event-bus or callback-prop zoo (there is ONE stream) |
| Ship traces to an OTLP collector | `createOtelExporter()` + `buildLoopOtelSpans()`: root export | your own OTLP serializer or pulling the OTEL SDK |
| See a **supervised tree** in a trace viewer (one span per node, opened at spawn, closed at settle, parented to its parent node; driver turns as LLM child spans) | `supervise(profile, task, { otel: { exporter } })`, or `createSupervisorSpanRecorder({ runId, … }).hooks` on `SupervisorOpts.hooks`: `/kernel` — OPT-IN, and omitting `otel` installs no hook at all | parsing the spawn journal to reconstruct the tree; a second exporter; routing replay/resume through telemetry (the journal stays the only durable record) |
| Run agent-eval's CALIBRATED trace analysts (the `DEFAULT_TRACE_ANALYST_KINDS` lenses) inside a supervised run | `supervise(profile, task, { analysts: analystsFromRegistry(registry) })`: `/kernel` — adapts an eval `AnalystRegistry` (`list()` + `run(runId, inputs, opts)`) to the lens shape (`kinds` + `run(kindId, trace)`), routing each call to exactly one kind and returning its validated `AnalystFinding[]` | hand-rolling a lens per consumer (the shape mismatch is why they exist), passing the eval registry directly (`'kinds' in registry` is false), or widening the lens return to `unknown` |
| Automatically assess failed children or a manager's final output within its original resource limits | Native agent entries in `analyzeOnSettle` accept `statuses: ['done', 'down']` and `at: 'manager-end'`; assignment and finding evidence stays in the coordination journal | a post-run Lab scheduler, treating reviewer output as a candidate, or granting fresh resources after cancellation |
| Run an ordered analyst pass where later analysts use findings from earlier analysts | `runAnalystLoop({ chainFindings: true })`: `/analyst-loop`; registration order defines the dependency order, while omission keeps analysts independent | manually invoke each analyst and pipe findings between calls |
| Analyze completed runs with a selected registry and retain findings in a corpus | `observe` / `harvestCorpus` with `analysis: observationFromRegistry(registry, options)`: `/kernel` | a second corpus writer for each analyst engine or losing usage when analysis fails |
| Know **what got mounted into a run** / **why a candidate won** | `result.provenance.mounts` / `result.provenance.selectionReceipts` (`MountManifestEntry`/`SelectionReceipt`/`RunProvenance`); declare mounts via the `recordMount` recorder in `prepareBox`: root export | re-reading box contents to reconstruct what was mounted, or re-deriving which candidate the selector picked |
| Raise, lower or remove a per-call bound of a run (durable-writer silence, transcript settle, release destroy, sandbox ready, transient attempts and the rest) | `supervise(profile, task, { runtimeLimits: { 'release-destroy-seconds': 300, 'sandbox-transient-attempts': 'unlimited' } })`, or `withRuntimeLimits(limits, fn)` around any other entry: `/kernel`. `RUNTIME_LIMITS` lists every name, unit, default and what reaching it does; a value is a number in the name's unit, `'unlimited'`, or `null` for the default, and an invalid one is refused before any compute | a new option per constant, or editing a constant and rebuilding |
| Learn WHICH executor resource a run could not prove destroyed | `result.teardownUnconfirmed` (`UnconfirmedTeardown`: id, label, runtime, status, `environments` a sweeper deletes by provider id, `kept` environments it never deletes, including one its provider refused to delete under a retention hold, `attempts`, last `detail`, `stopUnproven` when the stop of an agent is without proof; environments in the same row come first) plus the `teardown-pending`, `teardown-confirmed` and `teardown-unconfirmed` journal events: `/kernel` — the join barrier journals each unconfirmed child, retries its teardown with backoff for `teardownConfirmMs` (default 90 seconds, counted from the first release, which every level of the tree runs at once), then names and journals each child still unconfirmed; an executor that holds provider environments reports them through `Executor.heldEnvironments`. `reconcileUnconfirmedTeardowns(runDir, port)` (`/durable`) reads each unconfirmed environment by that id, deletes only the ones the port still holds, and returns confirmed, deleted, and unknown. It refuses a live directory lock and a directory with no settle record, and it never reads or deletes `kept` | reading a bare count out of an error string, sweeping a provider fleet by name guesses, or failing the whole run over cleanup bookkeeping after every child has settled |
| State any benchmark/A-B claim | `pairedLift(...)` (bench) over `pairedBootstrap`/`heldoutSignificance` (substrate) | your own bootstrap loop/PRNG per gate; a point lift without `low/high/pairs` |
| Let an agent **delegate ONE generic INTENT** (no fixed coder/researcher type) and get the result + real spend SYNCHRONOUSLY | the **`delegate` tool**: `createDelegateHandler` via `createMcpServer({ delegateSupervisor })`; mount it over the `agent-runtime mcp` bin with `MCP_ENABLE_DELEGATE=1` (the bin authors a supervisor over a `sandbox` backend): `/mcp` | a hardcoded coder/researcher profile, or task-specific `delegate_code`/`delegate_research` verbs (RETIRED): `delegate` is the ONE delegation path and the only one with a cost channel |
| Have a **supervisor spawn + live-drive workers in a backend you choose** and observe or steer them while the coordinator is alive | the **coordination MCP** via `createCoordinationTools` / `serveCoordinationMcp` over a live `Scope`; each worker's leaf is `createExecutor({ backend })`. The spawn verb is **`spawn_worker`** — say that exact word in any prompt, skill, or authored profile. With `runDir` and a stable `runId`, the recorded tree resumes after coordinator restart. | a second restart protocol or replacement dispatch for `in-doubt` work. |
| Replace or revise a worker with a **successor** (a changed profile or task that takes over its work) and keep who replaced whom in the run record | `spawn_worker` with `successorOf: <workerId>`: `/mcp`. Runtime admits any worker of the same manager, live or settled (`successor-unknown` refuses), hands the seam `WorkerSpawnContext.successorOf`, and journals it on the `spawned` event and the `agent.spawn` hook, so `projectPursuit` shows `PursuitNodeProjection.successorOf`. The predecessor's `outRef` and `profileRef` stay on its own node. | a lineage note in the task text, a Lab-side map of replacements, or `continuity: 'resume'`, which re-attaches the SAME node's session instead of recording a replacement |
| Name a NEW tool this package publishes to a model (or check a prompt names the runtime's tool, not the harness's) | `collidesWithHarnessNativeTool(name)` / `harnessNativeToolNames(harness)`: `/mcp` — the sourced sub-agent tools each harness publishes to its own model. `src/mcp/harness-native-tools.ts` owns the collision predicates; `tests/kernel/skill-tool-names.test.ts` sweeps the shipped `skills/**/SKILL.md`, which are prompt text and ship in the tarball | a bare word a harness also publishes (codex publishes `spawn_agent`, claude-code `Agent`/`Task`, opencode `task`): the MCP prefix keeps the wire clear, but a prompt's bare word reaches the HARNESS's tool, and that worker gets no journal row, no reservation from the conserved pool, and no grade |
| Let a LEAD compose its own children in code — fan out, chain, join, retry — inside one tool call | `SuperviseOptions.resolveSupervisorTools`, then `context.verbs` (`CoordinationVerbs`: `spawnAgent`/`awaitSettlement`/`steerAgent`/`observeAgent`/`listQuestions`/`answerQuestion`/`runAnalyst`) in the tool handler: `/kernel` — each verb dispatches to this manager's live coordination handler, so a coded spawn crosses the same authorizeSpawn, allowedModels, pool reservation, worker-slot queue, journal, and bus as the MCP verb, on both arms and at every depth | a product-side script host driving the run's own coordination MCP over a pinned port, `runGraph` from inside a tool handler (it opens a second conserved pool), or a compose tool that only mounts on the root manager |
| Stop a child BEFORE it spends when the backend already knows it will fail — an unrouted model wire id, a bridge already at admission capacity, a coordination tool no verb names, a harness-brained child whose coordination tools have no channel on the driver backend | **spawn pre-flight**: `supervise(profile, task, { backend })` installs one automatically (the bridge backend adds its route and admission checks), or `createCoordinationTools({ preflightSpawn })` / `serveCoordinationMcp({ preflightSpawn })` for a custom gate; the run declares its resolver’s cross-node `servesToolNames` vocabulary for admission checks (otherwise each child checks its own served grants); it runs before the assignment, the reservation and the journal write, returns `{ error: 'preflight-refused', cause, detail }` to the lead, and counts every refusal on `stats().preflight` | a check inside `makeWorkerAgent` or `authorizeSpawn` (both SYNCHRONOUS — they cannot ask the backend anything), reading the failure back off the settled child, or a gate that skips itself when the bridge does not answer |
| Let every manager in a run spawn **named profiles** — emergent, carried from earlier runs, or tuned by `improve()` — without retyping them, and switch that set on or off as one run input | the **profiles table**: `supervise(profile, task, { registry: { profiles } })` with `profiles` a `SuperviseRegistryTable<SuperviseProfileEntry>` that also implements `names()`; a manager calls `spawn_worker({ profile: '<name>' })`: `/kernel` — `supervise` reads the table once, before spend, and refuses an entry that fails the canonical schema (a credential written as a public value), the allowed models, or the spawn path's mount checks; the named profile then crosses the same composition, pre-flight, `authorizeSpawn`, pool reservation, and journal as an authored one, so unless `profileGuidance` or `authorizeSpawn` rewrites it, the child's `identity.profileDigest` is the entry's digest. An entry with `promotion: { experiment, decision }` is shown as promoted only when its sealed experiment (Eval `/experiment`) verifies, a treatment arm names the entry's canonical digest, and the `PairedPromotionDecision` promoted; every other entry is shown as exploratory. On a prompt-and-model backend (`router`, `router-tools`) an entry cannot carry `description`, so the menu lists names only | profiles typed into a lead's instructions (retyping corrupts them, and they cannot be switched off apart from the brief), a Lab-side profile shelf or second registry, or a promoted label that no sealed verdict backs |
| Let two LIVE workers of one run message each other — compare a result, challenge a claim, ask the peer that already has the fact — without the parent relaying | **peer mail**: `supervise(profile, task, { peerMail: true })` (composing directly: `serveCoordinationMcp({ peerMail })` / `createCoordinationTools({ peerMail })`); the runtime mints and serves the capability, and mounting each worker's `WorkerSpawnContext.peerMailUrl` is the `makeWorkerAgent` owner's job; it serves `send_mail` / `read_mail` only, the sender is bound to the capability, and every attempt publishes a `mail` `CoordinationEvent` | free-form worker-to-worker chat, a shared file or sidecar protocol in the consumer repo (no journal, no budget, no authority marking), handing a worker the coordination URL (that mounts `steer_agent`/`stop` too), or treating a peer's assertion as verification |
| Stand up a vertical agent in the eval loop | `defineAgent(manifest)` + `createSurfaceImprovementProposer`: `/agent` | a per-vertical manifest parser, surface-validator, or bespoke findings-to-patch mapper |
| Observe + deliver Intelligence on a live agent (send RunRecords + receive certified profile/diffs) | `withIntelligence(agent, { project, target })`: `/intelligence` (proposals surfaced, never auto-applied; `effort: 'off'` proves inference-only billing) | a custom trace-wrapper, a second receive path, or hand-rolled effort/tier config |
| Turn trace evidence into one measured, review-only agent proposal | `proposeAgentImprovement({ analysis, profile, improvement, buildExperiment, placeCell })` in `/intelligence` (Runtime seals the optimizer ancestry) | manually joining analysis, optimizer ancestry, exact candidate execution, uncertainty, and candidate identity |
| Freeze a measured profile/diff plus a content-addressed code surface into one executable candidate | `buildAgentCandidateBundle(...)`, then `verifyAgentCandidateBundle(...)` at execution: `/candidate-execution` | a product callback that converts profile fields, reproduces Git diff flags, hashes bytes, or assembles `AgentCandidateBundle` by hand |
| Record approve/reject/change-request feedback against one exact proposal | `reviewAgentImprovementProposal(proposal, review)`: `/intelligence` | a mutable status row that is not bound to candidate bytes |
| Run and grade the exact signed baseline-versus-candidate matrix before review | `runAgentCandidateExperiment({ experiment, placeCell })` in `/intelligence`; use `createProtectedExactProcessCandidateExperimentExecutor(...)` for any exact-process provider with protected model grants and pass the remaining product ports as `hostPorts` | product-local pairing, retry, isolation, receipt, and comparison code |
| Score Eval search cells through protected Runtime execution | `createExactCandidateSearchExecutor(...)` in `/intelligence` accepts owner-admitted standalone train and selection work or an admitted paired experiment. Call `executeAgentCandidateSearchCell(...)` with the host's protected placement, or `executeSearch(...)` on the exact-process executor. It adopts settled cells from their verified retained receipts. Final comparisons use the paired experiment. | a synthetic comparison to dispatch the first cell, duplicated executor logic, or a second record of search scores and usage |
| Prepare the exact graph for a protected candidate placement | `loadPreparedAgentCandidateGraph(prepared, { path, node, params, bindKnowledge })` in `/candidate-execution` compiles the verified workspace file, binds the sealed profile at the admitted node, and accepts a Knowledge binding from the placement host for the verified snapshot. The placement host still supplies the graph executor and independent grader. | reopening a mutable candidate checkout, applying the profile to a process outside the graph, or accepting caller-supplied Knowledge |
| Seal a graph in a protected execution plan | Pass `graph: { path, node, params, bindKnowledge, outputArtifacts }` in the preparation options. Runtime saves the bound invocation in the evaluator artifact store and hands its exact bytes to an executor that declares `graphDispatch: true`. The evaluator captures the terminal graph registry record and patch or output digest before independent grading. | passing a mutable graph path to the executor or treating process output as evidence that the graph ran |
| Run one bounded unit under a protected model grant | `runProtectedAgentCandidateModelGrant(...)`: `/candidate-execution` (Runtime resolves, reserves, activates, and settles the grant around the caller's callback) | a product-owned reserve/activate/settle wrapper or a grant spanning a whole run |
| Authorize and execute writes only for the exact measured and approved candidate | `createAgentImprovementActivation(...)`, then `executeAgentImprovementActivation(...)` with one idempotent transition in `/intelligence`; opaque profile changes use `prepareAgentImprovementProfileActivation({ stateDigest, resolveState? })`, target one complete profile identity, and restore only from product-retained state by exact digest; use `createKnowledgeImprovementActivationExecutor(...)` from root `.` for one local KB | a mutable approval flag, a second per-surface approval path, a best-effort profile restore, or a write that does not persist an exact result |
| Capture and restore exact task, candidate, or memory workspace bytes | `captureAgentCandidateWorkspace(...)` + `createAgentCandidateWorkspacePort(...)`: `/candidate-execution`. When an accepted provider transfer must carry references only, use `captureAgentWorkspaceSnapshot(root, { includeRepository: true, repositoryContents: 'working-tree', artifactPersistence })` and `materializeAgentWorkspaceSnapshot({ snapshot, artifacts, destination })` from the same entrypoint. The source owner holds its existing private workspace lease; the SDK boundary binds public source provenance and the accepted complete reference. The receiver authorizes streaming artifact reads, verifies canonical manifest/archive bytes and bounds, and restores before agent admission. It refuses a destination that already exists, including an empty one. The caller owns the private allocation scope against other writers; Node directory rename is not atomic no-replace. | a product-specific archive format, ambient `git checkout`, embedded archive bytes in a transfer journal, treating an artifact reference as authorization, or a materializer that skips byte/path/mode verification |
| Read retained provider files and native sessions | Provider-owned capture and Sandbox Intelligence own new captures. Runtime keeps historical `ProviderWorkspaceCaptureReceipt` readers, candidate workspace archive read/verify/materialization, `retainHarnessTranscript`, and `harnessTranscriptArtifact`. `createPrivateCasArtifactPort` and `createS3PrivateCasStore` retain verified private artifacts; `materializeAgentCandidateWorkspaceFromArtifacts` restores regular-file snapshots and `verifyAgentCandidateWorkspaceArtifacts` verifies their bytes. | a Runtime client capture-writer port, a post-delete snapshot, a digest without retrievable bytes, or treating a workspace archive as proof of native-session continuation |
| Read native harness transcripts already retained with a workspace | `harnessTranscriptArtifact(evidence, blobs, { content: false })`: `/kernel` reads metadata and attribution without fetching the archive. Pass `{ artifacts, limits, workspaceLimits }` to project verified text into the existing schema-1 artifact. `retainHarnessTranscript(receipt, harness)` and `resolveHarnessTranscriptCapture(capture, options)` provide the same read path for historical capture receipts without rewriting them. Attribution comes from provider-native inventory; archive bytes are selected by exact SHA-256 and size. The complete archive is verified before text is returned. Binary files and projection limits remain explicit skips; their original bytes remain retained. Missing coverage remains explicit. | another native-store scan, duplicated transcript bytes, inferred agent attribution, or rewriting historical records |
| Prove one archived event of a settled turn, or a tool-call count, without reading the rest of the run | The `traceRoot` receipt on the journal record whose `outRef` cites the output (`execution-result`, `execution-evidence`, or a `settled`, `cancelled` or `reconciled` record), and the `TraceRootArtifact` stored under `traceRoot.ref`: `/kernel`. Leaf `i` is `merkleLeafHash(canonicalString(jsonDocument(events[i])), salts[i])` over `events[i]` of the `outRef` blob, from `@tangle-network/agent-eval/ledger-core`; prove it with `merkleInclusionProof(leaves, i)` and `verifyMerkleInclusion(leaf, proof, root)`. Count and absence claims check the last leaf, the `TraceSummary`. One event array has one root per node: an `execution-evidence` record whose events the node's `execution-result` already rooted, as a retained owner's deferred workspace capture stores them, carries none, so prove those events from the result. A record without `traceRoot` is unproven | an event's own `id` as its identity (a session buffer offset, absent on terminal events), recomputing a root on recovery, or hashing the in-memory event instead of the stored JSON |
| Fold **certified prompt additions into a system prompt you assemble yourself** (product chat routes) | `createCertifiedPromptSource({ target })` → `source.compose(base)`: `/intelligence` (cached, coalesced, fail-closed; `withIntelligence` rides the same source) | a module-scope cache + refresh-window + keep-last-known loop around `pullCertified` in product wiring |
| Produce a frozen KB candidate with runtime agents, readiness checks, and measured supervised spend | `runKnowledgeImprovementJob(options)` from root `.`, then the shared activation path above after review | hand-wiring `improveKnowledgeBase` + a supervised updater, or letting candidate search write live knowledge |

With `controlDir`, router managers check durable worker controls between turns.
Native harness managers check throughout each invocation, including nested managers, on a 100 ms interval.
Slow steer persistence does not block cancellation checks, and steer passes never overlap.
Every steer and answer ends in one receipt to its sender.
`consumed` names the attempt whose model input carried it, once that recipient's provider accepted the input; it does not prove the worker followed the instruction.
`failed` names why the recipient stopped without reading it.
A turn that fails or is interrupted before its provider accepts the input returns its messages to the head of the inbox for the next prompt, and a native manager's next drive carries any message its ended executor still held.
An authority message still unconsumed after 15 minutes (`AUTHORITY_PROMOTION_MS`) becomes an interrupt of the turn in flight; if that one promoted attempt also fails before acceptance, the message fails.
A worker message's receipt is an `acknowledgement` row in `coordination-log.jsonl` with `by: 'consumed'` or `'failed'` and the steer's `receiptId` as `messageId`.
A root steer's acknowledgement stays `unknown` while queued, then becomes `delivered` with the consuming attempt in `detail`, or `not_live` with the reason.
Manager shutdown interrupts pending event capture before delivery and records an uncertain steer outcome as `unknown`.
The final pass reconciles existing cancellations and expires unseen requests without issuing another abort.
To steer the root, pass its run ID as the target: `writeWorkerSteer(root, runId, runId, { operationId, message, interrupt: true })`.
By default, use `supervisePursuit`'s `runDir` as `root`; Runtime reads and acknowledges steers in `supervisorRunDir(runDir, runId)`.
Direct `supervise` callers may set `steerDir` only when the steer inbox differs from their `runDir`.
The same atomic request, claim and acknowledgement protocol handles root and child steers; only the root manager owns root delivery.
Router roots read durable steers between turns, so a filesystem request does not interrupt an already-running router inference call.
Native roots leave steers pending during startup and between retries.
Adapters with asynchronous inbox initialization expose `DriveHarness.deliverReady()` so pending requests remain unclaimed until the inbox is ready.
Native roots forward the requested interrupt flag through their existing inbox; an absent or refusing active inbox produces `unsupported`.
A prior `unknown` claim is not retried, and finalization expires unseen requests as `not_live` without delivering them.
Filesystem control writers must already have trusted run-directory access. These controls do not expose a new MCP tool or grant worker authority over the root.
Durable root answers and a file-backed question sink are not provided by this path.

`supervise(profile, task, { escalateQuestion })` forwards its existing `escalateQuestion` callback to both root and nested managers.
The configured application inbox owns persistence and authorization. Its response controls whether `ask_parent` reports `queued-for-parent` or `no-parent`; no default operator queue is installed.

Settled coordination events include an `outputRead` call for `observe_agent`.
That tool returns small artifacts directly and large artifacts as bounded JSON pages.
Paths select retained own fields; omitted paths preserve access to the complete artifact.
Continue with the same path and the returned character offset to reconstruct a large value exactly.
Successive pages reuse one encoding of the selected artifact.
Changing the selection or finishing its final page releases that encoding.
The blob remains unchanged, and reads remain scoped to workers visible to the manager.

Knowledge update hosts receive the exact isolated `root` and `goal` in the optional fourth `runSupervised` callback argument. Bind the executor workspace from that context, retain the actual supervised result, and honor the supplied readiness deliverable. The formatted task is agent input, not a workspace authority. Existing three-argument callbacks remain supported. Job `supervisedSpent.tokensKnown` preserves Runtime's completeness flag; numeric input/output totals remain the observed subtotals when a native counter is unavailable. Legacy summaries without this flag have unavailable completeness, not proven-known usage.

Knowledge improvement jobs carry nondefault `stateScope` into both frozen experiment bundles and prepared execution.
Knowledge owns scope normalization and hashing, including the selected pages directory and optional research state.
Default scope remains absent from portable bundles to preserve their existing identity.

`observe` and `harvestCorpus` accept caller-owned execution evidence through `ObserveInput.context`.
The default analyst renders this JSON separately from the task, output, and summarized trace.
`maxContextChars` bounds its serialized characters, defaults to 12000, and omits context when zero.
Truncation adds an explicit marker after the bounded JSON prefix.
Nonserializable evidence fails before the model request; omit unsupported values or supply custom analysis.
Custom analysis receives the original context without truncation.
Keep final grading outside this context and retain provenance through `evidenceRefs`.

An agent analyst route receives immutable source envelope and output references, bounded excerpts, status and
trace coverage, including an explicit missing-trace record. A manager-end route also receives
the observed subtree and settled-child references. Both driver paths await those final native
analysts before closing the manager. Reviewers retain their authored profiles and spend from the
same scope; a refusal or failed review is a finding, never an accepted research result.
An analysis failure preserves the original research result or error. If the coordination
writer itself fails, the controller reports the unavailable analysis record explicitly.
Managed analyst subtrees do not inherit automatic analysis routes.
Manager-end routes default to both done and down outcomes. Worker routes retain the done-only
default unless statuses are explicit. A final review can be incomplete when the original budget,
deadline or cancellation prevents it. An interrupted coordinator must resume before further
analysis can execute; existing assignments and findings remain durable.

For the full export inventory (every primitive, its import path, its summary: generated, never stale), see `docs/api/primitive-catalog.md`; for per-symbol signatures, the per-module `docs/api/` pages. For the recursive atom (recursion · isolated-or-collaborative artifact · conserved budget · analysts) and the two-timescale architecture, see `docs/architecture.md`. For the profile→run→optimize→ship spine in depth, `docs/concepts.md` + `docs/learning-flywheel.md`. For the Intelligence SDK (Observe + the provable-OFF billing boundary), `docs/intelligence-sdk.md`.

### A run-level fork starts from the parent's sealed root

A fork is a new run in its own `runDir`, with its own `runId`.
It executes the parent's recorded root profile with one `AgentProfileDiff` applied, on the parent's task and budget.
Before it writes anything, the fork's `runDir` included, Runtime checks five facts and refuses on any failure:

- The fork's `runDir` is outside the parent's `runDir`, and the parent's is outside the fork's.
- The parent's `result.json` bytes hash to `fork.settleDigest`.
- The parent's journal holds no node without a terminal record, no unbegun owned tree, and no unconfirmed teardown.
- The call's profile, task and budget produce the parent's journaled root `profileDigest`, `taskDigest` and budget.
- The change has an `id` and changes the root profile.

The fork reads the parent directory and never writes it.
The root's `execution.correlation` records `forkParentRunId`, `forkParentSettleDigest`, `forkProfileDiffId` and `lineageRootRunId`.
Runtime derives `lineageRootRunId` from the parent's own correlation, so every version of one lineage names its first run.
Group spend by that key, or by the run id when the key is absent, to bill each version under its source lineage.
A resume of the fork verifies the parent again; the journaled root identity pins the change, so a resume with another change is refused.

A fork carries the parent's recorded inputs, not its settled children, native session, workspace or Knowledge.
The fork's director starts a new session, so a fork does not save the cost of the parent's work.
Workspace state that a caller owns travels in the task, or through `captureAgentCandidateWorkspace` and `createAgentCandidateWorkspacePort` before the call.
Environment checkpoints cannot seed a fork of a settled run, because `supervisePursuit` releases every environment at settle.

### A version loop continues a pursuit until its judge stops improving

Inside one run, the director works in rounds until its deliverable check passes or its budget ends.
`versions` continues the pursuit after that run settles, as a chain of runs on agent-eval's search kernel.

1. The first version runs at `runDir`, or Runtime reads it back when that directory already settled.
2. Runtime calls `versions.judge` with the settled version: its node id, run id, directory, sealed `result.json` digest, result and executed profile.
   The judge runs after the settle record exists and receives no handle into the version's tree, so it can run in its own sandbox: `runIsolatedCheck({ box })` runs a digest-checked command in a fresh box owned by an account the judged run holds no key to.
   Its verdict carries a `score` (higher is better, or `null` when it cannot score) and the judge's `digest`; a verdict under another digest is refused.
   A `null` score records the version unscored.
3. The kernel's hill climb, `incumbent({ patience, minImprovement })`, keeps a version: a scored version takes the lead when its score beats the kept version's by more than `minImprovement` (default 0), and an unscored first version yields to the first scored one.
4. Unless a cap is reached, `versions.next` returns one `AgentProfileDiff` with an id, and the next version forks from the kept version.
   It runs at `<runDir>.v<n>` with run id `<runId>.v<n>` and the same pursuit id, task and budget, so its root records the parent, the seal, the change and the lineage root.
   A change that does not apply is recorded as a refused node and never runs; a change that reproduces an earlier version's profile is a second edge into that version and does not run again.

The chain stops after `patience` proposals in a row that did not take the lead (`patience`), at `maxVersions` nodes (`max-nodes`; a refused change counts as one), when the next version cannot be admitted under `maxUsd` (`budget`), or at `deadlineMs` from the first version's start (`deadline`).
It also stops, before proposing, when its last `identicalFailures` versions (default 3) failed identically: each ended `driver-failed` with the same error name and message (digits, hex runs and absolute paths normalized), or the judge could not score it.
Such a failure repeats whatever the next change is, so it closes the chain `converged` and the result's `versions.identicalFailures` names the failure; a chain whose guard caps were one million ran 342 versions that each failed in seconds on the same refused workspace file.
The dollar rule is the kernel's: a version starts only while settled spend, with an unknown spend counted at its proven floor, plus a hold for it stays within `maxUsd`.
The hold is the version's own `budget.maxUsd`, a hard hold because that budget bounds the version in flight; a `budget.maxUsd` above `stop.maxUsd` is refused.
Without one, the hold is the kernel's estimate: 0 until 20 versions settled, then 1.5 times the p99 of their spend.
The deadline also aborts a running version; that version settles, and its judge still scores it.
A deadline or a driver failure often leaves a child without a terminal record, so the chain forks with `fork.acceptUncertain`: a version never replays its parent's children, and its root records the parent's uncertain nodes as `forkParentUncertainNodes`.

The search ledger at `<runDir>.search/ledger.jsonl` records every version as a node (its exact profile), every change as an edge (its Interface diff), and every run as a cell with its seal, its verdict and its settled spend; blobs live beside it.
It is the chain's only record and its only checkpoint.
A call on a closed chain reads it back without running anything.
A call on an open chain continues it: a judged version is never re-run or re-judged, and a version that started runs again in its own directory, which resumes it.
Before a settled version directory is read back, Runtime checks that its root ran that node's profile on the chain's task and budget and, for a fork, recorded the parent's seal and the change; a directory that holds another run is refused.
A version whose `result.json` changed after it was judged is refused.
A version whose run throws fails the call and leaves its cell open, and calling again resumes it.
Aborting the call's `signal` pauses the chain: the running version is aborted, settles as cancelled and is judged as it stands, the call rejects, and a later call continues the chain from the kept version.
A `next` whose change reproduces an earlier version's profile, such as `'review-of-best'` from a kept version that did not change, runs nothing new; such proposals count toward `patience`.
The judge digest, the task, the first profile and the stop rule are part of the ledger's header, and a call with another is refused.
A directory that still holds a retired `<runDir>.versions/versions.jsonl` chain is refused; finish it on the release that wrote it.
The call returns the kept version's result, projection and settle path, with the chain as `versions`: its ledger path, close reason, kept version, judged versions, spend and a receipt over the ledger bytes.

A fork carries recorded inputs, not workspace, so `next` carries the kept build into the next version.
Mount the kept version's product as profile resources, and the judge's review beside it.

The judge is a `VersionJudge`: for a record with a declared check, `declaredCheckJudge(check, placement)`, which scores each version on the check's sealed cases when it has them.
`next: 'review-of-best'` mounts the kept version's per-item verdict at `inputs/review/version-<n>.md`, replaces the earlier review, reads its words from `continuation.profile.review`, and gives the next version's continuation note that verdict as its bar.
`assertPursuitVersions` checks the option before any compute.

### A re-entered director is told the run from the coordinator

A continuation or a failure retry enters the external director again.
A native HTTP failure status remains in the executor outcome and persisted driver error.
HTTP 400 ends the turn without retry; 408 and 5xx retain retries, while 429/503/529 retain capacity pauses.
What the director keeps depends on where the next drive runs, and the drive harness states it before the turn starts:

| Backend | Next drive | What the director receives |
|---|---|---|
| Bridge | Same harness session, reattached by execution id | The unmet items, plus the state that changed |
| Provider with retained control, environment still held | Same environment and harness session | The unmet items, plus the state that changed |
| Provider with retained control, environment gone | New invocation in a new environment, created from the lost environment's latest workspace checkpoint when one exists | The full re-entry task, stating the checkpoint's time |
| Provider without retained control | New environment every drive | The full re-entry task |
| Any other `driveHarness` | Unproven | The full re-entry task |

Under `continuation.session: 'fresh'` every re-entry is a new harness session: a bridge binds a new session id, and a retained provider owner starts a new session in the environment it still holds, so the director receives the full re-entry task and keeps its files.
A caller's `driveHarness` receives the policy as `session` on every drive, and `reentry.compose` always writes the full task under it.
The first drive of a resumed process is not a re-entry and is sent the original task under either policy.

Before a drive that continues a retained environment, Runtime asks the provider whether it still holds that environment.
When the provider answers that it does not, Runtime journals an `environment-teardown` receipt with `destroyed: true` and a `lost:` detail.
The next drive is then a new invocation, because a lost environment runs nothing and cannot be paid for twice.
Before this, every retry asked the provider to reconnect to the lost sandbox and the run ended `driver-failed` (measured on `autopsy-a-before-20260924a`).

The full re-entry task holds the original task, the completion check's description, and the coordinator's run state.
The run state names the journal rows and the `sinceRow` the director last read to, every running and settled worker, the events waiting for its next wake, the events delivered to a turn that did not finish, and the last `submit_result` refusal.
It says whether the environment and its files carried over.
It never quotes the failure text, because a director told infrastructure details spends its turns on the infrastructure.
The failure text stays in the attempt records.

A replacement environment keeps the director's files when the provider can restore a checkpoint.
While a manager on a retained provider environment coordinates, Runtime checkpoints its workspace:
the first coordination call at least 60 s after the last checkpoint starts one in the background, through the environment's `workspaceBranching.checkpoint`.
Before each checkpoint Runtime writes the marker file `.agent-runtime-checkpoint` into the workspace.
Runtime journals `workspace-checkpoint-requested` before invoking the provider.
Each checkpoint is journaled as a `workspace-checkpoint` receipt, and Runtime keeps the newest two per environment.
Checkpoint receipts must match the exact request before Runtime journals or restores them.
Missing results are reconciled through exact checkpoint lookup during release.
An unresolved request preserves its source for later lookup and appears in the settle result.
With `environmentPlaces`, Runtime deletes a manager's failed or expired environment while the run goes on, once its place is wanted.
Files newer than that environment's last checkpoint are deleted with it, and all of its files when it has no checkpoint.
The same rules keep it as at release: an unresolved checkpoint request, or a workspace receipt that is owed and not verified.
A request that the provider does not know of counts as never made after ten times `workspace-checkpoint-seconds`; until then its place is waited for, and `waitsFor` of the allocator says so, as does `environmentWait` in `observe_agent` and in a manager's wake.
A create that was cut off, and whose key is then refused for room, is not asked for again: Runtime looks for its machine in the provider's `list` and deletes it, and counts the create as never made after ten minutes without one.
A provider without `list` cannot show such a machine, so there is a small risk that one runs on, uncounted.
A machine that is listed later than that, or without its create key, runs on uncounted.
When a run that cannot be resumed ends, Runtime looks once more for the machines of such creates.
An environment that the provider closed without proof that its agent stopped keeps its place even when it is deleted; resume with a larger `environmentPlaces` to make room.
Keep a provider's `name` while a run can still resume: the resume asks for what is left by that name, so after a rename the place stays held although the machine is deleted.
On an allocator that runs share, a place follows the `runtimeLimits` of the run that holds it, and an agent learns of the other runs' places only how many do not come free.
Here, unlike at release, a request refused at a snapshot limit does not count as unresolved once a lookup finds no checkpoint.
Cleanup uses the source-scoped provider handle, even when that source is lost.
A checkpoint a provider refuses is journaled as `workspace-checkpoint-refused`, and the previous one stays the restore point.
A checkpoint is a restore point, not evidence: rotation deletes those beyond the newest protected ones, and release deletes the rest, each recorded with the exact provider acknowledgement.
Release keeps the checkpoints of a source whose workspace or native-session evidence is incomplete, along with the source itself.
Release deletes a box's newest checkpoint only with a box it destroys, so a box it leaves standing keeps one to restore from.
With `retainRestorePoint`, a releasing root settlement also keeps the root owner's restore point, its box and its latest box, journaled `kept for reopen: restore point <id>`; the caller ends them.
A restore picks the newest checkpoint, by when it was requested, before its input whose delete was never sent: a provider can remove a checkpoint without confirming the delete.
When the provider refuses a new checkpoint at its capacity, rotation deletes the oldest beyond the protected newest checkpoints and retries once.
Runtime creates no new checkpoint-capture forks; historical fork requests and ready receipts still require confirmed cleanup.
Unconfirmed cleanup names the remaining snapshot in the settle result and remains pending across resume.
A capture fork the journal does not show destroyed is found by its request key and destroyed at the owner's release.
When the provider loses the environment, the next invocation is created with `workspace.checkpoint` set to the latest receipt, and the re-entry task states the checkpoint's time.
Runtime then reads the marker back from the new environment and journals a `workspace-restored` receipt with `verified: true` only when the marker matches.
Files written after the last checkpoint are lost, and the task says so.
A provider restores checkpoints only when its capability document states `create.workspaceCheckpoint: true`; `@tangle-network/agent-provider-tangle` restores a Sandbox snapshot, including one whose source box is deleted.
Without that capability no checkpoint is taken, and the task states that the files are gone.
A provider without retained control creates a new environment for every drive and takes no checkpoint.
The settle record's `continuation.workspaceRestores` counts the re-entries that started from a checkpoint.

A manager waits by ending its turn.
While it has work open (a worker running, an unread settlement, finding, or lead message, or a tool call still running past its response fence), a turn that ends is a wait, not a completion.
Runtime blocks on the coordination bus with no model turn, and starts the next turn of the same session with one input listing every event since the last turn (`composeWakeInput`); events that land within `wake.debounceMs` while other workers run ride the same wake.
A heartbeat (`wake.heartbeatMs`, default 15 min) wakes a manager that heard nothing, and one deadline notice (`wake.deadlineWarningMs`, default 15 min and at most a quarter of its time) asks for `submit_result` and lifts the open-work refusal.
A manager whose harness reads a message inside its running turn does not wait for the turn to end (`composeTurnNote`).
A worker that settled or may be stuck, a worker's question, and a worker silent for `wake.heartbeatMs` reach that turn as one `[WORKER NOTE]`, sent through the same live inbox as a steer and never interrupting.
The next note waits for the manager's next model call, so workers that end together share one note.
The note's events count as delivered to that turn, and an `acknowledgement` row with `by: 'queued'` names its message ID.
A note no turn could take is sent again under a new message ID. A note whose delivery is unknown is never sent again: its events stay queued for the next wake.
The acknowledgement names the settled workers, so a restarted process does not note them again. A process killed between sending a note and writing that row may repeat it once.
The harness registry decides who gets notes: its row must steer, over a session wire on which a message joins the running turn. A harness that would cancel its work to read one keeps the wake only.
A result submitted in the same model step as the note's arrival can close the run before the manager reads it.
A steer or answer to a manager with no live inbox arrives as a `lead-message` in its next wake.
A fenced tool call still running at its fence answers `{ running: true, receipt }`, and its outcome arrives as a `tool-outcome` event.
The driver loop record counts `wakes` and the `waitedMs` spent waiting.
Each event carries an `eventSeq`. Delivery is not processing: a completed turn acknowledges what it received, and an accepted result acknowledges everything delivered.
An event delivered to a turn that failed stays unacknowledged, and the next re-entry names it.

Closure is a runtime rule.
`submit_result` and `stop` refuse with `error: 'open-work'` while a worker still runs, or while a settled result, finding, or lead message waits for the next wake, until the deadline notice has been delivered.
The refusal names the running workers and the waiting events, and nothing is checked or stopped.
Questions keep their own `questionPolicy` rule.

`report_blocked({ tool, arguments, error })` lets a director that believes a dependency failed have the coordinator check.
The coordinator calls the named tool again with the same arguments, under the director's own grants.
When the call succeeds, the reply carries its result and the run continues.
When it fails again, the reply says so, the settle record's `continuation.blocked` keeps both errors, and the run still continues.
A blocked tool is not a terminal condition: the director works around it or ends its turn, and turns without progress pace the run with `barren-pause` waits once they reach `maxBarren`.
`submit_result`, `stop` and `report_blocked` are never probed.
Grant it as `agent_runtime_coordination_report_blocked`.

The settle record carries `continuation` for an external root: attempts, genuine re-prompts, failure retries, environment replacements, workspace restores, the barren streak at the end, why the loop ended, and how the director closed the run.

### Codex store accounting

The Codex harness-store reader prefers canonical `token_usage_record` receipts with explicit thread and response identities.
It preserves resumed totals and native-child attribution, and refuses conflicting or incomplete canonical evidence.
Legacy counters remain supported when canonical receipts are absent.
Store reconciliation currently runs after bridge turns; this reader change does not establish complete interrupted-turn metering.

## 2.1 Which front door do I use?: the four public verbs

§2 maps a fine-grained intent to a primitive; this is the coarse router one level up. Pick a front door by **what you hand in**. Each bottoms out at ONE function; the §2 rows above carry each one's "do NOT build" twin. Exact per-symbol signatures + line anchors live in the generated `docs/api/` pages (never stale); the file paths below are what the freshness gate protects.

| You hand in… | Front door | Bottoms out at | What it is |
|---|---|---|---|
| a **string intent** ("fix the failing auth test"): you don't care HOW | the `delegate` tool | `delegate(intent, opts)`: `src/runtime/supervise/delegate.ts` (MCP handler `createDelegateHandler`, `src/mcp/tools/delegate.ts`) | a default authoring supervisor decomposes the intent and writes the worker profile per sub-task; synchronous, returns the delivered output + `spentTotal`. The ONE delegation path. |
| an **authored supervisor `AgentProfile`** + a task | `supervise(profile, task, opts)` | `src/runtime/supervise/supervise.ts` | the one-call LLM-brain driver over the keystone `Supervisor`, scaffolding defaulted. START HERE when you wrote the driver. |
| a **deterministic shot grammar** over a stateful tool domain | `runAgentic(opts)` | `src/runtime/strategy.ts` | runs a `Strategy` (depth/breadth/custom) through the `Supervisor`: programmatic, no LLM picking the shape. |
| a **deterministic topology combinator** (`loopUntil`/`fanout`/`verify`/`panel`/`pipeline`) over a persona | `runPersonified(options)` | `src/runtime/personify/persona.ts` | composes a persona + a `CombinatorShape` over the `Supervisor`: programmatic. |

Rule of thumb: `delegate` = "I don't care how"; `supervise` = "I authored the driver"; `runAgentic`/`runPersonified` = "I want a deterministic topology, no LLM choosing the shape." All four run over the one `Executor` port on the conserved budget pool, so equal-compute holds by construction.

**Two-agent patterns: compose a shape, don't hand-roll a turn loop:**

| Pattern | Use | Bottoms out at |
|---|---|---|
| **researcher → engineer** (gather, then build) | `defineStrategy(name, body)`: both agents in one body via `ctx.shot()` + `ctx.critique()` | `src/runtime/strategy-author.ts` |
| **implement → verify** (build, then a SEPARATE checker gates it: selector ≠ judge) | `verify(spec)` as the `shape` | `src/runtime/personify/combinators.ts:333` |
| **N-judge panel** (fan judges out, merge verdicts) | `panel(spec)` as the `shape` | `src/runtime/personify/combinators.ts:273` |

### Checkpoint training is candidate construction, not promotion

The bound harness's `executionRef` identifies evaluation, not the trainer or serving adapter.
Supply a separate, explicit training `executionRef` to `harness.train(...)`; it is recorded
unchanged in the training receipt. The harness still binds the parent profile and validator.
Omitting the training identity is an admission failure, not a fallback to evaluation identity.

Runtime's profile optimization and profile proposal paths reject final measurement when a
held-out scenario digest occurs in either measured profile's declared training receipts,
including ancestors and trainer-visible validation rows. Exporters should retain the same
canonical scenario content digest used by evaluation. This is an exact-digest check, not
proof against undeclared training, differently encoded duplicates, or semantic contamination.
Task names in different benchmark namespaces are not treated as interchangeable identities.
Diagnostic evaluation outside these promotion paths remains the evaluator's responsibility.

Training mode consumes a byte-pinned dataset envelope containing existing Eval export rows
and the identities of every exposed training and validation task. Payloads are not rewritten.
The trainer writes one bounded checkpoint; the serving port must independently verify its
artifact-addressed Router model identity. Runtime retains complete receipt ancestry, rechecks
checkpoint bytes after serving and candidate validation, and durably publishes the receipt
before the runnable profile. Use the existing benchmark and held-out gates to assess that profile.

Pass a returned frozen profile directly into `improve` or a new bound harness; no mutable cast
or reconstruction is needed. When retraining a checkpoint-backed profile, references to that
same checkpoint in the small model, subagents, and modes follow the new receipt. Unrelated
model choices remain unchanged.

Training has no implicit deadline. Omit `timeoutMs` to rely on caller cancellation, or specify a
positive safe duration; the shared deadline timer supports long jobs without native timer overflow.
A managed adapter that ignores cancellation may continue working after Runtime stops awaiting it.

The controlled command trainer runs without a shell or inherited credentials. It snapshots the
request before asynchronous work, streams pinned input hashes (empty configuration files are
valid), and drains stdout/stderr within the caller's positive `maxOutputBytes` budget. Checkpoints
must still be nonempty and fit `maxCheckpointBytes`; dataset snapshot bounds remain in force.
It uses the same confirmed POSIX process-group teardown as the coding harnesses: permit graceful
shutdown, then escalate if necessary. This is trusted host execution, not an OS sandbox; separately
detached sessions are outside the owned process group.
Managed training and serving adapters own their remote jobs and cleanup;
inspect the failure stage and the training/serving uncertainty flags rather than assuming a
timeout removed external resources. A cancellation before adapter dispatch starts no job.
Once profile publication commits, later cancellation does not retract the committed result.
This is a local execution primitive, not a durable remote-job scheduler or a Router deployment API.


### Candidate validation has one acceptance rule

Across training, optimization, composed method leaves, and bound harnesses, `validateCandidate`
accepts by returning `undefined` synchronously and rejects by throwing. A promise or another
return value is an error, not an accepted candidate. Use a block body for side effects, rather
than returning the result of an assertion or array operation. Do asynchronous preparation before
calling the improvement API; keep measurement and held-out decisions in the existing evaluators.
The original callback remains part of execution identity, so centralizing its invocation does
not collapse distinct validator implementations into one cache identity.

### Historical provider workspace capture identity

A stored `ProviderWorkspaceCaptureReceipt.executionId` identifies the Runtime invocation and its artifacts.
Its `controlRef` separately names the admitted provider environment, session, execution and request digest.
Historical `workspaceRetention: true` inputs still require matching persisted, verified host receipts before reuse or cleanup; application JSON with similarly named fields grants no authority.
Missing receipts preserve the old source instead of silently clearing its obligation. Runtime no longer recaptures those sources through a client writer.

### Live supervisor observation

The existing `otel` recorder exports model and typed tool outcomes, authored budgets, exact admitted execution metadata and causal steer links through agent-trace-contract OTLP.
Configure its existing exporter for the Intelligence collector; export is queued and never awaited on the execution path.
`RuntimeTelemetryOptions.includeMetadata` and `includeEvalDetails` opt into free-form meter and error details; the default sends structural identity, status and measured usage only, and opted-in detail still passes through the existing redactor.
The `agent.execution` hook runs only after the exact dispatched admission is acknowledged by the durable journal; planned or refused dispatches emit none.
Each executed child has one private node stream, including Promise executors that produce no progress frames. Nested manager output uses that same node stream.
`readRootStream(runDir)` reads the root stream; `{ nodeId }` selects a child's stream. These records retain redacted text and tool progress independently of OTLP privacy settings.
Historical missing traces are not reconstructed by this producer change.

Native analyst assignments retain `sourceEvidenceRef` and pass trusted `sourceEvidenceRefs` to the worker factory. A managed reviewer whose authored profile grants `observe_agent` can read these exact envelope, output, and trace refs through the existing paged `observe_agent({outRef})` reader. Other refs remain denied. Profiles without that grant receive bounded excerpts and must leave claims about omitted evidence unassessed. No tool is added to an authored profile implicitly.

## Remote supervisor observation and provider peer mail

The coordination handle exposes `readOnly`, with its own URL and protected headers. Pass that endpoint to `connectRemoteSupervisor` from `/kernel` to list the complete owned tree, preserve parent identities and statuses, and read a selected worker's live output. The endpoint grants only the existing observation and journal tools; its credential cannot spawn, steer or stop work. Rotate credentials through the coordination handle. Never put these headers in a profile or journal.

`observe_agent` accepts `tree: true`, or a worker id with `events: true` and the previous event cursor. Live event pages are bounded and process-local. `reset` names a changed stream epoch, `historyExpired` names evicted history, and an unavailable page names absent capture. These are not durable transcript replay. The Runtime-owned journal and retained transcript remain authoritative for historical evidence.

Peer mail shares the existing coordination listener and its caller-supplied public route. Each worker gets its own unguessable capability path and only its own send/read tools. Provider workers receive that endpoint through `runtimeAttachments.mcp` and use the existing steerable session inbox, without changing the authored profile. Shared placement and options incompatible with steerable sessions fail before environment creation. A provider that does not advertise runtime MCP attachments is refused before environment creation. The public route must carry the peer paths as well as the manager endpoint. Runtime creates no tunnel. Tangle callers must also declare egress for the coordinator destination through Sandbox's existing egress policy. MCP attachment support does not grant network access; Sandbox's egress denial API identifies rejected destinations.

The provider-backed Sandbox adapter translates supported create fields into neutral input instead of forwarding the raw SDK request in `providerOptions`. Unmapped physical controls, backend overrides and the all-secret selector require the existing `mapCreateOptions` callback and otherwise fail before admission. Explicit caller provider options remain caller-owned; shared-box placement still refuses controls it cannot honor. Steerable provider session creates carry the existing worker attempt key; explicit caller keys take precedence. The adapter carries the creation profile into each subscription turn. A fresh call without a turn key receives one operation identity before dispatch; explicit keys and exact replay coordinates remain unchanged.

## Peer root audits and trace access

`supervise(profile, task, { peerAudit: true })` lets direct child managers read their sibling roots with `read_journal({ peerId })` and `observe_agent({ peerId, ... })`. The peer ID is the worker ID exposed by the parent's existing peer mail. Reads run through the peer's existing bounded, redacted tools. They grant no steering or write access, and do not change independent completion checks. Product tools receive `context.peerRootOwnerId` on each peer root and its descendants so their page owner can enforce writes separately.

`traceTools: false` removes `observe_agent` and `read_journal` from the root and every authored descendant, including profiles that explicitly request them. Omission keeps today's grants. A profile that grants `agent_runtime_coordination_run_graph` can start an agent graph as one subtask (`graphTools` in the capabilities). `superviseFleetCapabilities` from `/kernel` identifies support for data-only consumers before dispatch.
