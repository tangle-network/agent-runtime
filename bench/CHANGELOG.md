# Changelog

## 7.0.0

Bench uses Runtime 15's protected candidate-execution types. Install Runtime
15 when using both packages in the same evaluator.

Stock Pier binds each captured graph leaf to the Runtime assignment and graph
route that actually executed it.

## 6.0.0

Bench uses Runtime 14's protected candidate-execution types. Consumers that
install Runtime alongside Bench should use Runtime 14 with this release.

Stock Pier executes sealed graph commands and binds the exact captured patch
to the evaluator's graph receipt. Declared check files remain available after
the sandbox closes. A graph that stops without a delivery stays unscored.

## 5.0.0

Bench's public candidate-execution types now use Runtime 12. When installing
Runtime alongside Bench for a candidate executor, use the same Runtime major
for both packages.

## 4.0.3

Terminal-Bench leaves interrupted verifiers unscored. Set
`TERMINAL_BENCH_EVIDENCE_DIR` to an absolute directory to retain the verifier
files, including output from interrupted runs. Completed verifiers still
supply the official pass or fail result.

## 4.0.2

The installed package includes the trial supervisor beside the code that
launches it, so an installed Factory CLI can start and settle a Pier trial.

## 4.0.1

The shared Pier executor now records the protected terminal trace required
for Runtime grading. The receipt keeps the actual trial interval, and
Runtime retains ownership of model accounting.

Published benchmark run records retain the publisher's reported usage when
the execution supplies it.

## 4.0.0

Bench's public candidate-execution types move to Runtime 11. Consumers that
import Runtime types alongside Bench should use the same major.

Pier can run an exact candidate from a standalone train or selection admission. The transport verifies the signed search, cell, and workspace identities before staging and retains the same protected results used by paired experiments.

## 3.0.0

Breaking: every adapter is now agent-eval's `BenchmarkAdapter` (agent-eval `^2.0.11`), the one benchmark contract, and agent-bench's own `BenchmarkAdapter`, `BenchScore` and the old `BenchTask` shape are gone.
An adapter is a `RuntimeBenchmark`, built with `runtimeBenchmark({ id, loadAll, evaluate, runtime })`:
- `name` is `id`.
- `loadTasks` is `loadAll`, and its `split` option is `subset` (the publisher's domain, category, language or dataset split).
- `judge` is `evaluate`, returning agent-eval's verdict `{ passed, score, notes, raw }` plus `judgeArtifacts` and `judgeUsage` (`resolved` is `passed`, `detail` is `notes`).
- `preflight`, `goldArtifact` and `output` move under `runtime`; `boxSetup`, `boxExtract` and `leafClient` are `runtime.workspaceSetup`, `runtime.workspaceExtract` and `runtime.worker`.
- A task is agent-eval's `BenchmarkDatasetItem`: the prompt is `payload.prompt` (read it with `runtime.prompt(task)`), and the publisher's subset is `payload.subset`.
- `loadDataset(split)` and `assignSplit` serve the same tasks by agent-eval's `deterministicSplit`, so agent-eval's benchmark runners take any adapter as is.

`answerScoreToBenchScore` is `answerScoreToEvaluation`.
`runBenchmarks` and `runGate` take `subset` for `split`, and the CLIs read `SUBSET` for `SPLIT`; `gate-cli` requires `BENCH`.
`agent-bench run` task scores and RunRecords say `passed` and `notes` for `resolved` and `detail`.
The reimplemented EnterpriseOps-Gym adapter is deleted: `agent-bench run enterpriseops-gym` runs ServiceNow's own runner and grader.

`agent-bench run healthbench-professional` runs openai/simple-evals' HealthBenchEval with its HealthBench Professional settings (GPT-5.4 low grader, length adjustment) on the openai/healthbench-professional release, fetched at a pinned revision at run time and never committed. OpenAI releases no official implementation, so these runs are never official; a registry entry's new `unofficial` names why.

`agent-bench run mlcr` runs MLCR v1.1 with its publisher's own runner and scorer: an OpenAI-compatible endpoint is a registered provider, the experiment is the publisher's smoke experiment, and the jury is the publisher's three judges or one substituted judge. The Wisedocs/mlcr-dataset release carries no license, so it is fetched at a pinned revision into the publisher checkout at run time and never committed.

## 2.0.0

Breaking: the public types now come from `@tangle-network/agent-runtime` `^9.0.3` (was `^8.0.1`); consumers move to agent-runtime 9 with it. 1.0.3 to 1.0.5 were tagged, never published, and their changes ship here. Recorded runs are graded with a fresh terminal-bench cache (#2550). Default judge and worker models move to the newest Router model in their tier: `deepseek/deepseek-v4.1-flash` for `deepseek-v4-flash` (bare `deepseek-v4.1-flash` where a slash would select a harness), `gemini-3.1-pro-preview` for the Trata hedge judge's `gemini-2.5-pro`, and `opencode/zai-coding-plan/glm-5.3` for atom-mcp-e2e's `glm-5-turbo`, which the bridge no longer serves. The Trata hedge and CADBench judges and the generated-eval discrimination gate now build profiles Runtime accepts (`maxVisibleOutputTokens`, `harness: 'cli-base'`); before, each was refused before any model call.

## 1.0.3

Release qualification grades the three recorded 2026-09-24 agent outputs (Terminal-Bench `hello-world` and `fix-permissions`, SWE-bench Verified `astropy__astropy-12907`) with their official judges through the packed archive, and refuses unless each grade matches its recorded verdict.
`scripts/grade-recorded-evidence.mjs` runs it; no model is called. The stray compiled `script_agent` bytecode is removed from the source tree.

## 1.0.2

Follows `@tangle-network/agent-runtime` 8.0.1 (`^8.0.1`). No code change.

## 1.0.1

Tagged, never published: its manifest asked for `@tangle-network/agent-runtime` `^8.0.1` before 8.0.1 existed on npm, and its changelog wrongly said 1.0.0 had not been published. 1.0.0 was published on 2026-11-07 (22:51Z) from the tag at b035d49d.

## 1.0.0

First stable release, graduating from 0.14.4, the last version on npm; 0.14.5 to 0.14.10 were never published.
Named break since 0.14.4: the `./benchmarks/frames` entry no longer exports `ResearchAnswer`, `ResearchTask`, `normalizeAnswer` or `parseCitations`, and other exports were removed or narrowed; `api-surface.json` is the full record and `node scripts/check-version-bump.mjs --archive` lists them against 0.14.4.
Later compatible changes ship as patch releases.

Benchmark execution and grading are unchanged. Dependencies are the Runtime 1.0 cohort from 0.14.10, one caret per first-party package: agent-eval `^1.0.0`, Sandbox `^1.0.1`, agent-knowledge `^23.0.0` and agent-interface `^5.9.0`.

## 0.14.10

Use the Runtime 1.0 cohort, one caret per first-party package: agent-eval `^1.0.0`, Sandbox `^1.0.1`, agent-knowledge `^23.0.0` and agent-interface `^5.9.0`.
Benchmark execution and grading are unchanged.

## 0.14.9

Use the Runtime cohort with Sandbox `>=0.62.15 <0.62.16`; 0.62.15 carries the profile-file mount errors.
Benchmark execution and grading are unchanged.

## 0.14.8

Use the Runtime cohort with Sandbox `>=0.62.14 <0.62.15`; 0.62.14 carries native-copy content omission.
Benchmark execution and grading are unchanged.

## 0.14.7

Use the Runtime cohort with Sandbox `>=0.61.1 <0.61.2 || >=0.62.2 <0.62.3`; 0.62.2 sends a trace id on `exec`.
Benchmark execution and grading are unchanged.

## 0.14.6

Use the Runtime cohort with Sandbox `>=0.61.1 <0.61.2`, the first Sandbox whose `onTiming` declaration type-checks under `exactOptionalPropertyTypes`.
Benchmark execution and grading are unchanged.

## 0.14.5

Use the Runtime 0.326 cohort: Sandbox `>=0.60.92 <0.60.93`, which `@tangle-network/agent-provider-tangle` 4.4.1 requires.
Benchmark execution and grading are unchanged.

## 0.14.4

Use the Runtime 0.321 cohort: Eval `>=0.214.0 <0.215.0` and Knowledge `^22.0.2`, whose Eval peer admits Eval 0.214.
Benchmark execution and grading are unchanged.

## 0.14.3

Align benchmark package dependencies with the Runtime release cohort in `release/cohort.json`.
Benchmark execution and grading are unchanged.

## 0.14.2

Use the qualified Eval 0.203 through 0.205, Interface 2.17, and Knowledge 19 cohort.
Consume Runtime 0.293 through the workspace dependency.
Benchmark execution and grading remain unchanged.

## 0.14.1

Require Interface 2.16 and Sandbox 0.60 through the shared catalog.
Consume Runtime 0.291 through the workspace dependency.
Benchmark execution and grading remain unchanged.

## 0.14.0

Require Eval 0.201 through 0.203, Interface 2.15, Knowledge 18, and Sandbox 0.58.4 through the shared catalog.
Consume Runtime 0.287 through the workspace dependency.

## 0.13.13

Require Knowledge 17.1.6 and Eval `>=0.191.0 <0.194.0` through the shared dependency catalog.
Benchmark behavior is unchanged.

## 0.13.12

Accept Eval 0.185 and 0.186 and require Knowledge 17.1.2 through the shared dependency catalog.
Benchmark behavior is unchanged.

## 0.13.11

Accept Eval 0.184 and require Knowledge 17.1.1 through the shared dependency catalog.
Benchmark behavior is unchanged.

## 0.13.10

Accept Sandbox SDK 0.47 through the shared dependency catalog.
Benchmark behavior is unchanged.

## 0.13.9

Accept agent-interface 2.11.0 through the shared dependency catalog.
Benchmark behavior is unchanged.

## 0.13.8

Accept Sandbox SDK 0.46 through the shared dependency catalog.
Benchmark behavior is unchanged.

## 0.13.7

Support Eval 0.183 and require Knowledge 17.1 through the shared dependency catalog.
Consume Runtime 0.249.0 through the workspace dependency.

## 0.13.6

Follow Runtime 0.244.0 through the workspace dependency. Benchmark APIs and grading are unchanged.

## 0.13.5

Consume Runtime 0.243.0 through the existing workspace dependency. Benchmark APIs and grading behavior are unchanged.

## 0.13.4

Require Interface `^2.10.0` and consume Runtime 0.242.0 through the published dependency ranges, keeping benchmark consumers on the checkpoint-training receipt contract.
Benchmark execution and grading behavior are unchanged.

## 0.13.3

Support Sandbox 0.41 and consume Runtime 0.233.1 through the published dependency ranges.

## 0.13.2

Allow Sandbox 0.40.x and consume Runtime 0.231.1 through the published dependency ranges.

## 0.13.1

Require Knowledge 17.0.2 for validated memory writes, matching the Runtime workspace cohort.

## 0.13.0

Remove the SWE and quant research campaign drivers, their historical fixtures, and the campaign-specific rollout ledger bridge from the source package.
These drivers depended on the retired `.loops` layout.
Public benchmark adapters and exports remain available.

## 0.12.2

Consume the agent-eval 0.182.0 and agent-knowledge 17.0.1 cohort with Runtime 0.227.0.

## 0.12.1

Keep the published Sandbox dependency range aligned with the supported 0.39.x cohort.

## 0.11.5

Consume Runtime 0.218, including asynchronous coordination address resolution for provider managers.

## 0.11.4

Admit Sandbox 0.39 through the shared dependency catalog and consume Runtime's retained result reconciliation fix.

## 0.11.3

Uses Runtime 0.209.0, Eval 0.180.0, and Knowledge 15.0.3 together, including named resource accounting and source-attributed resource reports.
SWE-bench setup, prompts, and patch extraction use the writable session workspace instead of a root-level directory.
Official grading behavior is unchanged.

## 0.11.2

Supports SWE-bench 5.x by detecting removed cache and namespace evaluator flags while retaining the 4.x path.

## 0.11.1

The published benchmark package now admits sandbox SDK 0.38.x, including consumer-ready runtime-edge readiness.

## 0.11.0

Adds caller-controlled start and resume inside managed benchmark shots.
Retains setup, final extraction, grading, and cleanup while recording every prompt and its observed usage.
The callback composes with outer retry attempts; learning policy and policy inference accounting remain consumer responsibilities.

## 0.9.4

Requires Runtime 0.202.0 so Bench consumers receive explicit failed-execution settlement and retained failure recovery.
Supports an optional Node test concurrency limit for hosts with constrained memory.

## 0.9.3

Requires Runtime 0.201.0, Interface 2.5.0, Eval 0.176, and Knowledge 15 for scoped candidate knowledge.
Publishing waits until dependency archives can be downloaded and integrity-checked, including registry propagation delays.

## 0.9.2

Requires Interface 2.4.0 and Runtime 0.200.0 for the shared execution contracts.

## 0.9.1

Omni agent engines use the configured optimizer model through the metered Anthropic endpoint.
Optimizer requests retain their exact output limits within the shared request ceiling.
The Runtime dependency follows 0.199.0.

## 0.8.34

The dependency range requires Knowledge 14.0.3 for the compatible Eval cohort.

## 0.8.33

Requires Eval `>=0.175.0 <0.176.0`, following Runtime 0.197.0.
No behavior change.

## 0.8.32

The dependency ranges now require Runtime 0.195.0, Eval 0.174, and Knowledge 14.

## 0.8.31

Manifest-only: the Sandbox dependency range now admits the published 0.37 cohort.

## 0.8.30

Manifest-only: the shared-contract ranges follow the 0.190.0 cohort — `agent-eval` `>=0.173.0 <0.174.0`, `agent-interface` `^2.3.0`, `agent-knowledge` `^13.0.1`, `sandbox` `>=0.36.4 <0.37.0`.

## 0.8.29

Manifest-only: the shared-contract dependency ranges follow the 0.187.0 cohort — `agent-eval` `^0.172.0`, `agent-interface` `^2.2.0`, `agent-knowledge` `^12.0.0`, `sandbox` `^0.36.3`.

## 0.8.28

### Interface 2 and Runtime 0.185.0 cohort

The published Bench manifest now requires Runtime 0.185.0 and the matching Interface 2
and Sandbox 0.36.1 dependency ranges through the workspace catalog.
Consumers that pin any cohort package must update it before installing Bench 0.8.28.

## 0.8.27

### Runtime 0.179.0 cohort

The published Bench manifest now requires Runtime 0.179.0 and the matching Eval,
Interface, Knowledge, and Sandbox dependency ranges.
Consumers that pin any cohort package must update it before installing Bench 0.8.27.

## 0.8.26

### Interface 1.8.0 cohort

The Interface catalog range becomes `^1.8.0`, matching the Runtime cohort.
Bench resolves Interface through the catalog, so its published manifest states the new range.
Nothing in bench changes behavior.

A consumer that pins Interface itself must move it with this package.

## 0.8.25

### Sandbox 0.34.0 cohort

The Sandbox catalog range becomes `>=0.34.0 <0.35.0`, matching the Runtime cohort.
Bench resolves Sandbox through the catalog, so its published manifest states the new range.
Nothing in bench changes behavior.

A consumer that pins Sandbox itself must move it with this package.

## 0.8.24

### Eval 0.170.0 cohort

The Eval catalog range becomes `>=0.163.2 <0.171.0`, matching the Runtime cohort. Bench resolves Eval through the catalog, so its published manifest states the new range. Nothing in bench changes behavior.

A consumer that pins Eval itself must move it with this package.

## 0.8.23

### Interface 1.6.0 cohort

The Interface catalog range becomes `^1.6.0`, matching the Runtime cohort. Bench resolves Interface through the catalog, so its published manifest states the new range. Nothing in bench changes behavior.

A consumer that pins Interface itself must move it with this package.

## 0.8.22

### Eval 0.163.2 and Knowledge 10.7.0 cohort

The Eval catalog range becomes `>=0.163.2 <0.164.0` and the Knowledge catalog range `^10.7.0`, matching the Runtime cohort. Bench resolves both through the catalog, so its published manifest states the new ranges. Nothing in bench changes behavior.

A consumer that pins Eval or Knowledge itself must move them with this package.

## 0.8.21

### Interface 1.4.0 cohort

The Agent Interface dependency range becomes `^1.4.0`, matching the Runtime cohort. Interface 1.4.0 adds the environment creation receipt and the provider-native child-task stream event; nothing in bench changes behavior.

## 0.8.20

### Official adapter evidence for tau, DABStep, and FinResearchBench

Official tau2/tau3 task loads stamp the upstream checkout commit and the installed `tau2` distribution version into task metadata, and the trajectory judge records both in its score detail.
A dirty checkout, a non-git bench directory, a missing `tau2` distribution, or a checkout that moved between load and judge now fails loud.
FinResearchBench records the judge turn's exact Runtime usage on `BenchScore.judgeUsage`, so an unproven judge cost stays unknown instead of reading as zero spend.
DABStep accepts an absolute `DABSTEP_DATASET_CSV` override for the released task rows, and its preflight error states where those rows come from.

## 0.8.19

- Align the Bench package with Runtime 0.143.0, Interface 1.3.0, and Sandbox 0.31.0.

## 0.8.18

- Align the Bench package with Runtime 0.142.3 and the Sandbox 0.29.0–0.30.0 compatibility range.

## 0.8.17

- Align the Bench package with Runtime 0.142.2 and Sandbox 0.30.0.

## 0.8.16

- Align the Bench package with Runtime 0.142.0, Eval 0.149.0, Knowledge 8.0.10, and Sandbox 0.29.0.

## 0.8.12

### Changed

- The first-party cohort this benchmark resolves through the workspace catalog moves with the runtime: `agent-interface` 0.53.0 to 1.0.0, `agent-eval` 0.145.15 to 0.145.21, `agent-knowledge` 8.0.1 to 8.0.5, and `sandbox` 0.27.0 to 0.27.1. Interface 1.0.0 publishes the surface of 0.56.0 unchanged and states a compatibility promise, so one interface copy resolves for the whole tree.

## 0.8.11

- Consume Runtime 0.135.3, Eval 0.145.15, Interface 0.53.0, Knowledge 8.0.1, and Sandbox 0.26.2 as one compatible set.

## 0.8.10

- Consume Runtime 0.134.9 and Knowledge 8.0.0 as one compatible dependency set.

## 0.8.9

- Consume Runtime 0.134.4, Eval 0.145.11, Interface 0.52.0, Knowledge 7.2.6, and Sandbox 0.26.1 as one compatible dependency set.

## 0.8.8

- Verify candidate execution against Runtime 0.133.6 and its terminal aggregate-token integrity result.

## 0.8.7

- Consume Runtime 0.132.11, Eval 0.145.2, Interface 0.47.0, Knowledge 7.2.4, and Sandbox 0.21.1 as one compatible dependency set.

## 0.8.6

- Consume Runtime 0.132.6 with the settled provider-model identity contract.

## 0.8.5

- Consume Runtime 0.132.5, Eval 0.145.0, and Knowledge 7.2.3 as one compatible dependency set.

## 0.8.4

- Consume Runtime 0.132.4, Eval 0.144.13, and Knowledge 7.2.2 as one compatible dependency set.

## 0.8.3

- Consume Runtime 0.132.1, Eval 0.144.12, and Knowledge 7.2.1 as one compatible dependency set.

## 0.8.2

- Consume Runtime 0.131.7, Eval 0.144.10, and Knowledge 7.2.0.

## 0.8.1

- Consume Eval 0.144.8 and Knowledge 7.1.3 so Bench uses the same published dependency family as Runtime 0.131.6.

## 0.8.0

- Consume Runtime 0.131.0, Eval 0.144.6, Interface 0.46.1, Knowledge 7.1.2, and Sandbox 0.19.4 as one compatible dependency set.

## 0.7.2

- Consume Runtime 0.129.0, Eval 0.144.4, Interface 0.43.1, Knowledge 7.0.11, and Sandbox 0.19.1 so benchmark model calls use the exact-profile execution boundary and the released optimizer callback contract without loading duplicate agent contracts.

## 0.7.1

- Consume Runtime 0.126.0 with Eval 0.143.0 and Knowledge 7.0.8, so campaign cost remains observed, estimated, or explicitly uncaptured across the complete benchmark dependency tree.

## 0.7.0

- Consume Runtime 0.123.0 with Eval 0.142.2, Interface 0.43.0, Knowledge 7.0.7, and Sandbox 0.17.2 as one compatible dependency set.
- Release under a new minor because Interface and Sandbox are pre-1.0 dependencies moving across minor boundaries.

## 0.6.0

- Consume Runtime 0.121.0 with Sandbox 0.16.0 so a clean install no longer requires the superseded Sandbox 0.15 line.
- Release under a new minor because Sandbox is a pre-1.0 dependency moving across a minor boundary.

## 0.5.0

- Consume Runtime 0.120.0 with Eval 0.140.1, Interface 0.40.0, Knowledge 7.0.4, and Sandbox 0.15.2.
- Released under a new minor, not a patch, because Knowledge crosses a major (6.1.11 -> 7.0.4) and Runtime crosses eleven minors. A `^0.4.9` range admits only patches, so shipping this alignment as 0.4.10 would hand every such consumer a major dependency move without a range change.
- Resolve the supervisor tree from the `{kind:'event', root, event}` journal envelope, and take the optional `controlAdapter` on the DSPy RLM trace engine, both by way of Eval 0.140.1. Bench calls neither surface directly, so no adapter code changed.

## 0.4.9

- Consume Runtime 0.109.2 with Eval 0.135.2 and Knowledge 6.1.11 so benchmark runs use the corrected paired promotion decisions.

## 0.4.8

- Consume Runtime 0.109.0 through the canonical `./kernel` entrypoint.
- Align Bench with Eval 0.135.1, Interface 0.36.0, Knowledge 6.1.10, Materialize 0.9.2, and Sandbox 0.15.2.

## 0.4.7

- Consume Runtime 0.108.1 with Eval 0.134.2, Interface 0.36.0, Knowledge 6.1.8, Materialize 0.9.2, and Sandbox 0.15.2.
- Keep the HumanEval Docker test executable portable across supported Node versions.

## 0.4.6

- Require typed proposal findings with explicit search or production origin throughout the SWE improvement loop.
- Consume Runtime 0.108.0 with Eval 0.134.1, Interface 0.36.0, Knowledge 6.1.7, Materialize 0.9.2, and Sandbox 0.15.2.

## 0.4.5

- Allow the zero-model Pier proof to complete a cold separate-verifier image build before its task and overall execution deadlines.
- Consume Runtime 0.107.5 with Eval 0.133.3, Interface 0.36.0, Knowledge 6.1.5, and Sandbox 0.15.1.

## 0.4.4

- Consume Runtime 0.107.2 and Sandbox 0.15.0 with the current Eval, Interface, and Knowledge packages.
- Publish fake Pier terminal results atomically so the full test suite cannot observe partial JSON.

## 0.4.3

- Consume Runtime 0.107.1 with Eval 0.133.0, Interface 0.36.0, and Knowledge 6.1.2.

## 0.4.2

- Consume `@tangle-network/agent-runtime` 0.106.x with Eval 0.131.0, Interface 0.35.0, and Knowledge 6.1.0.
- Build the package before checking its exports so verification works from a clean checkout.

## 0.4.1

- Read Runtime 0.105 candidate plans from their signed run cell, benchmark records, and profile activation.
- Allow only the fixed public executable path signed by the Runtime plan.
- Restore the real Pier failure/success proof against the current receipt layout.

## 0.4.0

- Add the resumable SWE improvement loop backed by the official GEPA engine.
- Isolate every concurrent candidate in its own Git worktree and authorize the exact candidate before execution.
- Include the complete Runtime, Bench, and installed SWE judge implementations in resume identity.
- Consume `@tangle-network/agent-runtime` 0.105.x, `@tangle-network/agent-eval` 0.126.6, and `@tangle-network/agent-knowledge` 5.0.1.

## 0.3.8

- Resolve package-owned fixtures and scripts from both source and compiled installs, and prove ToolLLM fixture loading from the packed package.

## 0.3.7

- Declare the public executable search path for Pier candidate entrypoints so the exact process contract can replay them against `@tangle-network/agent-runtime@0.102.0`.
- Align the portable agent contract with `@tangle-network/agent-interface@0.32.0`.
- Add the trace-driven SWE supervisor improvement loop with measured candidate worktrees and official Docker judging.
- Settle cancelled worker trees, isolate each cell's state, serialize judges with a kernel lock, and reject unfinished processes before patch extraction or scoring.

## 0.3.6

- Ship compiled ESM and declarations so Node can import the installed package without a TypeScript runtime.
- Check root, registry, and benchmark subpath imports with plain Node in addition to TypeScript 5, TypeScript 6, and Python package checks.
- Build explicitly before verification and publication so disabled lifecycle scripts cannot produce a package without compiled output.

## 0.3.5

- Build the workspace runtime before source type checks so the published-package verification command works from a clean checkout; the packed consumer still installs `@tangle-network/agent-runtime@0.97.0` from npm.

## 0.3.4

- Publish the current benchmark suite against `@tangle-network/agent-runtime@0.97.0` and align its evaluation dependency with runtime and knowledge at `@tangle-network/agent-eval@0.122.8`.

## 0.3.3

- Consume `@tangle-network/agent-runtime@0.94.9` so large candidate task-outcome and isolated-memory archives are validated before persistence, then recorded as artifact references instead of oversized embedded payloads.

## 0.3.2

- Run large Pier workspace identity checks from a hash-verified evaluator file, avoiding Linux command-size limits while preserving exact path, type, mode, length, hardlink, and content checks.
