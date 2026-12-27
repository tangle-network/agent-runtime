# @tangle-network/agent-runtime

Give an agent a task, check what it produced and see what the run cost. For example, a worker can write a file and your app can read it back before accepting the job.

[Run a local example](#start-here) or [delegate a file to a model](./examples/delegate/). To add Runtime to an existing project, install the packages together.

```bash
pnpm add @tangle-network/agent-runtime @tangle-network/agent-eval @tangle-network/sandbox
```

## What belongs here

- **Exact execution** — one declared harness, provider, model, tool surface, and profile must be the execution that actually runs.
- **Agent control** — turns, tool loops, retries, supervision trees, graph traversals, steering, cancellation, and durable resume.
- **Truthful accounting** — outputs, failures, tokens, dollars, timing, traces, materialization receipts, and provider identity remain observed facts; unknown never becomes zero or success.
- **Independent completion checks** — a worker is delivered because a check passed, not because the worker said it finished.
- **A narrow improvement boundary** — Runtime can hand a frozen profile surface to a complete optimization method, then independently re-measure the selected candidate on a final-test partition. Search and activation remain detached.

`@tangle-network/agent-eval` owns scoring, statistical comparison, analyst contracts, and optimization-method interfaces. `@tangle-network/sandbox` owns isolated execution. These packages release independently; compatibility is proven through packed-consumer tests rather than by pretending they are one package.

## What does not belong here

- paid benchmark campaigns, result archives, or claims that a method improves a real benchmark;
- benchmark-specific proxy rewards presented as task success;
- successive generations of research scripts or one-off experiment dashboards;
- a second optimizer, evaluator, agent loop, or sandbox implementation hidden in an example.

Runtime keeps compact integration fixtures. Research questions and preregistrations belong in Discovery; reproducibility campaigns and long-horizon value evidence belong in Discovery Lab.

## Start here

From a checkout of this repository, run a worker that returns a one-line release note. It uses an in-memory script, so you can verify your setup without an account or a model charge.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm tsx examples/quickstart/minimal.ts
```

Look for `decision: done` after one iteration. Then try [a worker that writes a file](./examples/delegate/). That example uses a paid Router key and checks the file on disk before accepting the result.

## Where the run lives

For storage you control, [supply a store adapter](./examples/runtime-run). The example uses an in-process store. For a session a provider can resume, see [retained runs](./examples/retained-run).

This package runs the declared profile and records the attempt. `@tangle-network/agent-interface` is the profile contract. `@tangle-network/agent-eval` scores and compares. `@tangle-network/sandbox` owns the isolated box, and the Sandbox orchestrator owns session durability for that box. `@tangle-network/agent-knowledge` owns the source-backed knowledge base. `@tangle-network/agent-app` is the product shell for chat, billing, and the tool side channel, and it calls these exports. Discovery owns research campaigns and result archives. Who durably owns each record is [`docs/durability.md`](./docs/durability.md).

The words profile, task, attempt, environment, and completion are the table below. A resumed task brings its settled record, artifacts, and identity. Harness continuation stays with the native session. A result lasts in the store configured for that run. An external effect the record leaves unconfirmed is reconciled at that effect's boundary.

After coordinator loss, a reopened run stops a settled managed worker's Sandbox by the permanent ID recorded in its hand-in intent. The caller must reconnect the original Sandbox service endpoint and account. Runtime checks the recorded provider name, the dedicated backend used by the worker, and the exact native dispatch. It records whether that computer is stopped or already absent. Uncertain ownership or an unconfirmed stop leaves the computer ID in `teardownUnconfirmed` for the operator. Cold settlement preserves the workspace and its stored grant. Credential renewal ends with the old coordinator, and the issued bearer expires. The host must delete the stored grant entry to free its slot in the account’s grant quota. [Managed worker hand-ins](./docs/agent-managed-compute/README.md)

Discovery's runner is one consumer that keeps its own coordinator and imports the published `/kernel` and `/durable` subpaths. Agent App declares the runtime majors its chat shell accepts; a major outside that range is a change in Agent App.

## Quickstart: scripted, no credentials

In [the local example](./examples/quickstart/minimal.ts), the worker returns a fixed note. The driver decides when to stop.

```ts
import type { AgentProfile } from '@tangle-network/agent-interface'
import {
  inProcessSandboxClient,
  runAgentRounds,
  type TerminalDecision,
} from '@tangle-network/agent-runtime/kernel'
import type { SandboxEvent } from '@tangle-network/sandbox'

const profile = {
  name: 'note-writer',
  harness: 'cli-base',
  model: { provider: 'scripted', default: 'scripted/note-writer' },
} satisfies AgentProfile

const worker = inProcessSandboxClient({
  onPrompt: (): SandboxEvent[] => [
    { type: 'result', data: { result: { note: 'Shipped one-click restore.' } } },
  ],
})

const result = await runAgentRounds({
  task: 'Write a one-line release note for one-click restore.',
  driver: {
    plan: async (task, history) => (history.length === 0 ? [task] : []),
    decide: (): TerminalDecision => 'done',
  },
  agentRun: { profile, taskToPrompt: (task) => task },
  output: { parse: (events) => events },
  ctx: { sandboxClient: worker },
})

console.log(`decision: ${result.decision} — ${result.iterations.length} iteration(s)`)
```

## Bounded tasks under caller-owned policy

`@tangle-network/agent-runtime/task-queue` exports `runTaskQueue`. Its `take(activeIds)` callback returns a ready task with a stable identity, or `undefined` when no task is currently ready; asynchronous admission can persist a checkpoint before execution starts. The iterator yields native fulfilled/rejected settlements in completion order. Returning or throwing from the consumer stops admission and awaits already-started tasks. The caller owns readiness, cancellation, retry, persistence, and interpretation of failures.

Runtime uses the same primitive for round batches and concurrent sandbox lineage work. It does not turn application tasks into agents or impose a graph policy.

## Shared workspace memory and files

`@tangle-network/agent-runtime/workspace-store` is one versioned store per tenant that every executor shares. `WorkspaceStore` holds path documents (`/memories/workspace/<id>`, `/memories/members/<memberId>/<id>`, `/knowledge/**`, `/files/**`); every write is a compare-and-set on `revision` (`ifRevision: null` means the path must not exist) and a mismatch throws `WorkspaceConflictError`. Delete erases content and bytes and keeps a tombstone for erasure audit.

`createMemoryTools` (`memory.remember`, `memory.recall`, `memory.forget`) and `createFileTools` (`files.list`, `files.read`, `files.write`, `files.delete`, `files.search`) return plain tool objects that mount in-process or behind an MCP endpoint. Identity comes from the host's trusted `activeTurn()`, never from arguments; `defaultMemoryPolicy` decides authority and takes the product's `admit` content hook. `renderPinnedMemory` renders the per-turn pinned block deterministically. `createInMemoryWorkspaceStore` is the reference adapter; a persistent adapter runs `workspaceStoreContractCases` or `runWorkspaceStoreContract` to prove the same behavior. The module has no `node:` imports.

## The core vocabulary

| Word | Meaning |
|---|---|
| **profile** | The complete behavioral declaration: harness, provider/model, prompt, tools, MCP, permissions, resources, hooks, and subagents. |
| **task** | The caller's unit of work, passed to `runAgentRounds` or returned by `runTaskQueue`'s `take`. |
| **attempt** | One execution of that work: one driver attempt, or one fresh worker inside a round. |
| **environment** | The provider box for an attempt, named by provider and environment id. No id means nothing was named. |
| **worker** | An agent that performs one assigned unit of work. |
| **driver / supervisor** | An agent or deterministic policy that observes work and decides what happens next. |
| **verdict** | An independently produced validity/score record. |
| **harness** | What drives the profile. `cli-base` is direct model execution; `claude-code`, `codex`, `opencode`, and `prime` run agent harnesses. The complete vocabulary is `HarnessType` in `@tangle-network/agent-interface`. |
| **completion** | The caller's check on the settled result. |
| **delivery** | A settlement that passed that check. |

## Choose a front door

The scripted quickstart is the first run. Open another row when its shape is the one you already have.

| Front door | Use it for | Runnable example |
|---|---|---|
| `runAgentTaskStream` | one agent turn and a normalized event stream | [`stream-a-turn`](./examples/stream-a-turn) |
| `handleChatTurn` | one streamed HTTP chat turn plus persistence | [`chat-handler`](./examples/chat-handler) |
| `runToolLoop` | a model calling tools until it answers or stops | [`tool-loop`](./examples/tool-loop) |
| `startRuntimeRun` | one durable run record and cost ledger | [`runtime-run`](./examples/runtime-run) |
| `runAgentRounds` | caller-authored plan/decide loops | [`quickstart`](./examples/quickstart) |
| `supervise` | a manager agent driving workers under one budget | [`supervise`](./examples/supervise) |
| `runGraph` | a fixed topology expressed as data | [`graphs`](./examples/graphs) |
| `startRetainedRun` | work that must outlive the initiating process | [`retained-run`](./examples/retained-run) |
| `improve` | a detached candidate plus an independent final-test comparison | [`improve`](./examples/improve) |

Five mechanisms continue interrupted work; choose by what died:

- HTTP connection: reconnect with the same execution identity.
- Same live box, next turn: continue the sandbox session.
- Coordinator process: `supervise({ runDir })`.
- User conversation: Agent App's turn store. `runConversation`, exported at the package root, runs in-process.
- Initiating process: a retained run owned by the provider.

## Truthfulness before value

Runtime's release gates prove that the declared profile reaches the selected backend, provider identity is read back when available, in-band failures cannot settle as empty success, budgets reconcile, resume identity is stable, and packed consumers can install the supported package cohort.

A profile requesting subscription credentials reaches the provider on creation and every new turn.
This includes a new invocation after a typed quota refusal and a cold lookup of the retained environment.
The provider's account owner binds that turn's credential; Runtime keeps the original deadline, logical node, and native session.
Exact replay retains the admitted request, including older admissions that relied on the creation-time profile.


Those gates are integration proofs. Benchmark reproduction, including the official optimizer bridge, is [`bench/HARNESS.md`](./bench/HARNESS.md). Analyst quality belongs outside this repository.

### The conformance manifest

Each release candidate carries one manifest beside its packed archive: `agent-runtime-conformance-manifest.json`, uploaded with the `.tgz` by `publish.yml`.
The same artifact retains the raw `cohort-report.json` used to verify that manifest.

`release/cohort.json` is the single source for the exact Interface, Eval, and Knowledge source releases used by CI and publication.
Update each version and full source commit together when the dependency cohort changes.
The packed-cohort check rejects an archive whose package version or source commit differs from this file.

The manifest names, for this exact archive, what its own conformance tests proved:

- the package name, version, source commit, and packed-archive sha256;
- the first-party cohort the archive was verified with, as `verify-packed-cohort.mjs --report` recorded it;
- the Sandbox peer range and the exact Sandbox versions a packed consumer was installed against;
- one entry per owner-named capability — retained run control, session replay, cancellation acknowledgement, native continuation, recursive observation, cleanup settlement, interaction response acknowledgement, and context transfer — with `supported`, `unsupported`, or `unproven`, the conformance scenario, the result digest, and every test file and case that produced it.

A capability whose declared cases do not all pass is `unproven`, never a pass. Two capabilities are `unproven` today and stay that way until behavioral evidence exists: **interaction response acknowledgement** (only a refusal path is covered — the acknowledged response and its replay are not) and **context transfer** (the retained Runtime path is covered, but no provider test drives a portable context between environments). A missing capability never fails an install; a consumer that needs one asks for it explicitly.

The capability-to-test map is the one hand-authored file, `conformance/capabilities.json`. Everything downstream of it is mechanical: the emitter runs the named tests, records what they reported, and content-addresses the record. Canonical JSON and hashing come from the published `@tangle-network/agent-eval` package, so the manifest has one canonical-JSON owner rather than a private one.

```bash
# emit (publish.yml does this after packing)
node scripts/emit-conformance-manifest.mjs \
  --tarball <archive.tgz> --cohort-report <cohort.json> --out <manifest.json>

# verify — recomputes every digest, reads no workspace source
node scripts/verify-conformance-manifest.mjs <manifest.json> \
  --tarball <archive.tgz> --cohort-report <cohort.json> --source-root .

# a consumer requiring specific capabilities fails closed on anything not supported
node scripts/verify-conformance-manifest.mjs <manifest.json> --require session-replay --require cleanup-settlement
```

Consumers map their own release-check names onto these capability keys locally. Runtime does not learn a product's check vocabulary. Where a key overlaps the `@tangle-network/agent-provider-testkit` conformance vocabulary, the scenario reuses that testkit name (`control-claim-accepted`, `reconnected-replay`, `stop-accepted`, `verified-native-continuation`, `cleanup-dependency-order`, `same-response`, `accepted-transfer-receipt`), so the two vocabularies stay one.

Changing the packed bytes, the cohort identity, a recorded scenario result, or the bytes of an evidence file invalidates verification; `scripts/conformance-manifest.test.mjs` proves each of those four mutations is rejected, and that identical inputs reproduce one digest.

## Other supported surfaces

- **Durable pursuit observer** — append-only third-person supervision records and projections: [`docs/api/durable.md`](./docs/api/durable.md).
- **Knowledge improvement jobs** — candidate copies and measured activation boundaries: [`docs/improve.md`](./docs/improve.md).
- **MCP** — delegation and live coordination tools under `/mcp`.
- **Telemetry** — Runtime hooks and OpenTelemetry GenAI spans.
- **Live operations** — `agent-runtime-top` for observe, steer, and cancel.
- **Intelligence integration** — the `/intelligence` adapter remains available, but it is not on Runtime's critical release path.

## Repository map

- [`examples/README.md`](./examples/README.md) — the compact learning path. Examples prove APIs, not benchmark superiority.
- [`docs/canonical-api.md`](./docs/canonical-api.md) — “I want to X → use Y.”
- [`docs/api/primitive-catalog.md`](./docs/api/primitive-catalog.md) — generated public surface.
- [`docs/improve.md`](./docs/improve.md) — exact improvement, proposal, review, and activation contracts.
- [`bench/HARNESS.md`](./bench/HARNESS.md) — supported integration and benchmark entry points, plus the evidence-level rules.
- [`docs/STABILITY.md`](./docs/STABILITY.md) — stability promises.

## Contributing

```bash
pnpm i
pnpm build
pnpm test
pnpm lint
pnpm typecheck
pnpm docs:check
```

A new example must demonstrate a public entry point that no existing example already teaches. A new benchmark script must either be a reusable adapter/integration fixture or live in Discovery Lab with a preregistration and result receipt.
