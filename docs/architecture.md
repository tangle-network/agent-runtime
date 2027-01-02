# Architecture — The Spine

> **In plain terms:** This is the internal design document for agent-runtime — how the system works under the hood, written for developers who will build on or extend the package and want the big picture before reading code. The single most important idea: the whole system is made of one repeating building block — an agent that looks at its progress and the budget left, then picks the best next move (keep working, try several approaches at once, get a second opinion, run a check, or stop). That same block nests inside itself to form a tree, and the system is designed to get measurably better at those decisions the more it runs. Everything below explains that one block and how it improves.

> **One agent pattern, repeated into a tree. Every node makes a decision that balances several goals at once. Two timescales run in parallel, and the slow one — the system getting better from run to run — is the real product.**
>
> This doc is the single spine that unifies
> `docs/learning-flywheel.md` (the theory + the moat) and
> the `@tangle-network/agent-eval` design docs (the
> optimization-time engine). Where this conflicts with another doc, **this
> wins**. If you are an agent in another repo building a new benchmark: **read
> §1, §6, §9 — you only write an adapter, never a new loop.**
>
> **Live status and every measured number live in the untracked `.evolve` run record and the
> memory ledger — this doc is timeless mechanism.** The coherence stress-test + the
> Gate-A definition: [architecture-interpretations.md](./architecture-interpretations.md);
> the dependency-ordered build plan: [agent-managed-compute/roadmap.md](./agent-managed-compute/roadmap.md); the evidence
> map + portfolio: [docs/research/optimization-space.md](./research/optimization-space.md).
> Doc map: [docs/README.md](./README.md).

---

## 0.5 What we are building, and what "better" means (the four claims)

Four claims define the system. The sections below are mechanism in service of these;
if a section drifts from one of these, the claim wins and the section is wrong.

The target is a persistent research and engineering system that completes complex software and produces independently checked research.
It can revise its methods, tools, and organization, then retain changes that improve later work.
Recursive self-improvement includes improving how those changes are discovered and tested.
Domain specialists can succeed without generalizing outside their intended tasks.
A domain learning process can repeatedly improve specialists and its working evaluations across many rollouts and objectives.
A meta-agent can improve that process and learn to construct effective learning processes in other domains.
The reusable knowledge can be how to learn, even when the resulting specialists remain domain-specific.

1. **The atom is a decision, not a spawn.** At every level an agent faces the same
   question: given the solution so far, the feedback so far, and the budget left, what
   is the best next move — *keep working · branch · split · get a second opinion · run
   a check · stop*? Spawning a child is **one** of those moves, never the primitive.
   The recursion is decisions all the way down (§1).
2. **"Best" is a vector, not a scalar.** A good result is correct AND fast AND secure
   AND cheap. Success is **multi-objective**; we do not collapse it to one number until
   forced to. Today every judge returns a single `score` — that is the **gap to close**,
   not the design (§6, §5).
3. **Each objective needs evidence with explicit limits.**
   Clocks measure elapsed time; tests exercise specified behavior; scanners detect specified security failures.
   Passing a check establishes only what that check covers.
   Research can require proof checking, independent replication, or new experiments when no answer key exists.
   Agents can author working checks, while independent assessment tests the final claims and records unverified assumptions.
   The quality and cost of that evidence are part of the research problem.
4. **Measure improvement at the level being changed.**
   A specialist improves on fresh tasks within its domain.
   A domain learner improves when it reliably produces better specialists, working evaluations, or research outcomes.
   A meta-agent improves when its learning decisions produce better domain learning processes.
   Transfer of a learning process to new domains is a further claim; specialist transfer is optional.
   Each claim needs independent evidence and complete resource accounting over its declared horizon.
   The within-run comparison (Gate A) and across-run comparison (Gate B) test specific claims, not the entire product.

---

## 1. The atom — one agent, one decision, recursively

> Drawn, with `file:line` anchors, in the picture book: §13 below.

There is exactly one primitive: an **agent** = an `AgentProfile` (who/what it is) +
a **harness** (how it runs — a coding harness in a sandbox: claude-code / codex /
opencode), executing inside a **`Scope`**. `driver`, `worker`, `selector`,
`coordinator` are **roles** — a profile + which tools it holds — never separate types.

The harness already owns the loop, tool-calling, sub-agent spawning, and the native
idioms (*parallelize*, *ultrathink*, *dynamic-workflow*). **We do not write an
execution loop or a topology DSL.** An agent does one thing the runtime cares about:
at each step it **makes a decision** — keep working · branch · split · get a second
opinion · run a check · stop — and acts on it (§0.5.1). The decision that *grows the
tree* is `spawn`, carried over **MCP**: it creates a **child agent** (its own profile
+ harness, its own `Scope`). The child runs its own agentic process; the parent
**observes / steers** it through the same MCP, in **natural language**, while the
coordinator is alive.
Spawn is one move among several, so topology is not an opcode set — it **emerges** from
the decisions:

```
a loop          = an agent that steers ONE child across turns
best-of-N       = spawn N children, pick the best         (the SELECTOR role)
coordinator     = spawn N, steer, select
driver-of-driver = a child whose profile is itself a coordinator — free, by recursion
```

`Scope.spawn` is the recursive boundary; the journal makes completed settlements replayable.
Recovery restores retained child identities before the coordinator admits new work.
Recovery preserves existing liabilities and queues only the additional funding it needs.
Funded nested managers restore their descendants before acting; deferred managers remain visible while the parent resumes.
Parents and children resume together through Scope, including reconstructed nested managers.
Provider managers can recover their original invocation and reuse an accepted result.
Recovery preserves unresolved work when the provider cannot prove its identity or completion.
The file run lock coordinates one local owner and fences its durable writes by acquisition generation.
Shared-SQL ownership remains the cross-host lease path.
**This recursive execution tree is the execution substrate, not the success criterion.**
The product succeeds when retained learning improves future outcomes under the resource and
verification conditions in sections 0.5 and 9. More nodes or more machinery do not establish that.
The three things we own
are small: (1) the **MCP** the agents share (`spawn · observe · steer · stop` +
`define_check · run_check`); (2) the **profiles** (markdown — the only customization;
"Drew" is one); (3) the **orchestrator** (`src/runtime/supervise/` — `Scope` + the
conserved budget pool that makes equal-compute true for the experiment). `runAgentRounds` /
`toolLoop` are **one execution backend each, not the center** — they, MCP delegation,
and `Scope.spawn` all *produce* the same lifecycle stream (§1b).

**Checks are data, not code.** A trace-**analyst** (a lens over a trace), a **judge**
(scores an output), and a **verifier** (a deployable check — runs tests/SQL/a command)
are one shape: `{ kind, spec }`. We *seed* the benchmark's verifier + base lenses; the
agent driver **creates and updates** the check it needs on the fly via `define_check`,
and runs it with `run_check`. There is no fixed analyst registry.

The **judge is not in the tree.** It is external, write-only, and scores only the
chosen final output for evaluation — never an input to a steer or a selection.
**Three checkers, kept distinct:** an **oracle** (the answer key) is banned from
selection *and* steering; a **verifier** (a sound deployable checker) is *allowed* in
both — it is what depth/continuation needs; the **write-only judge** (offline corpus
scorer) is banned from steering only. (Enforced: the trace-derived-findings firewall —
an analyst may not cite the score/verdict metric; `assertTraceDerivedFindings`.)

## 1b. The lifecycle stream — the one observability + extension surface

Every execution backend emits one **agent-centric event stream** (`src/runtime-hooks.ts`,
merged #162/#163): targets `agent.{run, turn, tool_call, spawn, child, plan, decision}`
× phases `{before, after, error, event}`. `runAgentRounds`, `toolLoop`, **and the `Scope`
spawn/settle boundary** are **producers** — `Scope.spawn` emits `agent.spawn` (child id,
label, runtime, budget, depth) and child settlement emits `agent.child` (status, score,
reason, spend), threaded in through `SupervisorOpts.hooks`. Developers attach via
`defineRuntimeHooks` / `composeRuntimeHooks` at the **execution/spawn boundary** — never
on the `AgentProfile`, never coupled to one backend. This single stream is the
opencode-style extension surface *and* the live projection of the recursive agent tree —
each node's status, steps, child count, and deployable score. The journal stays the durable
record; the hook stream is its live projection (both agree).

Child settlement refreshes nested budget leases after its terminal journal write,
then captures the existing `BudgetReadout` in the `agent.child` payload's `budget`.
The event's `parentId` identifies the scope that owns this pool, `payload.childId`
the settled child, `runId` its journal tree and `stepIndex` the settled cursor sequence.
Its timestamp is the readout observation time; `payload.settledAt` keeps the terminal
record's time. `FileObserverJournal` durably retains this detached observation.
Compare it with the independently declared pool cap while keeping live reservations
separate from committed work; an unknown flag remains unknown.

---

## 2. Two timescales, one machinery (the unification)

The same `Agent` loop runs at two timescales.

| | **Inference-time** (per task) | **Optimization-time** (across scenarios) |
|---|---|---|
| Goal | get *this* answer right now | improve a *surface* (prompt/code) to ship |
| Steer output | ephemeral next-shot context | a persisted candidate surface |
| Anchored by | the judge scores the answer | `heldOutGate` on a holdout set → PR |
| `act → Program` is | a steer over the worker's next shot | a candidate generator (worktree) |
| Where it lives today | the agent-driver over the `Scope`/`Supervisor` (`createCoordinationTools`) + `runAgentic`/`defineStrategy`; the `runAgentRounds` kernel is one leaf backend | `improve()` + a complete agent-eval `OptimizationMethod`; code candidates use Runtime-owned worktrees |

Both are *"a loop whose step contains a loop"* — `driver↔worker + analyze +
propose`. The recursive `Agent` makes them the **same node** at different
settings: `act→Program` is an ephemeral inference-steer **or** a persisted
surface candidate. **The gap we must close: run the ANALYZE→PROPOSE intelligence
at inference-time, on benchmarks** — not only at optimization-time.

**Which curve is success.** The inference-time column makes the **solution** climb
within a run; the optimization-time column makes the **decision policy** climb across
runs — and *that across-run slope is the success criterion* (**Gate B**, defined in
[learning-flywheel.md](./learning-flywheel.md)). The within-run question — *does a
trace-fed driver beat a blind same-compute baseline under a non-oracle selector at equal
compute* (**Gate A**, defined in
[architecture-interpretations.md §5](./architecture-interpretations.md)) — is a separate,
narrower diagnostic governed by the experiment scope in §9.
Live results for both gates: the untracked `.evolve` run record + the memory ledger.

---

## 3. The configurable driver (the cost dial)

`mode` + the prompt give a continuous dial, already realized as
agent-eval/agent-runtime *generators* ("the same operation at two settings of the
cost dial, not two separate drivers"):

| Setting | What the driver does | Sandbox? | Existing impl |
|---|---|---|---|
| **told / `llm-call`** | one call: `context(trace+findings) → directive` | no | `reflectiveGenerator` |
| **leads / `sandbox-agent`** | a harness in a worktree that can use tools, **call or author trace-analysts**, **re-run analysis over the logs**, even **change code**, then emit the steer/surface ("auto-research") | **yes** | `agenticGenerator` |
| text-only baseline | mutate the surface text into N variants | no | a `defineStrategy` variant (`src/runtime/strategy-author.ts`) |

The sandbox-agent driver **runs in a sandbox/worktree** so the repo never accretes
its scratch work. Its prompt can be prescriptive ("use this directive") or
open ("here is how to call/create trace-analysts; run them over these logs; do
whatever you need; produce the next steer"). **Breadth/depth knobs:**
`populationSize` (= `fork`) and `maxImprovementShots` (= loop depth).

---

## 4. Trace-analysts are the reviewers (`f(trace)`)

Analysts review **what the worker DID** (its trace: searches, sources, tool
calls, code) and emit structured `findings` → a research report. The driver
**consumes** the findings (or, in sandbox mode, runs/authors the analysts
itself). This is the external, specific feedback the self-correction literature
says is the *necessary* ingredient (§10).

**The firewall (observations, never verdicts):** a steer may report what the
agent *did* (cite a span/event/artifact); it may **not** carry the judge's
verdict. Provenance — not evidence presence — is the discriminator. Drawn, with
the enforcing code, in §13.3 (`assertTraceDerivedFindings`).

---

## 5. Optimization at each learning level

The optimizer `O` improves any `Agent`'s `context`+prompt and the program shape,
from the shared corpus, **held-out gated** (train ∩ selection ∩ final test = ∅, enforced by
`compareOptimizationMethods`). Official GEPA runs through `officialGepa(...)` with an explicit
recipe and evaluation ID. This is the **outer flywheel**: the controller is learned,
not hand-written. Optimize against the **multi-objective vector** (§0.5.2) — *correct,
fast, secure, cheap* — Pareto, **not** a pre-collapsed scalar; each component is graded
by its own deployable checker (tests · clock · scanner · cost meter), with the external
write-only judge as an independent check on the *correctness* axis.
That check still requires validation against the domain objective; a fixed score can remain an inadequate proxy.
**Status:** the loop today carries a single `score` per attempt (§6's
`adapter.judge`) — collapsing the vector at the boundary is the open gap to close before
the optimizer can trade objectives honestly.
Candidate surfaces include complete profiles, executable strategies, working evaluations, curricula, and the learning method itself.
Use the current evidence ledger to choose a method and experiment for the intended domain and objective.
A result for one coordinate or task family does not decide the value of every other learning process.

---

## 6. Benchmark = adapter (the cohesion law)

> **The loop, driver, analysts, corpus, GEPA, selector, and SOTA-comparison are
> shared and benchmark-agnostic. A benchmark contributes ONLY an adapter. No
> benchmark forks its own loop.**

An adapter supplies exactly:
- **task loader** (`loadAll`; the adapter is agent-eval's `BenchmarkAdapter`, so `loadDataset(split)` serves the same tasks),
- **worker profile** (the agent + sandbox backend that does the task),
- **judge** (deterministic, or verified-stable LLM; external/write-only). Today it
  returns agent-eval's `{passed, score}` on the *correctness* axis. The target contract is
  a **verdict vector** — one component per objective the task exposes (correctness via
  tests, latency via a clock, safety via a scanner, cost via the meter), each its own
  deployable checker (§0.5.2-3). Where a bench only has correctness, the vector is
  length-1; that is a property of the bench, not a reason to bake the scalar into the
  spine.
- **SOTA reference** (the number/method we must beat).

Everything else is the shared spine. This is the rule that kills *"built once,
used never"*: SWE-bench, FinSearchComp, Terminal-Bench, CAD-bench, … all run the
same atom. If you find yourself writing a new `*-loop.ts`, stop — you want an
adapter + the shared loop.

**Corollary — `bench/` holds ZERO drivers and ZERO abstractions.** The driver, the
surface an agent runs over, the worker-leaf, and the MCP all live in the library
(`src/`). `bench/` is a thin experiment consumer: adapters + "launch the one driver at
a profile" + score via the corpus/gate. A "blind control" is not a bench driver — it is
the one agent with a `blind` decider; the equal-compute guard is experiment infra. If
`bench/` grows a driver or a surface abstraction, that is the smell that the library is
being squatted on.

---

## 7. The corpus + external judge (the substrate)

- **Corpus:** every run, every benchmark, writes full `RunRecord`s
  (`state · steer · trace · output · verdict · cost`) to one durable, queryable
  store. This is the only improvement signal; boolean scorecards delete the fuel.
- **Three distinct checkers — keep them separate (this distinction is load-bearing):**
  - **ORACLE** (the answer key / gold label / "any-pass"): knows the answer.
    **Banned from BOTH selection AND steering** — using it is the cheat the gate guards against.
    It is an eval-only upper bound (`oracle@k`), never available in deployment.
  - **VERIFIER** (a sound *deployable* checker — unit tests, SQL/state verifiers, `adapter.judge`
    when deployable): checks an answer without knowing it a priori. **ALLOWED in both selection and
    in-loop steering/continuation** — this is exactly what depth/continuation needs (a worker checks
    its own work and continues). selector ≠ oracle does NOT forbid the verifier.
  - **WRITE-ONLY JUDGE** (the offline corpus scorer): the anchor against Goodhart.
    **Banned from steering only** (the trace-derived-findings firewall) — it scores the corpus, it
    never feeds a steer or a selection.
- **Selector (distinct):** the deployable, learnable component that picks among candidates at
  inference (vote / verifier-rerank). A verifier-grounded selector (`verifierGroundedSelect` in
  `bench/src/selector.ts`) is implemented.
  Consult its dated experiment records and subsequent corrections before making a capability claim.
  Final assessment remains separate from the policy that chooses an answer.

---

## 8. The moat (honest)

The technical bet includes specialist capability, repeatable domain learning, and agents that improve how learning processes are constructed.
Accumulated experiment records and executable learning procedures can improve future domain work.
Those procedures can also transfer to other domains without requiring the specialists they produce to generalize.
The value and transfer of each learned procedure require their own evidence.

---

## 9. Build order and experiment scope

Choose the smallest complete experiment that can test the claimed advantage.
The mechanisms below are experiment options; an earlier option winning is not a prerequisite for testing a later option.

1. **Atom instance, inference-time.** Driver (`llm-call`, fed by a trace-analyst
   report) steers a worker over k shots; a **selector** picks the answer
   (no oracle). Measure vs `random@k` **and SOTA** on a **stateful, deployable-checker
   bench** (EnterpriseOps-Gym / commit0 / swe-bench) — a domain that can exhibit depth.
   FinSearchComp is a **negative control only** (its LLM judge is non-deployable and its
   one-shot artifact structurally cannot exhibit continuation — the rung-0 "steering loses"
   result is bench-specific, not domain-general). Status: see the ledger
   (the untracked `.evolve` run record).
2. **Give the driver execution access through `sandbox-agent` (auto-research).**
3. **GEPA** the driver/analyst `context`+prompts, held-out gated.
4. **Composition lift** — `fork`/coordinator/nested (driver-of-drivers).
5. **Domain learning and meta-learning** — repeatedly improve specialists and working evaluations; separately test learning-process reuse in new domains.

Test combinations when the claimed benefit depends on interactions between delegation, retained knowledge, continued work, or learned decisions.
Remove components in controlled comparisons to identify their contribution.
An isolated component losing does not establish that the combination cannot help.

Measure the hardest independently checked work completed, results across resource budgets, and improvement across successive projects.
Evaluate working-evaluation changes against independent outcomes and their effect on subsequent learning.
Use fresh tasks within a domain for specialist and domain-learning claims; use fresh domains for learning-process transfer claims.
Use equal actual resources within each comparison and keep model versions and task difficulty controlled.
Report learning costs separately and include them in total costs over the declared project horizon.

Reject a mechanism only within the conditions tested.
The task must exercise the conditions where an advantage is claimed.
The mechanism must run observably, and the assessment must detect the smallest useful effect.
Use enough paired cases and a declared stopping rule to support the decision.
When those conditions hold and the effect is below the useful threshold, reject or simplify that mechanism for those conditions.
If a test condition is missing, record what remains untested and name the missing condition before further work.

---

## 10. What the literature says (grounding)

- **Intrinsic self-refine DEGRADES** on hard tasks — Huang 2023 (ICLR'24, GSM8K
  −2pp / HotpotQA −2.5pp under self-correction), Kamoi 2024 (TACL: *no* fair-
  setting self-correction gains on general tasks), Stechly 2024 (collapse without
  a sound external verifier). **This predicted our negative result.**
- **Parallel sampling + a sound selector WINS** — Brown 2024 (*Large Language
  Monkeys*: coverage scales log-linearly, converts to accuracy with a sound
  selector); Wang 2022 (self-consistency); Lightman 2023 (verifier-rerank).
- **Parallel > sequential on HARD problems** — Snell 2024 (compute-optimal
  test-time scaling); revision only helps when the model is already close.
- **For QA, the refinement that works is external re-search-to-verify** —
  CRITIC / FLARE: re-ground specific claims in fresh retrieval. ⇒ the driver must
  **re-investigate**, not self-critique.

Net: a strong inference program = **fork (diverse parallel) + grounded steer
(analyst report, re-search, negative constraints) + selector-select**, with
sequential steer used sparingly.

---

## 11. Empirical status — lives in the ledger

Keep measured results in the dated evidence records and the active state in the untracked `.evolve` run record.
Interpret each result against its exact tasks, implementation, information, resources, and stopping rule.
A result for stateless retrieval, code generation, or one stateful benchmark does not establish a universal domain boundary.
A within-run comparison does not decide the value of repeated domain learning or evaluation engineering.

Known inference methods remain useful comparison baselines.
Combining those methods does not establish algorithmic novelty or a capability gain.
The product claims in §8 concern specialist outcomes, repeatable domain learning, better evaluation, and improvement of the learning process.
Each requires evidence at the claimed level.

---

## 13. The system, drawn

> The picture book for the spine above. Every node is an **`AgentProfile`**; the shape
> is recursive; trace analysis flows **up** the tree after every rollout;
> self-improvement is the tree **rewriting profiles**. Every diagram is grounded in
> `src/runtime/` with `file:line` anchors, and each claim is tagged **REAL** (built +
> tested) or **designed, not built**. If a diagram disagrees with the code, the
> **code wins** — fix the diagram in the same change.

### 13.1 The atom — `act` over a `Scope` (§1, drawn)

The whole system is **one type** (`src/runtime/supervise/types.ts:49`):

```ts
interface Agent<Task, Out> {
  readonly name: string
  act(task: Task, scope: Scope<Out>): Promise<Out>
}
```

A **leaf** is an `act` that returns without touching `scope`. A **driver** is an `act`
that spawns children and reacts to them. Same type — the role is behavior, not a class
(the full prose is §1).

The `Scope` it runs inside is the budget-conserving reactive control surface (`types.ts`):

```
  scope ─────────────────────────────────────────────────────────────────────────────────────
   │
   ├─ spawn(agent, task, {budget,label,key?}) → {ok,handle,prior?} | {ok:false, SpawnRejection}
   │     reserves budget ATOMICALLY from a conserved pool, fail-closed   ⟸ THE equal-compute invariant
   │
   ├─ next() → Promise<Settled | null>            the WAKE cursor: resolves as each child settles, in seq order
   │     Settled = {done: out, verdict, spent} | {down: reason, infra}
   │
   ├─ send(nodeId, msg) → bool                     STEER a running child (next-instruction / interrupt)
   │     in-process = direct call · across a sandbox = the SAME verb as an MCP tool
   │
   ├─ wait(spec)                                    durable timer or named-predicate wait
   ├─ progress(nodeId) / traceSource(nodeId)        explicit live observation
   ├─ interactive(nodeId)                           the child's exact attachable terminal, or why there is none
   ├─ meter(spend) / recordMaterialization(receipt) runtime accounting and wire-profile evidence
   ├─ view / workerCapacity                         live tree and shared execution slots
   └─ budget → {tokensLeft,tokensKnown,cacheBreakdownKnown,usdLeft,usdKnown,iterationsLeft,deadlineMs,reservedTokens}
```

The token channel charges each token ONCE, when it first enters the context: `input - cacheRead + output`, which is `freshInput + cacheWrite + output` under a complete split.
A cache read re-presents content that was already charged when it was written, so charging it again charges the same tokens twice.
No price weight enters this channel; money is budgeted separately on `maxUsd`.
The charge is additive, so a rolled-up report agrees with the pool.
A cache class that does not fit inside the prompt total it partitions credits nothing.
Prompt tokens the provider never classified are charged in full, and `cacheBreakdownKnown: false` then marks `tokensLeft` an upper bound on newly-presented work rather than a measurement.

The classes come from the provider, not from an estimate.
`sandbox-events.ts` reads the prompt-cache counters off each usage-bearing event into the `PromptCacheUsage` vocabulary (`readTokens`, `writeTokens`, `missTokens`), which is the vocabulary the router and driver paths already speak.
It accepts every wire spelling the sandbox, cli-bridge, Anthropic, OpenAI, and DeepSeek paths use, and it forwards an unrecognized provider field verbatim beside the canonical names.
`promptCacheTokenClasses` in `src/runtime/util.ts` then turns one report into spend classes: a read and a write that fit inside `input` give a complete partition, one counter alone gives that counter plus `cacheBreakdownKnown: false`, and an overflowing claim gives the marker alone.
A counter the provider did not report stays absent.
A zero would assert the provider measured no cache, which is a different fact from a provider that reported nothing.

The dollar channel keeps a receipt and a price apart.
A provider receipt is a dollar figure the provider billed; cli-bridge sends one only with `cost_known: true` and `provider-receipt` or `billing-receipt` provenance.
The total that Claude Code prints for a `claude -p` invocation is no receipt: it computes that figure itself from token prices.
A receipt for a whole turn pays for every earlier model call of that turn that came without a price (`isTurnReceipt` in `sandbox-events.ts`); it says nothing about another turn.
A turn that carries NO receipt is priced from the Router's catalog (`priceTokens` in `src/pricing/router-prices.ts`, a copy of the tangle-router researched provider price catalog that `scripts/sync-router-prices.mjs` generates) against that turn's own token counts, because a zero there reads as a measured free turn and made a fleet-wide dollar total report `$0` on runs that certainly spent money.
Runtime keeps no other price table: a run's API-equivalent cost and the Router's charge for the same tokens use the same rates.
The priced part is carried in `Spend.usdEstimated`, so `usd - usdEstimated` is what a provider is known to have billed, and it is admitted only with `usdKnown: false` — a catalog price approximates what a provider would bill and never measures what it did.
An unpriced model contributes no dollars and leaves the turn unknown rather than free.
Cache reads and writes bill at the Router's cached and cache-write rates when the Router lists them and the turn reports the split; otherwise every prompt token bills at the input rate, which overstates rather than invents a discount.
A per-request tier (a higher rate past a prompt size) is not applied, because a run total does not keep each request's prompt size.
An estimate rides `usdKnown: false`, so it does not satisfy a dollar cap.
A `maxUsd` limit follows one rule (`ledgerDollarStop` in `src/runtime/supervise/budget-ledger.ts`): once its dollars are used up or can't be known, nothing below it starts new paid work, at any depth. No hire starts, a waiting one included; no manager starts a further turn, with or without a `maxUsd` of its own; and no analyst lens runs, a free one included, because Runtime cannot tell. Cost counts as soon as it is reported, also below a lead that is still running.
Finished work is never lost for it. A worker, a lead or a manager whose finished turn has no known cost keeps its result: the cost stays marked unknown and closes the limit. A turn that broke off has no result to keep, and ends as the failure it is. A failed subscription turn that reported no use closes nothing.
What is already running goes on to its end, so a team can pass a limit by the work in flight when it closed: at most one turn for each manager, and the rest of each running worker and lens. Give each worker its own `maxUsd` to bound its part; a worker whose cost arrives only at the end counts only then. A turn that waits for a machine reads the limit again before it asks for one and once more before it is sent, and a finished, failed or cancelled worker is counted before the cleanup that frees its machine. An interactive worker's cost is unknown from its start, so under a dollar limit no further worker or manager turn starts after it: hire interactive workers last, or without a dollar limit.
A restart that loses a worker without a `maxUsd` of its own leaves that worker's cost unknown, so every limit above it stays closed for good. A `maxUsd` for each worker avoids this: then the lost worker counts as its whole share.
A subscription turn that fails without reporting its usage does not count as an unknown cost, so `maxUsd` stays open; bound such a run with tokens, iterations or a deadline.
A lead gets no closing turn to answer in. The limit may already be passed by an amount nobody knows, and every manager below it would take one. One turn of a harness lead is a whole agent run with any number of model calls. One call of a Router lead without tools could be capped in tokens, but its text is not a result: only `submit_result` or a worker's delivery is. An answer it submits in the turn that is running still counts.
`scope.budget.usdStop`, the refusal of a hire, `DriverAttemptRecord.dollarLimit`, a manager's own error and `SupervisedResult.dollarLimit` name the limit that closed. The result carries it on a winner too, because without the lead's answer a run can return one worker's part. A nested manager's lead reads it in `subtree.dollarLimit` of the settled worker, also beside `done`, and `renderTopFrame` prints it below a durable run.
A subscription seat has no billed dollars, so a limit counts the catalog price of its turns. When the catalog has no price for the model, its first turn under any limit is refused before it is sent. When a turn has a priced model but no exact price, because its cache split, its division into requests or a part of its count is missing, the limit counts the highest price its reported tokens can have. Reports keep `usdKnown: false` and never show that price as a cost; the refusal text names its part. The limit closes for good only when a finished turn reported no tokens at all or its model has no price.
So the limit promises that every finished, fully counted turn is charged at least its catalog price. It does not promise that for a turn that broke off, or for a part that was never reported: only the reported tokens are charged, which can be far too few. A subscription bills nothing for them. Whether another seat reports its cost shows only after its first turn; that turn keeps its result and closes the limit. A run without a dollar limit does none of this.

Two facts make this the whole game:
- `spawn` **reserves** from one root total and refunds the unspent remainder on settle.
  Fresh children reserve currently free capped budget. Recovery preserves measured prefixes
  and outstanding holds; only unfunded reentry waits for actual settlements. Admission receipts
  preserve the original grant deadline across execution, nesting, retention and recovery.
  Seat pauses return unused allocation and working slots while preserving descendant and
  unresolved provider liabilities; reentry reacquires funding under that same deadline.
  A nested driver partitions only its reserved allocation, then reconciles the whole subtree once, so `Σk(treatment) ≡ Σk(blind)` by construction — no arm can buy more compute (`src/runtime/supervise/budget.ts`).
- Child completion commits its terminal evidence independently of manager delivery; `next()`
  consumes each result once in journal sequence order. `settlementPending` marks unread results.
  Live observation is explicit and read-only through `progress` and `traceSource`; neither can manufacture a settlement.
  `interactive(nodeId)` is the in-process write-capable live edge: it returns the exact process that child runs in when its executor holds an interactive session, and a named reason otherwise, so a headless worker is never presented as an attachable terminal.
  With a file-backed run, Runtime writes the exact retained reference only after the executor makes it attachable.
  `attachWorker(eventDir, nodeId, { providers })` reloads that reference after restart, verifies the node is still live, and asks the named provider to reconstruct the same process.
  It never derives a provider session from a label, conversation, or native-session hint.

The ask/answer edges of the question/command hierarchy are **built** — `ask_parent` up and `answer_question` down (`src/mcp/tools/coordination-question-tools.ts`), priority-queued on the event bus.
Every steer/answer authorization receipt is committed before delivery and retained as restart evidence, but Runtime never auto-delivers that old instruction to a replacement worker.
Salience filtering and the cross-box durable mailbox are not built; see **§13.6**.

### 13.2 The tree — drivers of drivers, one recursive atom

```
            ┌──────────────────────────────────────────────┐
            │  SUPERVISOR   = an AgentProfile               │   depth 0
            │  • can work a task itself                     │
            │  • breaks the task down (its own prompt)      │
            │  • AUTHORS the AgentProfile of each child     │
            │    it spawns (prompt / tools / mcp / skills)  │
            └───────────────┬──────────────────────────────┘
                            │ spawn(child = a profile it wrote)
        ┌───────────────────┼────────────────────────┐
        ▼                   ▼                         ▼
  ┌───────────┐      ┌────────────────┐        ┌───────────┐
  │ DRIVER    │      │ SUB-SUPERVISOR │        │ WORKER    │   depth 1
  │ = profile │      │ = profile      │        │ = profile │
  │ works a   │      │ spawns anything│        │ works a   │
  │ task AND  │      │ (recurses —    │        │ task      │
  │ drives    │      │  same atom)    │        │ (a LEAF)  │
  │ workers   │      └──────┬─────────┘        └───────────┘
  └────┬──────┘             ▼
       ▼            (driver | sub-supervisor | worker)*        depth 2 …
   ┌───────┐
   │WORKER*│        Three roles, ONE atom: an Agent node that
   └───────┘        `act(task, scope)`s — it may settle a result
                    (leaf) OR spawn children (driver/supervisor).

   budget: ONE conserved pool reserved across the whole tree
           → equal-compute holds at EVERY depth (`src/runtime/supervise/budget.ts`)
```

- **REAL** — one recursive `Agent` node, not two types: `Agent.act(task, scope)` in `src/runtime/supervise/types.ts:49`.
  The roles are the *same* atom; a node is a "driver" only because its tools spawn children.
  A child whose `act` calls `scope.spawn` is a driver too, with its **own sub-scope** (depth+1, bounded by `maxDepth` + a partition of the same root total) — recursion isn't a feature, it's the absence of a base case (`src/runtime/supervise/supervisor.ts`, `src/runtime/supervise/scope.ts`).
- **REAL** — the **leaf** at the bottom is where a real coding harness runs, opaque and
  self-parallelizing internally; the `runAgentRounds` kernel (`src/runtime/agent-rounds.ts`) is
  composed as one leaf execution backend. Everything above it is the same `act`/`Scope`
  atom, observable as one lifecycle stream (`scope.spawn`/settle →
  `agent.spawn`/`agent.child`).
- **REAL** — every node materializes in its backend (`router`, `router-tools`, `bridge`,
  `cli`, `cli-worktree`, `provider`, `sandbox`) via the one backend-as-data factory
  `createExecutor({ backend })` (`src/runtime/supervise/runtime.ts`). A name outside
  that set is refused there by `ValidationError`. The profile says what it is; the executor
  says where it runs.
- **REAL** — the supervisor **authoring** child profiles is the AgentProfile law (§1,
  and `canonical-api.md` §1.5): a supervisor's intelligence is *writing full
  AgentProfiles for its children*. The coordination toolbox `spawn_worker` carries the
  child profile (`src/mcp/tools/coordination-worker-tools.ts`).
- The in-process driver brain is `driverAgent` (`src/runtime/supervise/driver-brain-agent.ts`) running the owned tool-loop executor `routerToolsInlineExecutor` (`src/runtime/supervise/router-tools-executor.ts`).
  A driver/supervisor's brain is driven from its `AgentProfile`: prompt + model for the deliberately narrow in-process router arm, or the complete materialized profile for an external-harness arm.
- **REAL** — `supervise(profile, task, { backend })` validates and freezes every authored child profile before budget reservation, applies shared security plus optional product authorization, and preserves the authorized profile through execution (`src/runtime/supervise/supervise.ts`).
  A child that declares `tools.agent_runtime_coordination_spawn_worker: true` recursively becomes another supervisor over the same budget; every other child resolves to a leaf.
- **REAL** — a local external-harness supervisor runs automatically through a `bridge` `driverBackend ?? backend` that mounts the live coordination MCP under one reserved alias.
  The endpoint travels as a runtime attachment beside the AgentProfile (`runtime_attachments.mcp` on the cli-bridge request), never inside it, so a rebound ephemeral port cannot move the profile digest a durable bridge session is bound to.
  cli-bridge must advertise `capabilities.runtimeAttachments.mcp`; a bridge that does not is refused before the first paid turn.
  Its own tools, resources, MCP servers, hooks, subagents, permissions, modes, prompt, and model remain profile data sent to that backend (`src/runtime/supervise/supervise.ts`, `src/runtime/supervise/runtime.ts`).
  A pre-execution `materialized` journal event binds the authored-profile, effective-profile, and platform-attachment digests to the node that ran.
- **REAL** — a cli-bridge worker is observable mid-run: `bridgeExecutor.progress()` reports its live turn count, tool activity, queued steers, and what it derived about the caller's declaration, and `bridgeExecutor.traceSource()` feeds the online detectors and the settle-time analysts (`src/runtime/supervise/runtime.ts`).
  Its bridge-side run state (`GET /v1/runs/:id`) is refreshed OUT OF BAND — a read schedules the fetch and never awaits it — so an observability read can neither block nor fail a live run.
- **LIMIT** — a bridge worker's tool spans are INSTANTS with no status: the OpenAI-shaped `tool_calls` wire reports the model's decision to call a tool and never reports the call finishing, so no duration or outcome exists to read.
  A harness whose native protocol reports tool completion could carry true durations; this wire does not.
  Order, counts, names, and arguments are all present; per-tool latency and per-tool error rate are not.
- Provider managers can mount coordination when the provider advertises runtime MCP attachments and the caller supplies an authenticated public endpoint.
  Runtime keeps the endpoint and secret references outside the authored profile.
  The caller supplies network reachability; Runtime does not provision a relay or tunnel.
  Stable signing keys and an unchanged public endpoint support credential verification after a local restart.
- One-shot provider managers do not gain mid-turn steering from retained execution or MCP attachment support.
  Use a supported steerable backend when the workflow requires it.
- Local recovery and transport checks do not establish live provider behavior or production recovery.
- **LIMIT** — the in-process router arm has no environment in which to materialize profile resources, hooks, subagents, permissions, or modes.
  It executes prompt + model and uses explicit `extraTools`; choose an external backend when the other profile axes must run.

### 13.3 The within-run self-improvement loop (§1's agent-driver, drawn)

The live within-run RSI mechanism is the **agent-driver**: a parent `AgentProfile` driving
its children via `createCoordinationTools` (`src/mcp/tools/coordination-manager.ts`) over the
`Scope`/`Supervisor` (`src/runtime/supervise/`). Each round: **diagnose → decide → act →
settle**, with one firewall that keeps it honest.

```
        ┌──────────────────────────────────────────────────────────────────────────┐
        │                       one agent-driver round                              │
        │                                                                            │
   parent AgentProfile, holding the coordination MCP:                                │
        │                                                                            │
        │   ① stop?(trace) → deployable, non-oracle STOP                             │  the DEPLOYABLE
        │        deterministic = trust ground truth                                  │  non-oracle STOP
        │        probabilistic = clears confidence policy → stop                     │  (coordination: stop)
        │                                                                            │
        │   ② run_analyst(trace) → AnalystFinding[]        ◀── reads the TRACE       │
        │        assertTraceDerivedFindings(findings)          NOT the score         │  selector ≠ judge
        │        (coordination.ts / personify/analyst.ts:46)                         │  FIREWALL
        │                                                                            │
        │   ③ next move from {trace, findings} via the MCP:                          │  move = f(trace, findings)
        │        steer_agent (1 child)   spawn_worker (N)   select   stop            │  NOT f(score)
        │                                                                            │
        └───────────────┬─────────────────────────────────────────────────────────────┘
                        ▼
        Scope: spawn child agent(s) → run → settle → verdict on the artifact
                        │
                        └──▶ wake (the manager's next turn) → terminal? → winner = argmax(valid score)
```

The firewall is the load-bearing line: the **analyst reads the trace and may not cite the
score**, so the thing that *steers* (diagnosis) is independent of the thing that *selects*
(verdict). Selector ≠ judge, enforced in code (`assertTraceDerivedFindings`,
`personify/analyst.ts:46`).

### 13.4 The evolution of a prompt — the whole thesis in one picture

A prompt is not static input; it's a value that **mutates through the graph** within a run
and **across runs**.

```
        ┌────────────────────── CROSS-RUN FLYWHEEL (slow loop · bench/) ───────────────────────┐
        │   failures corpus ──GEPA-over-failures──▶ learned directive δ ──▶ prepended next run   │
        └──────────────────────────────────────────────────┬─────────────────────────────────────┘
                                                            │ δ
   raw task  τ ───────────────⊕δ──────────────▶  τ₀ = δ ⊕ τ        ← prompt ENTERS already carrying learning
                                                   │
                                                   ▼   act(τ₀, scope)
   round 0    spawn(child, τ₀) ─▶ stream ─▶ parse ─▶ validate ─▶ verdict(score)
                                                   │                    └─ score: SELECT-only (never steers)
                                                   ▼
                                    analyst.read(TRACE) ─▶ findings        ⟵ firewall: no score
                                                   │
   round 1    diagnose(τ₀, findings) ─▶ move ─▶ prompt transforms:
                  refine   →  τ₁ = steer(τ₀, "fix X — per finding")            prompt MUTATES   (send / re-spawn)
                  fanout   →  [τ₁ᵃ, τ₁ᵇ, τ₁ᶜ]  diverse re-framings             prompt BRANCHES
                  complete →  stop                                            prompt SATISFIED  (deployable)
                                                   │
   …                                               ▼
   round n                          select(argmax valid score) ─▶ winner τ*
                                                   │
                                                   └────────────▶ feeds the failures corpus ──▶ δ′ (next run smarter)
```

The move language is `Agent.act(task, scope)` over a `Scope`: `fanout` = N × `scope.spawn`,
`refine`/`steer` = `scope.send`, `select` = `defaultSelectWinner`, `stop` = `act` returns.

### 13.5 Analysts are just Agents → ensembles come for free (§4, drawn)

An analyst is **not a new type** — it is `Agent<unknown, AnalystFinding[]>` the driver
spawns over a child's trace (`src/runtime/personify/analyst.ts`; `createScopeAnalyst` at
`:96`; the firewall is applied by `createScopeAnalyst`, not the analyst itself). The lens
menu (`src/mcp/tools/checks.ts:93` — `defaultChecks`: failure-mode, correctness, safety,
cost, tool-use) is data, not code; the driver picks lenses via `list_analysts`/`run_analyst`.

Because an analyst is an Agent, the richer ideas are **already expressible with the existing
atom — no new primitive**:

```
   driver.scope
      ├─ spawn ─▶ analyst:failure-mode   (harness null  — inline lens)        ┐
      ├─ spawn ─▶ analyst:correctness    (harness null)                       │  an ENSEMBLE of analysts
      ├─ spawn ─▶ analyst:cost           (harness cli)                        │  is just FANOUT of
      └─ spawn ─▶ analyst:deep-audit     (harness SANDBOX — a Claude-Code     │  analyst-Agents
                  agent that authors + runs a dynamic workflow answering      │
                  50–100 audit questions over ALL traces)                     ┘
                          │
                  next() drains each → fold findings → "which analyst's diagnosis,
                  applied, most improved the next round?"  ← the analysts COMPETE, scored by lift
```

- A **sandbox-audit analyst** = that Agent with `harness: sandbox`; its `act` body authors
  and runs the comprehensive audit. No subsystem — a profile + the existing spawn.
- An **ensemble** = fanout of analyst-Agents; **"competing"** = folding/scoring their
  findings by the lift they produce. Ensembles-of-ensembles = a driver-analyst that itself
  spawns sub-analysts.

**When to build it (discipline):** the *concept* is free (it falls out of the atom), but
standing up the 50–100-question machinery speculatively is mechanism-ahead-of-gate —
build the comprehensive analyst as the gate experiment (the strongest test of "can *any*
diagnosis help"), not as a standing feature.

### 13.6 The command hierarchy — partially built

A leaf *raises* a question; each parent is a *handler* that either **discharges** it
(answers from its own tools/knowledge/directive) or **re-raises** it one level up; the
human is the **top handler**. Local autonomy + global override — a command hierarchy,
not agent-to-agent messaging.

**Built** (`src/mcp/tools/coordination-manager.ts`, `src/runtime/supervise/event-bus.ts`,
`src/runtime/supervise/inbox.ts`):
- `ask_parent` up + `answer_question` down (`src/mcp/tools/coordination-question-tools.ts`) —
  a blocking question rides the ONE typed pipe, **priority-queued** ahead of queued
  settles/findings (the event bus); the answer routes down to the child's inbox.
- `steer_agent` — the down-leg for any live worker (instruction / correction /
  continuation); queued messages flush at step boundaries AND before the worker may
  settle; a forceful `steer_agent({interrupt:true})` aborts the in-flight turn (the
  inbox).
- `agent.spawn` / `agent.child` lifecycle events — every spawn and consumed settlement is
  sent to the runtime hook stream.

**Not built:** the **salience tag** on decisions (so the top doesn't drown), the
cross-box durable mailbox (§13.9), budget-pause-while-awaiting.

**Command is one level deep.** An ancestor overrides its **direct report**, which
reconciles and re-steers its own children. No skip-level reach-around → no two agents
steering the same child → the hierarchy stays coherent + auditable. Corrections
**compose down** the chain exactly as questions **compose up** it — escalation falls
out of the recursion, so there is no "driver-of-driver" special case.

**Two disciplines:**
1. **Budget pauses while awaiting a human** — a blocked node isn't computing; treat
   "awaiting answer" like `budgetExempt` so it doesn't burn its deadline/`maxTokens` against
   the conserved pool.
2. **A human answer is an oracle injection** — so this channel is **off / held-constant in
   gated experiments** (it would confound equal-k and the no-oracle selector rule). It is a
   *production* feature, not a gate-eval one.

### 13.7 The up-flow — trace analysis after every rollout, flowing up like a tree

```
   worker rollout settles ─[analyst]→ finding ─┐
   driver rollout settles ─[analyst]→ finding ─┤  ONE typed pipe (the event bus)
   loop / subloop settles ─[analyst]→ finding ─┘  kinds: settled | ask_parent | finding
                                                   priority-queued, stamped (seq/at)
                    │
                    ▼  flows UP to the parent (driver ← worker, supervisor ← driver, …)
            ┌───────────────┐
            │ parent woken   │  ends its turn; Runtime wakes it with the event
            │ or subscribes  │  (immediate push) — folds the child's analysis
            └───────────────┘  into its own next decision
```

- **REAL** — the single up pipe: `createEventBus` (`src/runtime/supervise/event-bus.ts`). Child→parent
  rides ONE channel — settled outputs, `ask_parent` questions, and trace-analyst `finding`s
  are all `CoordinationEvent` kinds; priority-queued (a blocking question jumps the queue),
  ties FIFO by `seq`.
- **REAL** — analysts auto-fire on settle: `analyzeOnSettle` runs trace analysts when a node
  settles `done` and **re-enters each result as a `finding` on the same bus**
  (`src/runtime/supervise/coordination-mcp.ts`). So "run an analyst after every rollout and send it up"
  is built — for workers, and because every node is the same atom, the mechanism is uniform
  across layers.
- **REAL** — the analysis itself is substrate- and harness-agnostic: `TraceSource` turns a
  rollout's tool calls into agent-eval `ToolSpan`s from EITHER an owned loop OR a sandbox
  box; online `watchTrace` folds them (`src/runtime/supervise/trace-source.ts`).
- **GAP** — `analyzeOnSettle` firing at the *driver* and *loop* settle (not only worker
  settle) is not yet uniform. The atom supports it; the wiring should be made uniform so
  "ANY LAYER, ANY SUBLOOP" is literally one rule.

### 13.8 Where self-improvement comes from — the tree rewriting profiles

The AgentProfile changes at **three timescales** (the §2 two-timescale frame, expanded — the
within-run column splits into in-flight and across-round).

```
  ① IN-FLIGHT (within one node's loop, between shots)
     analyst finding ──▶ STEER the next shot's prompt
     → changes the NEXT message, not the stored profile
     REAL: grounded steer in the depth loop (strategy.ts), steer_agent down-leg

  ② ACROSS-ROUND (between rounds of a loop)
     harvest this run's traces ──▶ corpus ──▶ render as LESSONS ──▶ add to next round's profile instructions
     → grows the profile's INSTRUCTIONS from its own experience; a whole procedure belongs in resources.skills
     REAL: harvestCorpus (harvest-corpus.ts), renderCorpusToInstructions (personify/corpus.ts)

  ③ ACROSS-GENERATION (the flywheel)
     holdout-gated ──▶ AUTHOR a new profile (the genome: prompt + skills + tools + …)
     → rewrites the whole AgentProfile; certified on a frozen holdout, never the training set
     REAL: the improvement loop (improvement/), gated by promotion/heldout gates
```

- **The self-improvement comes from the analyst findings that flow up** (§13.7): they are
  the signal that steers (①), mines skills (②), and drives the next-generation authoring
  (③). We both improve existing skills and create new ones, and we modify the AgentProfile
  both in-flight (as a steer) and after-flight (as injected skills, and as a re-authored
  genome).
- **REAL** — the firewall holds at every layer: the analyst is the *steerer*, never the
  *judge* — `assertTraceDerivedFindings` (`personify/analyst.ts:46`). Improvement reacts to
  behavior, not to the score it's optimizing.
- The three timescales are separate code paths today. A single `improve` verb
  with the three timescales as internal composition — so "are we improving skills in the
  loop?" has one place to look — is not yet wired.

### 13.9 Durability — exact at each implemented boundary

```
  same process : in-process event queue                                  ── REAL (tested)
  same host    : file journal + blobs + coordination log across restart  ── REAL (tested)
  cross box    : durable mailbox on the parent's box                     ── designed
```

- **REAL** — the event bus is transport-agnostic *on purpose*: same box → the in-process
  queue; cross box → the SAME publish/pull/subscribe surface backed by a durable mailbox on
  the parent's box (`src/runtime/supervise/event-bus.ts`). The data structure is already shaped for
  durability.
- **REAL** — `supervise(..., { runDir, runId })` restores committed settlements, exact profile/task/candidate identity, measured spend, pending waits, and the original absolute deadline from the file-backed stores.
  The coordination log restores prior questions, findings, and authorized instruction receipts; the in-process router receives all three in its resume brief, while an external manager receives prior questions and the other evidence remains in the durable log.
  A worker's question is in that log before `onCoordinationEvent` or `list_questions` shows it, and its id never names another question.
  A resumed run calls the hook again, with the same event id, for each question the log does not show decided: treat a repeated event id as the same question, and if you already have an answer, send it again once `onControlReady` was called: the repeated call may come before the control address exists. The run does not wait for those calls, and one that throws is logged as an undelivered `escalation` and repeated by the next resume.
  An answer sent as a steer (`fileEscalateQuestion`) or by a parent manager is not in the asker's log, so its question is shown again.
  `answer_question` takes the question's text as `question` and refuses the answer (`question-mismatch`) when the id names a question with another text.
  An active child that lacks a terminal record is charged at its full declared reservation and its token/dollar telemetry remains explicitly unknown; a retry can use only safely remaining capacity.
  Authorized instruction receipts are evidence and are never auto-delivered to a new worker.
- **LIMIT** — built-in executors do not reattach work that was active when their process died.
- **designed, not built** — the cross-box (distributed-sandbox) durable binding: in-process
  is real and tested, the cross-box transport is the thin unbuilt part, so the up-flow can
  survive across distributed boxes and restarts.

### 13.10 The one-line model

**A recursive tree of AgentProfiles, materialized in their backends, where every rollout's
trace-analysis flows up one typed pipe, and that analysis is what rewrites the profiles — as
an in-flight steer, as injected skills, and as a re-authored genome — durably.** Every
clause of that sentence is one primitive with one name (§13 names them).
