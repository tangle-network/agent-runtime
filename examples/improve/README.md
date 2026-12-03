# Improve a profile

## When to use it

Use `improve()` to assess a candidate on cases hidden from its optimization method.
The selected surface can be one field, several fields, or the complete profile.

Runtime freezes the input profile, exposes only the selected surface to one complete optimization method, and re-measures the baseline and selected candidate on the final-test partition. It returns a detached candidate. It never mutates the live profile and it never activates the result.

This example demonstrates the maintained profile improvement API.

## Run it

```bash
pnpm build
pnpm tsx examples/improve/improve.ts
```

The example is offline.
An Eval analyst registry inspects a deterministic trace through Runtime's `observe` adapter and sends its findings into `improve`.
Its method, agent, and judge are deterministic, allowing inspection of partition separation, cost receipts, and the final decision.

```text
improve() proposed a detached prompt candidate and measured it on final-test scenarios
decision: ship  lift: 1.000
candidate prompt: PROMOTED
live prompt unchanged: BASELINE
```

## Native search

```bash
pnpm build
export FINAL_EVIDENCE_LEDGER="$PWD/rule-evidence.jsonl"
export FINAL_EVIDENCE_REQUEST_ID=rule-search
pnpm tsx examples/improve/search.ts ./rule-search
```

`search.ts` runs `improve()` with `searchMethod(...)` instead of a complete method.
A deterministic proposer adds one prompt rule per proposal, and each rule has a fixed effect on the score.
The kernel grows a tree of prompt candidates, measures each on the train and selection splits, and claims once on the 24 sealed test tasks.
Use the same evidence ledger for every search over this task pool. To resume, run the command again with the same directory and request ID. A finished search returns its recorded result.

```text
nodes 8, edges 9, cells 190, claim ship
decision: ship (finalist node_0983… beat the root on the 24 test units at confidence 0.9833 (3 finalists, family-wise 0.95))
test lift 0.142 [0.127, 0.158]
```

Its cells run on one `routerLane({ capacity: 4, cellUsd: 0.0001 })`: each cell makes one priced call with an enforced $0.0001 maximum, so the lane holds each cell to it.
Each attempt is recorded under its run id in `<search dir>/attempts/`, and its spans go to `<search dir>/spans.otlp.jsonl`.

The search runs `searchMethod`'s defaults, Eval's `aide()` policy and `asha()` allocator.
`aide()` spends 5 of the 8 proposals on one-rule drafts from the baseline, so this run keeps 2 of the 3 positive rules (0.12 and 0.02).
Pass `policy: incumbent()` with `allocation: uniform()` for the hill climb.
On this additive example the hill climb keeps all three positive rules (0.22) at test lift 0.237 [0.217, 0.255], with 224 cells.

## What the call owns

1. Extract the exact profile coordinate named by `surface`.
2. Bind resumable work to `executionRef`, the complete baseline profile, and the selected surface.
3. Let the supplied method generate and select candidates using train and selection cases only.
4. Independently execute the frozen baseline and selected candidate on the untouched final-test cases.
5. Return `ship` only when the configured paired comparison clears its evidence policy.
6. Leave review and activation to separate, explicit operations.

A candidate does not need optimizer lineage. `proposeAuthoredAgentProfileImprovement` admits a complete profile authored by a person or supervisor to the same sealed measurement, review, and activation path. Hand-authored and optimizer-produced changes face the same gate.

## What this example does not prove

The literal `BASELINE` → `PROMOTED` fixture proves the integration contract. It does not establish that GEPA, Omni, SkillOpt, Prime Agent, an RLM analyst, or any other method improves a real benchmark.

For a production method, replace the deterministic method with `officialGepa(...)`, `officialSkillOpt(...)`, or another complete method from `@tangle-network/agent-eval`, then supply real disjoint partitions and the benchmark's own evaluator.

Paid reproductions and learning campaigns belong in consuming labs, with registered partitions, budgets, and retained results.
The older `bench/src/swe-self-improve.mts` driver uses `runStrategyEvolution`; it does not verify this API.

See [`docs/improve.md`](../../docs/improve.md) for optimizer setup, redaction, provenance, proposals, review, and activation.
