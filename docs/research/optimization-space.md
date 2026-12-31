> **Track:** Architecture (research) · **Role:** strategy map · **Status:** open — taxonomy + stress-tests, 2026-06-09

# The optimization space — axes, not a ladder

A stress-test of the question "does GEPA / steerers / HALO contextualize everything we
could be working on?" Answer: **no.** Those are all points in ONE region of a larger
space, and the region we have been grinding (within-run mechanics) is the one where the
evidence keeps coming back null-or-marginal, while the region the canon names as the
actual success criterion (the across-run flywheel, Gate B) has **n=0 measurements**.

This doc holds the taxonomy and the canon-compatibility audit. One stress-test doc per
layer lives beside it (the per-layer notes were retired into the untracked `.evolve` run record, 2026-06-15).

## Why axes, not layers

The original framing ("6 layers") conflated independent dimensions. The clean model: an
optimization effort is a **point in a 6-axis space**, and any "ladder" (the canon's
L0→L1→L2 rungs) is one *path* through it — not the space itself.

| Axis | Values | Where this repo is today |
|---|---|---|
| **Timescale** | within-run · across-run · meta (optimizer-of-optimizer) | almost all effort within-run; across-run n=0 |
| **Target** | the **agent genome**: prompt · skills · tool schemas/grants · topology/strategy · knowledge/corpus (memory + retrieval policy) · routing/policy (ask-vs-act, budget, model config) · verifier · tasks (curriculum) | prompt = measured (flat); topology = open; tool grants = the largest measured effect; the rest untouched |
| **Objective** | single score · multi-objective vector (correct·fast·secure·cheap) | every gate so far single-objective — **in tension with the canon** (see audit) |
| **Validity scope** | one domain · cross-domain · live product | n=1 domain (EOPS-itsm) for the headline result |
| **Serving architecture** | in-process (observe()/Corpus) · platform-served (Tangle Intelligence) | all in-process; Intelligence is export-only today |
| **Authorship** | human-built · agent-authored | human; `defineStrategy` makes agent-authored feasible |

Reconciliation with the canon's ladder: the rungs (L0 worker → L1 controller → L2
meta-optimizer) are the **timescale × target** diagonal. The axes add what the ladder
hides: objective shape, validity scope, serving topology, authorship. Both frames are
compatible; the ladder answers "is level n real?" (lift on level n−1), the axes answer
"where is the unexplored headroom?".

## The genome frame + block-coordinate credit assignment (adopted 2026-06-09)

External convergence: the "agent genome" framing (an agent = a policy induced by
editable external state θ; optimize θ from trajectories — the GEPA/SkillOpt/OPRO/
Reflexion/Voyager/DSPy lineage) matches this map, and contributes one discipline we
adopt: **block-coordinate credit assignment**. A failed trajectory can be caused by any
genome component; *attribute first* (counterfactual reruns — the `/autopsy` discipline
systematized: rerun with ONE coordinate changed), then edit the implicated coordinate.
Never re-descend a coordinate measured flat.

Under this frame the GEPA holdout tie is reinterpreted: not "optimization is flat" but
"**the analyst-prompt coordinate is flat**." And the program's measured effect sizes
already form the empirical gradient table the frame calls for:

| genome coordinate | measured gradient |
|---|---|
| tool/harness grants | **+70pp** (search tool → cheap models reach parity) |
| loop architecture | **~20pp swing** (flat vs canonical loop, same model/domain) |
| domain/state structure | sign-flipping (the boundary law) |
| model choice | ~10–35pp |
| strategy (at fixed architecture) | +16.4pp where stateful; negative stateless |
| analyst prompt | **~0** (frozen-holdout tie) |

The gradient is concentrated at the top — which re-weights the portfolio toward the
augmentation sweep (layer-economics) and keeps prompt search retired.

Two corrections this map imposes on the genome frame before any adoption of its
mechanisms: (1) every reward component must be a **deployable checker** (no un-firewalled
LLM-judge fields in the vector — eval-substrate discipline); (2) **selector ≠ judge**
still binds: judge-informed *reflection* (outer loop) is legitimate GEPA design;
judge-informed *steering or selection* is the Goodhart hole. The frame's
mixture-of-genomes + contextual-bandit routing is promising but mechanism-rich — gated
on cheap evidence that specialized variants dominate one tuned agent on task slices.

## The map with evidence status (2026-06-09)

| Region | Evidence | Verdict |
|---|---|---|
| within-run steering, stateless retrieval (FinSearchComp) | n=40, BH-corrected | **NEGATIVE** (steering −10/−15pp; compute +22.5pp) |
| within-run steering, stateless codegen (HumanEval) | n=82 ×2, paired-bootstrap | **NULL** (audit −1.2 n.s.) / **NEGATIVE** (exec-grounded repair −17.1 SIGNIF) |
| within-run depth+keep-best, stateful agentic (EOPS) | n=16 + holdout replication | **POSITIVE** (+16.4pp CI[+5.3,+29.8]; +8.3pp on disjoint slice) |
| analyst-prompt GEPA | search n=12 + frozen holdout n=6 | **NULL** (holdout exact tie vs default) |
| within-run topology (adaptiveRefine, mix/widen) | unmeasured | open — the one within-run lever left |
| across-run corpus flywheel (primed-vs-cold) | **n=0** | the canon's stated success criterion, never measured |
| multi-objective vector | **n=0** (machinery exists: `paretoFrontier`) | canon-required, unwired |
| cross-domain (csm/hr/email/… gym splits) | **n=0** | nearly free to run |
| live-product transfer | **n=0** | the product-value claim's own falsifier |
| tool/harness augmentation | SimpleQA: you.com lifts cheap models +70pp to parity | the **largest single effect measured anywhere in this program** |
| agent-authored strategies | feasible since `defineStrategy`; unmeasured | the skillification goal |

The within-run depth result (+16.4pp) was scored by keep-best and has not been measured under final-state scoring, so do not quote it as a gain until it is: [the same data can flip sign between the two rules](./leapfrog-program.md).

Reading of the map: the program has **over-sampled one cell** (within-run × prompt/strategy ×
single-objective × itsm × in-process × human) and the cells the canon itself designates as
the product (across-run, multi-objective, product-scope) are empty.

## Canon-compatibility audit

Checked against `architecture.md`, `learning-flywheel.md`, `eval-substrate.md`,
`roadmap-rsi.md`, `architecture-interpretations.md`, the untracked `.evolve` run record.

**Compatible / direct alignment:**
- Across-run = success (architecture §0.5.4: "That across-run curve is RSI, and it is THE
  success criterion (Gate B)"; roadmap: Gate B "not yet instrumented"). The axes frame
  *restates* the canon's own acknowledged gap.
- "Topology over prompt as the next within-run lever" — consistent with roadmap Phase 3
  (grow the ISA) being gated on findings reaching the planner.
- Platform-served intelligence is a **deployment-topology choice**, not an architecture
  violation — the kernel owns Scope/MCP/profiles; analysis attaches via hooks
  (architecture §1b). See the layer note for the one hard constraint
  (the judge firewall).

**Corrections the canon forces on the new framing:**
- "Within-run steering is mostly null" is **too gentle**: the adequately-powered rung-0
  result is *negative on every slice* (learning-flywheel §Honest status). The accurate
  law: **negative on stateless retrieval, null-to-negative on stateless codegen, positive
  on stateful agentic with keep-best checkpointing.** The boundary variable is state +
  a correctable middle band + the inability to cheaply resample.
- The canon already predicted the self-refine failure (architecture §10: "intrinsic
  self-refine degrades… the driver must re-investigate, not self-critique"). Our
  HumanEval repair −17.1pp is a *confirmation*, not news.

**Tensions / staleness to resolve (documentation debt, not design conflict):**
- `learning-flywheel.md` rung-0 verdict ("steering loses") is FinSearchComp-scoped and
  now needs the domain boundary added (EOPS depth win, canonical loop, +16.4pp).
- Every gate run to date is single-objective, while architecture §0.5.2–0.5.3 mandates a
  multi-objective vector with per-objective deployable checkers. This is the **largest
  internal inconsistency between practice and canon** — see the layer note.
- the untracked `.evolve` run record predates the canonical-loop result and the GEPA verdict; needs a
  state refresh (tracked separately from this doc set).

## The portfolio (what to multi-pursue)

Ranked by (decision-relevance × cheapness × independence):

1. **Across-run corpus A/B**  — primed-vs-cold at equal budget.
   The thesis test; doubles as the Tangle-Intelligence-value proof.
2. **Cross-domain replication**  — depth-vs-breadth on a
   second gym split (csm or hr). Validates or bounds the headline result.
3. **Multi-objective wiring**  — report the (correct, cost, wall)
   vector per strategy; lift-per-dollar. Mostly harvest, machinery exists.
4. **Topology evolution**  — adaptiveRefine/mix vs refine vs
   sample, n≥24 + holdout, the fitness fn already built.
5. **Strategy-author skill**  — an agent reads the losses and
   emits a `defineStrategy`; gate scores it. Small build; IS the skillification goal.

Explicitly **not** in the portfolio: more analyst-prompt GEPA (holdout-tied, flat
landscape), HALO plumbing (rich-analyst bet weakened by the prompt null), in-box sandbox
arms (platform-gated, #984).
