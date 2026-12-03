# graphs — agent topologies as plain data

Runnable topologies for `runGraph` (the agent-graph layer over `supervise()`).
Each file's graph is a ≤25-line data literal — nodes are canonical `AgentProfile`s, edges are typed values carrying versioned registry directives — and each `main()` prints the EDGE LEDGER as the proof artifact: every traversal, its outcome (`delivered | stripped | empty | unpropagated`), its continuity stamp (`fresh | resume | steer`), its byte count, and the concrete worker it reached.

Every example runs offline at $0 (scripted driver brain + in-process leaf workers, in [`shared.ts`](./shared.ts) — the same seams the kernel's own graph tests use; a flow graph (`entry` plus `routes` edges) needs no brain at all; `user-sim-conversation` runs the REAL `chatTransportExecutor` through an injected scripted transport) except [`sandbox-e2e.ts`](./sandbox-e2e.ts), which is live and skips cleanly without credentials.

```bash
pnpm tsx examples/graphs/<example>.ts        # any file in the tables below
pnpm vitest run tests/examples               # the ledger proofs and the deduplication audit
```

## Core topologies

| Example | Topology | What the ledger proves |
|---|---|---|
| [`collaborates-review-loop.ts`](./collaborates-review-loop.ts) | root + implementer + reviewer; `analyzes` critique → reviewer, `analyzes` verdict → driver | Peer collaboration is MEDIATED: findings cross worker→worker only as a ledgered lens route (a direct worker-to-worker channel is not a first-class edge), and a route with no live target is `unpropagated`, never dropped. |
| [`best-of-n.ts`](./best-of-n.ts) | root + two candidate coder nodes, one `delegates` edge each, `workerSlots: 2` | Breadth is two edges in the data: exactly two delivered spawn traversals, winner decided by the deliverable. |
| [`watchdog-steer.ts`](./watchdog-steer.ts) | root + one builder with a live trace; `watchWorkers` passthrough runs the shipped online detector panel | Mid-run intervention: the detector's finding reaches the driver over the bus, and the corrective steer lands as the delegates edge's second delivered traversal BEFORE settle. |
| [`shot-loop.ts`](./shot-loop.ts) | reviewer(root) ↔ coder; `delegates maxTraversals: 3`, `analyzes` verify → reviewer | The multishot loop as data: each shot and each verify report is one ledgered traversal, the shot budget lives on the edge, and the deliverable gates on the verdict. |
| [`shot-loop-resumed.ts`](./shot-loop-resumed.ts) | reviewer(root) ↔ coder; `delegates maxTraversals: 3, continuity: 'resume'` | Continuity as data: shot 1 spawns `fresh`, shots 2+ RESUME the coder's prior settled session — the executor seam receives `resume: { ofWorker, sequence }`, the ledger stamps every hop's continuity, and all shots spend from the one conserved pool. |
| [`user-sim-conversation.ts`](./user-sim-conversation.ts) | user-sim persona (root) ↔ product-agent chat worker; `delegates continuity: 'resume'` | A CONVERSATION as a graph (#721): the simulated user is a NODE (persona profile), the product agent runs on `chatTransportExecutor` (a bare chat-completions conversation, no sandbox), each dialogue turn is one ledgered traversal, and the wire-captured requests prove one growing message history re-attached across three workers. |
| [`analyst-agent-review.ts`](./analyst-agent-review.ts) | root + implementer; `analyzes` whose analyst is the `reviewer` NODE (no delegates edge to it) | The analyst as a tool-equipped AGENT: the reviewer node is spawned on the implementer's settle with directive + trace evidence as its task, its settle output IS the finding, and its spend lands in the one conserved budget. |

[`designer-live.ts`](./designer-live.ts) is the live meta-graph: a real model authors and replays graphs through the designer tools. It has no fixed graph of its own.

## Corpus catalog: the patterns 660 Claude Workflows actually use

These examples come from a study of 660 Claude Workflow scripts (2026-07-01 to 2026-10-15), reduced to 243 control-flow families and classified by pattern. Counts are scripts, weighted by family: **primary** is the script's main pattern, **secondary** a pattern it also uses. This table is the one place the counts are stated; each example names its pattern id and points here. A pattern the core topologies above already cover has no new file.

| Claude Workflow pattern | Scripts (primary / secondary) | Example | What the ledger proves | Expressed as |
|---|---|---|---|---|
| P03 static fan-out → synthesize | 148 / 81 | [`static-fanout-synthesize.ts`](./static-fanout-synthesize.ts) | The three dimensions start as entries; one join traversal starts the synthesis after all three settled, with each dimension's result as evidence, and the synthesis's recommendation is `result.out`. One high-risk dimension flips it to hold. | Flow graph; the barrier is a join |
| P05 per-item pipeline | 117 / 27 | [`per-item-pipeline.ts`](./per-item-pipeline.ts) | A `maps` edge runs find → verify → publish as a flow per item, all items at once; a publisher is spawned before the last verification, or the run would deadlock, and the join reports the two published items. | Flow graph; each item is a nested flow |
| P11 build → review → fix | 100 / 42 | [`collaborates-review-loop.ts`](./collaborates-review-loop.ts), [`shot-loop.ts`](./shot-loop.ts), [`shot-loop-resumed.ts`](./shot-loop-resumed.ts) | Already covered above. | Fixed graph |
| P02 sequential role chain | 94 / 88 | [`role-chain.ts`](./role-chain.ts) | Scout, builder, reviewer in order from two `routes` edges; each task carries the previous worker's exact result as evidence (a different scout finding changes the builder's brief), and the terminal reviewer's result is `result.out`. | Flow graph |
| P12 isolated parallel writers | 48 / 70 | [`isolated-writers-integrate.ts`](./isolated-writers-integrate.ts) | Three writer entries, then a join starts the integrator after the last settle; it merges the three slices its evidence carries. Each writer is its own node, so on the sandbox backend its own box replaces a git worktree. The topology is `static-fanout-synthesize`'s. | Flow graph; the barrier is a join |
| P04 discovered fan-out → reduce | 36 / 21 | [`discovered-fanout-reduce.ts`](./discovered-fanout-reduce.ts) | N traversals on ONE edge (`maxTraversals`), then a reducer. Peak live readers, measured from execute start to settle, equals `workerSlots`: 2, and 4 in the control. | Fixed graph; the item list is the root's, found in its own turn |
| P06 adversarial verify + P07 lens-diverse verify | 10 + 7 / 176 + 118 (majority-of-N in 19, lens-diverse in 127) | [`skeptic-majority.ts`](./skeptic-majority.ts) | A fork sends the claim to three skeptic nodes on three model families; a join starts the tally, whose 2-of-3 decision is `result.out`, carrying the claim when kept and only the votes when dropped. | Flow graph |
| P13 conditional / early exit | 0 / 169 | [`conditional-skip.ts`](./conditional-skip.ts) | The verifier edge fires only when `/findings/0` exists; with zero findings it has zero traversals and the default edge finishes as `nothing-found`. | Flow graph; the gate is a route condition |
| P08 judge panel / best-of-N | 31 / 19 | [`judge-panel.ts`](./judge-panel.ts), [`best-of-n.ts`](./best-of-n.ts) | A join forks two judges over all three attempts; a second join starts the tally, whose `result.out` is the top-scoring attempt's own output. `best-of-n` is the panel-free form. | Flow graph |
| P09 loop-until-dry + P10 completeness critic | 3 + 0 / 2 + 33 | [`loop-until-dry.ts`](./loop-until-dry.ts) | The critic settles its dry streak; a resumed finder is routed back until the streak reaches 2, which finishes the loop before the cap. | Flow graph; the stop rule is a field the critic settles |
| P18 hierarchical + P15 nested | 7 + 1 / 6 + 0 | [`hierarchical-nested.ts`](./hierarchical-nested.ts) | A node holding the spawn grant runs as a nested supervisor; its workers' ids sit under its own. | Fixed graph with a nested supervisor node; its offline brain is a scripted router peer |
| P23 ordered waves + P24 dependency DAG | 2 + 2 / 0 (12 + 2 more as novel mentions) | [`dependency-waves.ts`](./dependency-waves.ts) | The ledger order respects the DAG: one fork traversal starts `api`, `ui` and `docs` together once `schema` settles, and a join starts `e2e` only after `api` and `ui` both settled. | Flow graph; the dependencies are a fork and a join |
| P25 proof gate before an irreversible step | 0 / 0 (3 novel mentions) | [`proof-gate.ts`](./proof-gate.ts) | The proof node settles `{ bytes, ok }` from the backup result it was handed; the purge edge fires only when `/ok` is true, so with an empty backup the destructive edge has zero traversals. | Flow graph |
| P22 arm comparison | 2 / 8 | [`arm-comparison.ts`](./arm-comparison.ts) | One task under three graphs; three registry records; `pickBestGraph` selects the cheapest delivery and `lookupGraph` replays it. | Three fixed graphs plus the graph registry |
| P20 watch / poll | 1 / 1 | [`watchdog-steer.ts`](./watchdog-steer.ts) | Already covered above. | Fixed graph |
| P06 with one analyst | (inside the 297 single-skeptic scripts) | [`analyst-agent-review.ts`](./analyst-agent-review.ts) | Already covered above. | Fixed graph |
| (live check of the above) | — | [`sandbox-e2e.ts`](./sandbox-e2e.ts) | A worker in a real Sandbox box graded by an in-box check, two skeptics on different families, per-node cost. Skips without credentials. | Fixed graph on the `sandbox` backend |

### Patterns that are deliberately not examples

- **P01 single agent (46 / 0).** One agent call has no topology; run it with the executor or `supervise()` directly.
- **P21 independent lanes (3 / 2).** `static-fanout-synthesize` without the join: the same entries, each one terminal.
- **P19 research sweep → deep read → synthesize (3 / 0).** `discovered-fanout-reduce` (the sweep) followed by `role-chain` (read, then synthesize); no new shape.
| P16 debate / tournament rounds | 0 / 1 (and every "let them argue, then decide" ask) | [`debate-rounds.ts`](./debate-rounds.ts) + [`debate-rounds.graph.yaml`](./debate-rounds.graph.yaml) | Two entries answer at once; a join starts the judge; its `when /converged false` edge forks both back with `continuity: 'resume'` under `maxTraversals`; the default edge finishes with the synthesis. The stored file runs through `loadGraphFile` and delivers the same output as the literal. | Flow graph, as a stored file |
- **P17 multi-modal sweep (0 / 4).** `static-fanout-synthesize` with methods as the dimensions; the tournament half of P16 is `judge-panel` repeated.
- **P26 before/after probe and P27 priority admission (1 mention each).** An evaluation design and a scheduling policy, not topologies.

### What a fixed graph says, and what it leaves to the driver

Reading these examples against the corpus shows five things the graph form does not carry in its data. Each is stated where it applies.

- **A decision is a join, not an analyst finding.** Analyst findings never change the delivered result. A decision that must select the deliverable (`judge-panel`, `skeptic-majority`) is a flow-graph join whose target reads every member's result as evidence; its result is `result.out`, and the deliverable accepts only that decision. A fixed graph's root can still decide by hand with `observe_agent` and `submit_result`.
- **An analyst fires on each matching settle.** A "synthesis over all three" is therefore one node behind a join (`static-fanout-synthesize`, `isolated-writers-integrate`), never an analyst; a flow graph refuses `analyzes` edges.
- **Every delegates edge names the root as `from`.** Nested workers (`hierarchical-nested`) are ledgered against the root; their worker id path (`h:s0:s0`) says who ran them.
- **A fixed order, gate or stop rule is graph data.** `role-chain`, `conditional-skip`, `proof-gate`, `loop-until-dry`, `dependency-waves`, `static-fanout-synthesize`, `isolated-writers-integrate` and `per-item-pipeline` are flow graphs: `entry` starts them, `routes` edges carry each result on, and no root decides. A fork (`to` lists several nodes) starts parallel branches; a join (`from` lists several nodes) waits for all of them. A flow's output is its terminal and `finish` results. A pipeline per item is a `maps` edge whose item is a flow graph (`per-item-pipeline`): one node fed by several live sources would be refused as `target-live`.
- **A discovered list is not a graph field.** `discovered-fanout-reduce` carries the ceiling (`maxTraversals`) and the concurrency (`workerSlots`); the items are the root's.

## Organizations as stored files

Five designs written as graph files alone: no TypeScript builds them, and `loadGraphFile(file, { params })` compiles each to a stored graph with a digest. The task, question, claim and draw seed are run data, bound per run as the trigger, so they never move a design's digest. [`docs/stored-graphs.md`](../../docs/stored-graphs.md) states what a file can and cannot express. `tests/integration/graph-file-designs.test.ts` loads and runs each file with scripted agents and real check commands.

```bash
pnpm vitest run tests/integration/graph-file-designs.test.ts
```

| File | Organization | What the file says with data |
|---|---|---|
| [`lone.graph.yaml`](./lone.graph.yaml) | One agent alone; its own answer is the run's answer. | One node with its own budget, a `${trigger.task}` slot and a final check on the node's output. |
| [`lone-best-of-n.graph.yaml`](./lone-best-of-n.graph.yaml) | One lone agent run N times apart; a judge that reads all N keeps one. With `n: 1` it is one attempt and a judge, not the lone agent. | `replicas` bound from a parameter, a budget on the node that the pool must hold N times, `${replica.index}` in each copy's task, and a numeric bar (`gte`) in the route and the final check. |
| [`team-of-four.graph.yaml`](./team-of-four.graph.yaml) | Four members answer apart, then read each other and revise in their own sessions; a command counts agreement. | A check node as the join, a numeric quorum, a `settles` counter that ends the rounds, and a `resume` loop back to every member. |
| [`peers-of-four.graph.yaml`](./peers-of-four.graph.yaml) | A convener starts four peers who write to each other by peer mail; the convener submits the team's answer. | A harness-driven root, one `delegates` edge per replica, `peerMail: {}` with every limit off unless named, and a portable continuation policy for a refused submission. |
| [`explore-then-prove.graph.yaml`](./explore-then-prove.graph.yaml) | Explorers propose candidates; each candidate gets a panel of two provers, a form check and a judge; a tally loops back while nothing is proved. | A named graph run per item by reference, a check node inside it, a maps join that is a command, and a capped loop back that hands every explorer one open candidate from a draw seeded by `${trigger.seed}` and journaled. |

## The deduplication audit

[`catalog.ts`](./catalog.ts) lists every graph an example builds, one entry per graph (each arm of `arm-comparison` is its own entry), and compares them in two steps. `graphSignature` reduces a graph to its topology with the incidental numbers bucketed away: node count by role (one or many), each edge's kind, continuity and destination, each analyst's form and where it reports, each maps item's form (a node, or its nested graph's own signature), and whether an edge declares repetition (an explicit cap above one). Widths, exact caps, model providers, root grants other than spawn, and wording are not topology. Graphs with equal signatures are then told apart by `ledgerShape`, which runs each example's offline scenarios and fingerprints what the run did: the driver's spawn waves in order, the analyzes rows, the continuity stamps and the outcomes. For example, `conditional-skip` and `role-chain` both chain stages, but one routes on a condition and finishes early while the other runs every stage. A flow graph's signature carries its entry width and its routes edges instead of a root, so a flow never shares a topology with a rooted graph.

`tests/examples/graph-signature-audit.test.ts` fails when two graphs share both fingerprints, unless one declares that it reuses the other's topology (`reuses`, with the reason: an arm of the comparison, the live run of an offline example, the same loop on another executor) and the declaration is true. It also fails when a file in this directory is neither catalogued nor named as not-a-graph, or when this README omits a catalogued example. Add an example by adding its entry there and its row here.

## Three ledger semantics worth knowing

- A mid-run steer increments its delegates edge's traversal count but is only CAP-CHECKED at
  spawn time — each steer consumes future spawn budget on that edge, so `maxTraversals: 3`
  means "3 shots" only on a steer-free edge.
- `workerId` on a ledger row is the DESTINATION for delegates/steer/routed-analyzes rows, but
  the SOURCE worker for driver-destined finding rows.
- `continuity` on a ledger row is how the hop CONTINUED: spawn traversals stamp their effective
  spawn mode (`fresh` = new session, `resume` = re-attached to the node's latest settled
  session), and every mid-run delivery into an already-live recipient — a driver steer leg and
  every analyzes delivery — stamps `steer`.
