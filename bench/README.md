# agent-runtime-bench

Published as `@tangle-network/agent-bench`, with independent CI and release checks for its TypeScript and Python surfaces.

**Read [`bench/HARNESS.md`](./HARNESS.md) FIRST.** It is the one maintained map: the commands, the `rollout → corpus → selector → CI → gate` data flow, the canonical-suite table, the wired/needs-creds/scaffolded matrix, and the gate one-liners, kept verified against source.

## Release

This package publishes from its own tag. A root `v*` tag publishes `@tangle-network/agent-runtime` only.

```bash
# after bench/package.json holds the new version on main; also admits the tag's qualifier to its runner group
pnpm release:tag agent-bench@<version> --commit <merged-sha>
```

Bump `bench/package.json` and cut the tag in the same release. The manifest resolves the first-party cohort through the workspace catalog, so a catalog move changes what this package publishes. `publish.yml` skips a version the registry already holds, so a bump without a tag leaves the registry serving the previous cohort to every consumer.

Confirm the release with `npm view @tangle-network/agent-bench version`.

## Use

```bash
pnpm add -D @tangle-network/agent-bench
```

```ts
import { resolveAdapter } from '@tangle-network/agent-bench'

const crag = resolveAdapter('crag')
const [task] = await crag.loadAll({ limit: 1 })
const verdict = await crag.evaluate(task, artifact) // { passed, score, notes, raw }
```

Every adapter is an agent-eval `BenchmarkAdapter` (`RuntimeBenchmark`), so agent-eval's benchmark runners take it as is.
Its `runtime` hooks are what an agent-runtime worker needs: `prompt`, `preflight`, the deliverable parser `output`, `workspaceSetup` and `workspaceExtract` in the box, and `worker` where the benchmark's own protocol is the worker.
`loadAll` returns every task in the publisher's order (`limit`, `ids`, and the publisher's `subset`: a domain, category or language), ignoring agent-eval's search/dev/holdout splits; `loadDataset(split)` serves the same tasks by agent-eval's `deterministicSplit`.
Build a new one with `runtimeBenchmark({ id, loadAll, evaluate, runtime })`.

## Published benchmarks through their own runners

`agent-bench run <benchmark> --target <target>` runs a published benchmark with its publisher's own runner and grader, unmodified, at the commit `src/published.ts` pins, and prints the publisher's score with what it measured:

```bash
TANGLE_API_KEY=... agent-bench run automationbench --target model:<router model> --tasks 5
agent-bench list
```

- `model:<router model>` calls the Tangle Router; a `:free` model takes its free test lane.
- `profile:<harness/model>` runs that harness with its own loop and tools through a CLI Bridge (`AGENT_BENCH_BRIDGE_URL`, default `http://127.0.0.1:3344/v1`, key in `AGENT_BENCH_BRIDGE_KEY`); the benchmark's tools reach it as caller-executed MCP tools, so the run measures `own-loop`.
- `app:<app>@<harness/model>` runs an agent app's executable profile on that harness through the same CLI Bridge, with the app's production model replaced by the harness model; the run records both.
- Each run records `measured` (`model-shaped`: the target as a model calling the benchmark's tools; `own-loop`: the agent with its own loop and tools), the judge, and `official: false` whenever a judge was substituted.
- The runner calls the target through a loopback meter that passes each call through and counts what the endpoint answered. A row in `<benchmark>-runrecords.jsonl` then carries the task's tokens, the served model and the time the publisher recorded. Tokens are complete only when the endpoint's answers account for all of them; otherwise the row keeps the known part with `tokensKnown: false`. `costUsd` is what the Router charged by its `X-Tangle-Cost-USD` header, which a streamed answer does not carry, for a run of one task and for every Harvey LAB task. In other runs of several tasks the row's cost stays unknown and `endpointUsage` in `<benchmark>-run.json` holds the total. A subscription harness has no price per call, so its rows have time and tokens and no cost. A host that reaches the Router only through an HTTP proxy runs unmetered.
- Arguments after `--` go to the publisher's runner unchanged. Publisher checkouts are cached in `~/.cache/agent-bench/published`.

## SWE-bench judge setup (the one block not in HARNESS.md)

```bash
python3 -m venv .venv && .venv/bin/pip install swebench==4.1.0   # SWE-bench harness; 5.x cannot grade our dataset
pnpm install                                              # tsx + link parent
# Docker daemon must be running (judges build/run per-instance images)
```

The judge needs only Docker; workers need a model key (Tangle router `TANGLE_API_KEY`, or a direct provider).

Live optimizer scripts require explicit token prices so cost records cannot be guessed.
Set `REFLECT_INPUT_USD_PER_MILLION`, `REFLECT_CACHED_INPUT_USD_PER_MILLION`, `REFLECT_CACHE_WRITE_USD_PER_MILLION`, and `REFLECT_OUTPUT_USD_PER_MILLION`.
Missing prices fail before an optimizer model call.

Retain every official per-test log and report before the temporary evaluator directory is removed:

```ts
const adapter = createSweBenchAdapter({
  captureEvaluatorArtifacts: ({ taskId, attemptSequence }) => ({
    destination: path.join(runDirectory, taskId, String(attemptSequence)),
  }),
})
const score = await adapter.evaluate(task, patch)
console.log(score.judgeArtifacts?.manifestPath)
```

Each destination contains the untouched evaluator tree under `evaluator/`, raw `stdout.bin` and `stderr.bin` under `process/`, and `receipt.json` with per-file SHA-256 values plus a whole-tree SHA-256.
The destination must be unique and absent; an existing path fails loud instead of overwriting evidence.
Failed evaluators throw `StagedJudgeError` with the same `judgeArtifacts` receipt after retaining partial logs.

## Official-data adapters: tau2/tau3, DABStep, FinResearchBench, TaxCalcBench

Fixture mode (`TAU2_FIXTURES=1`, `TAU3_FIXTURES=1`, `DABSTEP_FIXTURES=1`, `FINRESEARCHBENCH_FIXTURES=1`) proves adapter plumbing only.
A fixture result is never a benchmark score.
A benchmark score requires the official data below plus the benchmark's own judge, and nothing else counts.

| Adapter | Official data | Judge |
|---|---|---|
| `tau2-bench` / `tau3-banking` | `TAU2_BENCH_DIR` / `TAU3_BENCH_DIR` = clean git checkout of [sierra-research/tau2-bench](https://github.com/sierra-research/tau2-bench); domain via `TAU2_DOMAIN` / `TAU3_DOMAIN` | tau2's own reward recomputation over a tau `results.json` trajectory |
| `dabstep` | `DABSTEP_DIR` = checkout of [EnvCommons/DABStep](https://github.com/EnvCommons/DABStep) (`grade.py`, `splits/`, `files/`); released `dataset.csv` beside it or via `DABSTEP_DATASET_CSV` | official `grade.py`, deterministic, no LLM |
| `finresearchbench` | `FINRESEARCHBENCH_DATA_FILE` = JSON/JSONL export whose rows carry `judge_system_prompt` and `judge_prompt_template` | official logic-tree model judge over the Tangle router (`TANGLE_API_KEY`) |
| `taxcalcbench` | `TAXCALC_BENCH_DIR` = clean checkout of [column-tax/tax-calc-bench](https://github.com/column-tax/tax-calc-bench) (MIT) at the commit the adapter pins | the publisher's TY2025 line scorer, deterministic, no LLM; a missing line is wrong |

**tau2/tau3.**
Run `uv sync --extra knowledge` inside the checkout and set `AGENT_BENCH_PYTHON=<checkout>/.venv/bin/python3` so the loader and judge run in the interpreter that holds the `tau2` distribution.
Every official load stamps `upstreamCommit` (checkout HEAD) and `upstreamVersion` (installed `tau2` distribution) into task metadata, and fails loud on a dirty or non-git checkout or a missing distribution.
The judge re-resolves the pin, refuses a checkout or interpreter that moved after load, and writes both values into its score detail.
A trajectory score needs a tau `results.json` produced by the paid tau simulation (agent plus user simulator); the adapter only recomputes the official reward from that artifact.

**DABStep.**
The git checkout does not ship `dataset.csv`.
The row file (`task_id,question,guidelines,all_golds_by_task`) is distributed with the OpenReward DABStep environment, which mounts it at `/orwd_data/dataset.csv`.
The public [adyen/DABstep](https://huggingface.co/datasets/adyen/DABstep) release carries the task rows without golds (`data/tasks/all.jsonl`; answers withheld for the leaderboard) and a 10-task dev split with reference answers (`data/tasks/dev.jsonl`).
Point `DABSTEP_DATASET_CSV` at an absolute row-file path when the checkout and the rows live apart.

**FinResearchBench.**
The judge is a model call, so its score records the exact judge turn usage on `BenchEvaluation.judgeUsage` (tokens, cost, model).
`tokensKnown: false` and `usdKnown: false` survive verbatim; an unknown judge cost never reads as zero spend.
`FINRESEARCHBENCH_JUDGE_MODEL` (or `JUDGE_MODEL`) selects the judge; `FINRESEARCHBENCH_PASS_THRESHOLD` moves the resolve bar from 0.8.

**TaxCalcBench (tax year 2025).**
Practice only, never a final exam: the 50 expected returns are public, so an agent with web search can look them up.
No case is ever in the `holdout` split, and every score carries `raw.answersArePublic`.
Run it with the web off, or log every search and count a run as wrong when it looked for the case, as the publisher does.
The publisher asks that its inputs, answers and model outputs stay out of model training, so keep run records and traces of it out of training sets too.

`score` and `passed` are the strict whole return: every scored line right to the dollar.
`dimensions.lineScore` is the share of lines right.
The publisher's scorer reads a line it cannot find or parse as 0, so it accepts a return that leaves out a line whose right value is 0 (251 of the 820 scored lines).
Here that line is wrong unless the return gives it once and says 0 or leaves the amount blank; text such as "Undetermined" is no answer.
`raw.publisherStrict` keeps the publisher's own verdict, which is the one to compare with its leaderboard.
A `run-benchmarks` row keeps the score, the line counts and the return but not `raw`: say "practice, public answers" wherever you quote it, and call `gradeTaxReturns` on the saved return for the rest.

Three cases expect a deduction the input says has no evidence: `ty25-ca-008`, `ty25-il-003` and `ty25-va-002`.
The publisher changed the expected return of `ty25-va-006` on 2026-12-03, so older scores of that case differ.
All four carry a `warning` in their metadata and score; the publisher's [open issues](https://github.com/column-tax/tax-calc-bench/issues) question more.

The setup downloads the taxpayer's PDFs from GitHub into `./taxpayer-documents`, so the box must reach GitHub at setup and the worker must be able to open files.
The judge's Python (`AGENT_BENCH_PYTHON`) needs `lxml` and `numpy`.

## Pier custom candidates

The package executes a branded `PreparedAgentCandidateExecution` from `@tangle-network/agent-runtime` through one atomic API and ships `pier_agents.tangle_candidate:TangleCandidateAgent` as its thin Pier transport.
Use `createPierCandidateExecutionOptions` in Runtime's `placeCell` execution callback to run sealed experiment cells through this transport.
For a standalone train or selection cell, pass the same factory to
`executeAgentCandidateSearchCell` as its `execution` callback and use a
`FilePierCandidateTrialController<'search'>`. The transport preserves the
admitted search identity through the verifier. Final assessment uses paired
experiment evidence.
The executor recreates every input from runtime-verified file bytes and reveals model credentials only inside the claimed execution callback.
An experiment can execute a code workspace, a materialized profile, and a measured Knowledge snapshot together. Pier checks the Knowledge files and optional retrieval configuration against the sealed bundle and excludes its own injected paths from the task patch.
Pier owns the task container and verifier; protected model usage and traces stay in `@tangle-network/agent-eval` and are finalized by the shared runtime.
`FilePierCandidateTrialController` atomically reserves a unique Pier job, then persists the supervisor PID, process-session identity, and that job's exact Docker projects so a fresh evaluator process can stop and remove an abandoned trial.
Use `createPierTaskTrialController` when each approved task digest already maps to an evaluator-owned Pier task directory. Give it the pinned Pier command and jobs directory. It launches exactly that task and reads the official result and patch through the same controller on completion or recovery. The evaluator still owns task staging and authorization.

For a zero-model task, set `graphDispatch: true` on `createPierTaskTrialController`. The bundled coordinator runs one command at a time in each task container under the candidate UID, so it can stop the command and its descendants before accepting evidence. Separate trials still run concurrently. Pier keeps the graph run record in its evaluator-owned trial log and captures the task patch through its usual artifact hook. A graph that ends without a deliverable retains its run record as failure evidence and skips Runtime grading.

Stock Pier copies only the files declared in a command node's `outputs` after its candidate processes have stopped. Runtime checks their size and retains them in the trial's artifact store, including when the command fails. An unchanged, missing or unsafe file makes that check incomplete.

Stock Pier can also run the bundle's signed command as the admitted profile leaf. Set `graphLeafDispatch: true` with `graphDispatch: true`. The leaf takes the exact benchmark instruction, starts before other graph commands and returns one JSON object on stdout. The controller accepts one such launch per trial and retains its exit, output, profile plan and graph assignment in the executor receipt. Subsequent verification still uses the official captured task patch.

A model-backed leaf needs a zero-cost grant from the evaluator's existing model port and a task container confined to the signed gateway domain. Its graph allocation must cover the entire trial grant. Runtime keeps the leaf's actual token and cost counts unknown until the trial owner closes and checks the authoritative model settlement.

Custom evaluators can use `FilePierCandidateTrialController` with a graph-aware launcher and durable result reader. The launcher receives `staged.graphInvocationPath` from Runtime's signed plan and calls `runProtectedCandidateGraph` with its isolated command and agent executors. The durable reader returns the graph registry record and the digest of the evaluator-captured task patch.
Run `PIER_REPO=/path/to/pier pnpm verify:pier` for the zero-model failure/pass and fresh-process recovery proof, and see `HARNESS.md` for the exact invocation and failure contract.
From an installed npm package, expose the shipped Python module with `export PYTHONPATH="$(npm root)/@tangle-network/agent-bench${PYTHONPATH:+:$PYTHONPATH}"` before invoking Pier.

## Control execution within a managed shot

Supply `execute` to control whole sandbox prompts while Bench owns setup, extraction, grading, and cleanup.
Your policy can inspect permitted working checks through the existing sandbox handle.

```ts
import { runBenchmarks, type BenchExecution } from '@tangle-network/agent-bench'
import { executionOptions, chooseNextPrompt } from './policy.js'

const execute: BenchExecution = async ({ run, prompt, signal }) => {
  const first = await run.start(prompt)
  const correction = await chooseNextPrompt({ first, box: run.box, sessionId: run.sessionId, signal })
  if (correction !== undefined) await run.resume(correction)
}

const report = await runBenchmarks({ ...executionOptions, execute })
```

The consumer supplies and identifies `chooseNextPrompt`; Bench provides no learning policy.
`perTask[].prompts` retains each invocation and its observed worker cost, including partial failures.
See [the execution contract](./HARNESS.md#caller-controlled-prompts-within-a-task) for accounting, retry composition, and lifecycle limits.
