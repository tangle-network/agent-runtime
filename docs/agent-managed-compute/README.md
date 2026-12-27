# Agent-Managed Compute

This directory is the canonical plan for agents that allocate, steer, and recover compute through `agent-runtime`.

## Verdict

The runtime supports single-owner SQL failover for retained provider runs.
It is not a general distributed workflow engine.

The core execution model is sound:

- An `AgentProfile` describes the agent.
- A `Scope` lets a driver spawn, observe, steer, and stop children.
- A `Supervisor` owns the shared budget and child lifecycle.
- An `Executor` runs one child on a selected backend.
- An `AgentEnvironmentProvider` exposes external compute and resumable sessions.
- MCP exposes coordination actions to an agent runner as native tools.

Retained provider children and managers can reconcile original invocations after a local coordinator restart.
Durable inputs, ordered admissions, content-addressed results, and usage records support that recovery.
New retained sessions use deterministic, bounded identifiers that are safe for provider workspace paths.
Recovery preserves the recorded session and execution identifiers and validates the original request material.
Recovery restores live descendant identities and queues their original reservations through the shared budget pool.
Funded descendants mount before their manager resumes; budget-deferred descendants stay visible without blocking the parent.
Managers and children then continue together through the existing Scope lifecycle.
Unresolved provider work remains uncertain until exact identity and completion can be established.

Remote MCP uses scoped credentials, bounded requests, and caller-provided network reachability.
Providers must advertise runtime MCP attachment support before receiving coordination tools beside the unchanged profile.
One-shot providers remain nonsteerable.

A provider with retained-run steering receives the instruction, its operation ID and the interrupt flag for the active execution.
Runtime checks the acknowledgement against the operation, execution and request digest.
A `queued` receipt records provider admission. A manager can also receive a pending instruction in an authorized coordination tool response, alongside the tool result or error.
An `offered` receipt records that the response flushed. Observer reads leave the instruction pending for its recipient.
The first inference input containing the instruction establishes when the model saw it.

A manager with `spawn_worker` can return a worker’s hand-in through `steer_agent`.
Send all findings for that worker together. An admitted return reports `outcome: "continuation-admitted"` and the next `workerId`. A `resume-pending` receipt reserves the round. The executor checks the native session again at dispatch.
Read `observe_agent({ workerId })` on that new ID for the execution evidence. Its `continuity.status` is `pending` while a return awaits proof. A verified provider return reports `same` with the environment and session IDs from the native dispatch and the previous worker ID. A verified fresh dispatch reports `fresh`. On loopback Bridge the proof comes from the native session mapping, a completed turn and the original directory identity. A lookup that identifies a different computer refuses the return before dispatch. A conflicting dispatch acknowledgement leaves the attempt unconfirmed because the provider may already have started it. In either case the lead can read the earlier hand-in and decide whether to assign a fresh helper.

Use that ID for the next review. Every hand-in keeps its own result and draws its next allocation from the same pool.
A coordinating helper can return after its child scope has closed. Its next input tells it that its old children have ended. A return opens a new coordination scope with a new worker ID and budget. Its previous accepted submission stays on the earlier round. Product services can use the trusted `continuedFrom` worker ID to look up the previous round’s resource binding when they authorize the new task or serve its tools.

Runtime’s automatic driver offers managed hand-ins for ordinary assignments on supported native harnesses. Graph subtrees, analyst runs and caller-supplied drivers keep their own continuation contracts. A managed return needs the same authorized profile, seat and native conversation. Bridge mounts the new scope’s coordination endpoint on the next turn. A dedicated provider renews its grant for the new scope using the previously acknowledged secret revision, or supplies a scoped bearer to the native turn when that harness supports it. On return, Runtime asks the selector for the original stage and account using the new worker ID. A temporary session limit waits. If the selector confirms that the account has exhausted its usage, the lead can read the reason and any known reset time with `observe_agent` on the returned worker ID. Budget admission can precede this account check. A change of workspace, seat or conversation closes the hand-in.

A seat selector requests the recorded account through `resumeSeatId`. A bare `{ resumeAt }` schedules another availability check. For confirmed account exhaustion, return `{ resumeAt, usageLimit: {} }` and include `usageLimit.resetAt` only when the account owner supplies a reset with a time zone. The pinned Sandbox selector combines reset and recheck times in `resumeAt`. A host using its account-broker response can carry the confirmed distinction into Runtime.

The original spawn key still reads the original result. An unkeyed `spawn_worker` with `continuity: "resume"` requests the latest settled worker of that profile under the same checks. If the workspace or conversation is unavailable, the refusal carries the saved assignment, output and available archive references. Earlier messages are available through the manager’s journal.

Loopback Bridge workers need an explicit `cwd`, the original directory, and a Bridge mapping to the same native conversation. For a dedicated Sandbox provider, pass the same Sandbox SDK client used to create the provider as `backend.reviewSandbox`.
The manager receives the judged result while the computer stops. The stop acknowledgement releases the running allocation. After that acknowledgement, one returning worker per run and provider asks for room. Its lead hears the first refusal. The wait doubles from one second to five minutes and honors a longer provider retry time. After a capacity refusal the worker moves behind the other waiters. When the shared wait expires the next worker tries its own computer, which may be on a host with room. Cancellation or a different wake error also gives the next worker its turn. An admission deadline or capacity window bounds the wait. Each waiting worker keeps one stopped workspace, subject to the provider's capacity and retention limits.
If a return exhausts its wait for capacity, the failed round releases the computer for deletion. The previous hand-in and its published files remain readable. Cancellation or scope join also releases the computer. The provider's stopped-workspace expiry defaults to 24 hours while a hand-in is held.
To preserve file evidence for handoff, the host can declare visible output paths in the provider’s existing `defaults.retain.paths`. The Sandbox stop receipt names their immutable revisions, which an authorized reader can retrieve after release. Files without a publication or a captured checkpoint have no archive reference.
A coordinator restart preserves the journal and result blobs. Returning a completed hand-in requires its original manager process. On final settlement the caller must supply a dedicated Sandbox client for the same service endpoint and account as the original coordinator. This is a caller precondition. Runtime records whether the worker used the original root provider and SDK client, checks the provider name on reopen, and matches the journaled hand-in intent to the native dispatch. The provider name alone cannot identify an account. Runtime stops that computer by its permanent Sandbox ID. This also covers a crash before the first filesystem lookup. An already stopped or absent computer needs only a read. A known filesystem incarnation must still match. A confirmed stop preserves the workspace under the provider's stopped-workspace retention policy. The run records the exact ID and observed state in `managed-worker-stop`.

An uncertain transfer, mismatched authority or unconfirmed stop leaves the provider and computer ID in `teardownUnconfirmed[].kept` for operator review. A running computer may still consume compute until its stop is confirmed. Cold settlement leaves the stored grant revision alone. The old coordinator can no longer renew its signed bearer, which expires at its original deadline. The stored grant entry continues to count against the account limit until the host deletes that entry.

To reproduce the three-return check, point `RUNTIME_BRIDGE_PACKAGE_ENTRY` at the installed public `index.mjs` from the [paired Bridge revision](../../tests/integration/runtime-failure-bridge.md) and run `pnpm exec vitest run tests/integration/settled-worker-rounds.test.ts tests/integration/managed-worker-hand-in.test.ts`. Both backends use a disposable Codex protocol fixture. The tests print the time from each correction to the next visible hand-in. The managed Sandbox case also compares the simulated provider charges with the lead’s recorded spend.

The file run lock coordinates local ownership and fences durable writes by acquisition generation.
`createFencedSqlRunContext` adds a SQL ownership lease, generation-checked publications, and a durable coordination log.
A second live process cannot acquire the run; after owner loss, a contender can take over without local files.
This requires a shared durable SQL service and a retained provider with idempotent create/dispatch.
External keyed effects must deduplicate at the effect site. Arbitrary unkeyed effects are not made exactly-once by SQL.
Live multi-provider recovery and generation-fenced remote steering remain separate validation work.
See [reliability.md](./reliability.md) for the supported recovery boundary and remaining distributed requirements.

## Product Definition

Agent-managed compute means an agent may decide at runtime to:

1. do work itself,
2. start one or more child agents,
3. choose their profiles and compute providers,
4. inspect progress and outputs,
5. send corrections or follow-up instructions,
6. stop or replace work that is failing,
7. preserve useful state across process failure,
8. finish only when an independent check accepts the result.

The runtime manages logical work, budgets, recovery, and records.

Compute providers manage machines, containers, sessions, process health, and placement.

MCP is the tool-facing control adapter.

MCP is not the scheduler or durable state store.

## Documents

| Document | Purpose |
|---|---|
| [current-state.md](./current-state.md) | What is implemented, what was tested, and what is only claimed. |
| [architecture.md](./architecture.md) | The converged execution model, package ownership, and target public API. |
| [reliability.md](./reliability.md) | Failure behavior, recovery rules, security, concurrency, and workspace safety. |
| [roadmap.md](./roadmap.md) | Dependency-ordered implementation plan with completion criteria. |
| [validation.md](./validation.md) | Tests, failure injection, live-provider runs, and benchmark acceptance targets. |

These six files are the only active planning documents for this effort.

The broader [runtime architecture](../architecture.md), [call-routing protocol](../agent-bus-protocol.md), [environment-provider implementation record](../research/environment-provider-adapter-spec.md), [context-lifecycle research](../research/smart-loops-context-lifecycle.md), and [interactive-session proposal](../research/interactive-sessions-spec.md) remain source references.

When a source reference conflicts with this directory about distributed readiness or implementation order, this directory wins.

The older [simplification tracker](../archive/simplification-plan.md) is historical and is superseded by [roadmap.md](./roadmap.md) for execution and API convergence.

## Source Document Ledger

This table tracks the existing documents that materially overlap this plan.

| Document | Classification | Use |
|---|---|---|
| [Runtime architecture](../architecture.md) | Current reference | Recursive agent model and package-wide architecture. |
| [Canonical API](../canonical-api.md) | Current reference | Shipped entry points and anti-duplication guidance. |
| [Execution model](../execution-model.md) | Current reference | Existing executor and driver behavior. |
| [Agent bus protocol](../agent-bus-protocol.md) | Current reference | Call-routing headers and depth controls. It is not durable coordination state. |
| [Durability owner map](../durability.md) | Current reference | One owner per durability primitive, recovery outcomes, and the acceptance answers. |
| [Environment provider adapter](../research/environment-provider-adapter-spec.md) | Current source | Provider contract and adapter implementation history. |
| [Context lifecycle](../research/smart-loops-context-lifecycle.md) | Current source | Long-run context and knowledge transfer research. |
| [Interactive sessions](../research/interactive-sessions-spec.md) | Historical input | Session UX and tmux exploration. Its completion checklist is not current acceptance evidence. |
| [Long-horizon agent map](../research/long-horizon-agent-map.md) | Historical input | Earlier product and control design. |
| [RSI atom masterplan](../archive/rsi-atom-masterplan.md) | Historical input | Earlier recursive-agent build plan. |
| [Simplification plan](../archive/simplification-plan.md) | Superseded plan | Earlier API and module inventory. |
| [`atom-mcp-e2e.mts`](../../bench/src/atom-mcp-e2e.mts) | Historical experiment | Useful prototype with stale tool names and incomplete result accounting. |

## Status Summary

| Capability | Current status | Evidence |
|---|---|---|
| Agent calls coordination actions through real HTTP MCP | Implemented in one process | `tests/kernel/coordination-mcp.test.ts` |
| Driver dynamically spawns, waits for, and selects children | Implemented | `tests/runtime/resume-aware-driver.test.ts`: scripted brain, real coordinator kill/restart and journal files; surviving child selection is checked. |
| Recursive driver starts another driver | Implemented | `src/runtime/supervise/driver-executor.ts`; `tests/kernel/nested-coordination-durability.test.ts` exercises nested managers through real HTTP MCP and files with scripted harnesses. |
| Shared budget and depth limits across a tree | Implemented | `src/runtime/supervise/budget.ts`, `src/runtime/supervise/scope.ts` |
| Provider-neutral compute adapter | Implemented | `src/runtime/environment-provider/provider-sandbox-adapter.ts` |
| One-shot delegation restart recovery | Partially implemented | `src/mcp/task-queue.ts` |
| Conversation turn restart recovery | Owned by Agent App's turn store; Runtime's `runConversation` is in-process only | `@tangle-network/agent-app/stream`, [durability.md](../durability.md) |
| Supervised tree restart recovery | Committed replay, retained children, and reconstructed nested managers with original reservations and finalizers | `src/runtime/supervise/supervisor.ts` |
| Durable cross-process coordination messages | Owner-scoped SQL side-log, replayed with original bus stamps | `tests/durability/sql-context-stores.test.ts` |
| Authenticated remote coordination MCP | Implemented; requires caller-provided reachable endpoint | `src/runtime/supervise/coordination-mcp.ts` |
| Concurrent coordinator failover | Fenced SQL claim, live-owner exclusion, SIGKILL takeover, and stale-owner rejection | `tests/durability/sql-run-context.test.ts`, `tests/durability/sql-run-store.test.ts` |
| One simple multi-round public API | Not implemented | `runConversation`, `runPersonified`, `runAgentic`, and `runAgentRounds` overlap. |
| Acyclic runtime and knowledge packages | Implemented | `agent-knowledge` imports no runtime code; `agent-runtime` owns the optional composition in `src/knowledge/`; direct release lines align, while transitive packages may retain internal copies. |

## Scope Boundaries

This work must not turn `agent-runtime` into a machine scheduler.

Each durable fact has one owner:

| Fact | Owner | Not owned here |
|---|---|---|
| Accepted run, turn and child identity; the orchestration journal; the run's owner lease and fencing generation; budgets, deadlines and keyed admission; the one accepted result | Runtime (`SpawnJournal`, `createFencedSqlRunContext`, `Scope`) | workspace bytes, processes, native transcripts |
| Named instance and project identity across host replacement and snapshot restore; the workspace (live, retained stopped, confirmed snapshot); the harness process; the native harness session and its resume | Sandbox: Orchestrator and Sidecar, with the harness session contract in agent-container [packages/cli-agent-registry/src/native-session-contracts.ts](https://github.com/tangle-network/agent-container/blob/main/packages/cli-agent-registry/src/native-session-contracts.ts) | run identity, budgets, results |
| Waits for time, a human or an external event; suspensions; the workflow outbox | Platform workflows: the run, suspension, timer and outbox stores. Runtime holds no timers. | executing agent work |
| Placement: which compute runs an admitted action | Platform `selectPlacement`, once, at admission | moving a live process, or changing the admitted harness or model |

Runtime keeps coordinates and receipts from the Sandbox, never a second copy of its state. A retained child records its environment and native session identifiers so recovery can reattach to the same execution, or report that execution as uncertain when that is impossible. Captured transcripts and workspace archives are evaluation evidence, not a recovery store.

Use existing provider systems for compute allocation and process lifecycle.

This work must not put knowledge policy into the runtime.

`agent-knowledge` remains the general knowledge engine, and an agent may use it as a tool or work product during a run.

This work must not create another profile format.

`AgentProfile` remains the portable description of agent behavior.

This work must not promise exactly-once network delivery.

It must provide idempotent commands, deduplicated events, and one accepted terminal result.
