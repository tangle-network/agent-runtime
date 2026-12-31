/**
 * SWE-bench Verified adapter. Worker artifact = a unified-diff patch. Judge =
 * the official `swebench` harness: apply the patch in the instance's Docker
 * image, run FAIL_TO_PASS + PASS_TO_PASS, report `resolved`. Fully deterministic
 * — no LLM judge.
 *
 * Requires: the bench `.venv` with `swebench` installed + a running Docker
 * daemon (per-instance images are pulled/built on first run).
 *
 * Process/Docker/report plumbing is shared via ./_harness; this file owns the
 * SWE-specific pieces: the patch OutputAdapter, the dataset dump, and the
 * predictions-file → run_evaluation argv → report-shape mapping.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OutputAdapter } from '@tangle-network/agent-runtime/kernel'
import {
  preflightVenvImports,
  readJsonReport,
  runStagedJudge,
  runVenvPython,
  safeRunId,
  stageFile,
  type StagedRunCaptureSpec,
} from './_harness'
import { type BenchEvaluation, type BenchTask, type LoadOptions, type RuntimeBenchmark, runtimeBenchmark } from './types'

/** Root-level directories are not writable in every sandbox; use the session workspace. */
const SWE_REPO_DIR = './swe-bench-repo'

/**
 * The SWE deliverable's FALLBACK parser, from the agent's event STREAM.
 *
 * The PRIMARY deliverable is `workspaceExtract` below: a `git diff` of the agent's
 * actual edits, read from the cloned repo's STATE inside the box (standard
 * SWE-bench practice). This event-stream parse only runs when that diff is empty
 * — a model that edited the source correctly but never printed a fenced diff (the
 * exact failure this replaces) still scores off its real changes, not its prose.
 */
export const swePatchOutput: OutputAdapter<string> = {
  parse(events) {
    let text = ''
    for (const ev of events) {
      const d = (ev as { data?: Record<string, unknown> })?.data
      const t = d?.finalText ?? d?.text ?? d?.result
      if (typeof t === 'string' && t.length > 0) text = t
    }
    // Last ```diff/```patch fenced block (the contract the prompt asks for);
    // fall back to the raw text so a fence-less but valid diff still reaches the judge.
    const fences = [...text.matchAll(/```(?:diff|patch)?\s*\n([\s\S]*?)```/g)]
    const last = fences.at(-1)?.[1]
    return (last ?? text).trim()
  },
}

const DATASET = 'princeton-nlp/SWE-bench_Verified'
/** The name our predictions carry. The harness names its report and its log directory after it. */
const MODEL_NAME = 'agent-runtime-bench'
export type SweBenchCacheLevel = 'none' | 'base' | 'env' | 'instance'

export interface SweBenchArtifactCaptureContext {
  readonly taskId: string
  readonly runId: string
  /** One-based sequence unique within this adapter instance. */
  readonly attemptSequence: number
}

export interface SweBenchAdapterOptions {
  /** Limit for the whole evaluator process. Keep it well above the harness's own limit for one test
   *  run (1,800 seconds): past ours nothing is scored, past the harness's the patch failed. */
  readonly timeoutMs?: number
  readonly cacheLevel?: SweBenchCacheLevel
  /**
   * Return a unique destination for any attempt whose complete official
   * evaluator directory and process logs should be retained.
   */
  readonly captureEvaluatorArtifacts?: (
    context: SweBenchArtifactCaptureContext,
  ) => StagedRunCaptureSpec | undefined
}

const SWE_CACHE_LEVELS = new Set<SweBenchCacheLevel>(['none', 'base', 'env', 'instance'])

function scorerNamespace(): 'swebench' | 'none' {
  const namespace = process.env.SWEBENCH_NAMESPACE ?? 'swebench'
  if (namespace !== 'swebench' && namespace !== 'none') {
    throw new Error(`SWEBENCH_NAMESPACE must be swebench|none, got "${namespace}"`)
  }
  return namespace
}
/** Paths left out of a graded patch. The judge applies the gold `test_patch` itself, so an edit to a
 *  test would collide with it. Build output is not work. Product code under such a path, for example
 *  `django/test/`, is left out too. */
export const SWE_PATCH_EXCLUDES: readonly string[] = [
  '**/tests/**',
  '**/test/**',
  'test_*.py',
  '**/test_*.py',
  '*_test.py',
  '**/*_test.py',
  'conftest.py',
  '**/conftest.py',
  '**/__pycache__/**',
  '**/*.pyc',
  '**/*.so',
  '**/*.egg-info/**',
  '**/.pytest_cache/**',
].map((path) => `:(exclude,glob)${path}`)

interface SweReport {
  resolved_instances?: number
  resolved_ids?: string[]
  unresolved_ids?: string[]
  empty_patch_ids?: string[]
  completed_ids?: string[]
  incomplete_ids?: string[]
  error_ids?: string[]
  submitted_ids?: string[]
}

function stringIds(report: Record<string, unknown>, key: keyof SweReport): string[] {
  const value = report[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`swe-bench: malformed ${key}`)
  }
  return value
}

/** The two messages of the harness's `EvaluationError` that say the patch failed, as swebench 4.1.0
 *  and 5.0.2 write them in `run_evaluation.py`. SWE-bench counts both as failures. */
const PATCH_FAILURES = [/^Test timed out after \d+ seconds\.$/, /^>>>>> Patch Apply Failed:$/]

const EVALUATION_ERROR = 'swebench.harness.utils.EvaluationError: '

/** What `EvaluationError` said, from the instance's `run_instance.log`. The log ends each traceback
 *  with `swebench.harness.utils.EvaluationError: <id>: <message>` in 4.1.0, and with
 *  `Error in evaluation for ` before the id in 5.0.2. In 4.1.0, printing the error logs it again
 *  until Python gives up, so some lines have no message. The log also holds the agent's diff, where
 *  only `\n` ends a line: `^` in a regular expression would also match after a `\r` or U+2028 that
 *  the agent wrote, and let it add an error of its own. */
function evaluationErrors(taskId: string, log: string): string[] {
  const lines = log
    .split('\n')
    .filter((line) => line.startsWith(EVALUATION_ERROR))
    .map((line) => line.slice(EVALUATION_ERROR.length).replace(/^Error in evaluation for /, ''))
    .filter((line) => line !== '<exception str() failed>')
    .map((line) => (line.startsWith(`${taskId}: `) ? line.slice(taskId.length + 2) : line))
  return [...new Set(lines)]
}

/**
 * Convert one official report into a score without turning evaluator failures into agent failures.
 * The report lists an instance under `error_ids` for both, so its log decides: a patch that does not
 * apply or makes the tests run past the limit failed. Every other error throws, also one this code
 * does not know and one without a log.
 */
export function scoreSweReport(taskId: string, value: unknown, instanceLog = ''): BenchEvaluation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('swe-bench: report must be an object')
  }
  const report = value as Record<string, unknown>
  const statusIds = {
    resolved: stringIds(report, 'resolved_ids'),
    unresolved: stringIds(report, 'unresolved_ids'),
    emptyPatch: stringIds(report, 'empty_patch_ids'),
    completed: stringIds(report, 'completed_ids'),
    incomplete: stringIds(report, 'incomplete_ids'),
    error: stringIds(report, 'error_ids'),
  }
  const submitted = stringIds(report, 'submitted_ids')
  const mentioned = Object.values(statusIds).flat()
  if (
    mentioned.some((id) => id !== taskId)
    || (submitted.length > 0 && (submitted.length !== 1 || submitted[0] !== taskId))
  ) {
    throw new Error(`swe-bench: report identity mismatch for ${taskId}`)
  }
  if (statusIds.error.includes(taskId) || statusIds.incomplete.includes(taskId)) {
    const errors = evaluationErrors(taskId, instanceLog)
    const failure = errors.length === 1 ? errors[0] : undefined
    if (
      failure === undefined
      || !statusIds.error.includes(taskId)
      || !PATCH_FAILURES.some((known) => known.test(failure))
    ) {
      const said = errors.length > 0 ? errors.join('; ') : 'no EvaluationError in its log'
      throw new Error(`swe-bench: evaluator failed for ${taskId}: ${said}`)
    }
    const notes = JSON.stringify({ ...report, patch_failure: failure })
    return { passed: false, score: 0, notes, raw: report }
  }
  const outcomes = [
    statusIds.resolved.includes(taskId),
    statusIds.unresolved.includes(taskId),
    statusIds.emptyPatch.includes(taskId),
  ]
  if (outcomes.filter(Boolean).length !== 1) {
    throw new Error(`swe-bench: report has no unique outcome for ${taskId}`)
  }
  if ((outcomes[0] || outcomes[1]) && !statusIds.completed.includes(taskId)) {
    throw new Error(`swe-bench: report lacks a completed evaluation for ${taskId}`)
  }
  const resolved = outcomes[0]
  return { passed: resolved, score: resolved ? 1 : 0, notes: JSON.stringify(report), raw: report }
}

export function sweEvaluationArgv(args: {
  readonly predictionsPath: string
  readonly runId: string
  readonly instanceId: string
  readonly cacheLevel: SweBenchCacheLevel
  readonly namespace?: 'swebench' | 'none'
}): string[] {
  return sweEvaluationArgvForHarness(args, true)
}

function sweEvaluationArgvForHarness(args: {
  readonly predictionsPath: string
  readonly runId: string
  readonly instanceId: string
  readonly cacheLevel: SweBenchCacheLevel
  readonly namespace?: 'swebench' | 'none'
}, legacyFlags: boolean): string[] {
  const common = [
    '-m', 'swebench.harness.run_evaluation',
    '--dataset_name', DATASET,
    '--predictions_path', args.predictionsPath,
    '--run_id', args.runId,
    '--instance_ids', args.instanceId,
    '--max_workers', '1',
  ]
  if (!legacyFlags) return common
  return [...common, '--namespace', args.namespace ?? scorerNamespace(), '--cache_level', args.cacheLevel]
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function sweMetadata(task: BenchTask): { repo: string; base: string } {
  const repo = String(task.metadata?.repo ?? '')
  const base = String(task.metadata?.base_commit ?? '')
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`swe-bench: invalid repo metadata for ${task.id}: ${repo}`)
  }
  if (!/^[0-9a-f]{7,40}$/i.test(base)) {
    throw new Error(`swe-bench: invalid base_commit metadata for ${task.id}: ${base}`)
  }
  return { repo, base }
}

export function createSweBenchAdapter(options: SweBenchAdapterOptions = {}): RuntimeBenchmark {
  if (
    options.timeoutMs !== undefined
    && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)
  ) throw new Error('swe-bench: timeoutMs must be a positive integer')
  const cacheLevel = options.cacheLevel ?? 'env'
  if (!SWE_CACHE_LEVELS.has(cacheLevel)) throw new Error('swe-bench: invalid cacheLevel')
  if (
    options.captureEvaluatorArtifacts !== undefined
    && typeof options.captureEvaluatorArtifacts !== 'function'
  ) throw new Error('swe-bench: captureEvaluatorArtifacts must be a function')
  let attemptSequence = 0
  let legacyFlags: boolean | undefined
  return runtimeBenchmark({
    id: 'swe-bench-verified',

    async loadAll(opts: LoadOptions = {}) {
      const limit = opts.limit ?? 10
      const split = opts.subset ?? 'test'
      // Dump instances as JSON via the datasets loader (HF download on first run).
      const script = `
import json, sys
from datasets import load_dataset
ds = load_dataset(${JSON.stringify(DATASET)}, split=${JSON.stringify(split)})
ids = set(json.loads(sys.argv[1])) if len(sys.argv) > 1 and sys.argv[1] else None
out = []
for r in ds:
    if ids is not None and r["instance_id"] not in ids:
        continue
    out.append({
        "instance_id": r["instance_id"], "repo": r["repo"], "base_commit": r["base_commit"],
        "problem_statement": r["problem_statement"], "patch": r["patch"], "test_patch": r["test_patch"],
        "FAIL_TO_PASS": r["FAIL_TO_PASS"], "PASS_TO_PASS": r["PASS_TO_PASS"],
        "version": r.get("version"), "environment_setup_commit": r.get("environment_setup_commit"),
    })
    if ids is None and len(out) >= ${limit}:
        break
print(json.dumps(out))
`
      const stdout = await runVenvPython(script, [opts.ids ? JSON.stringify(opts.ids) : ''])
      const rows = JSON.parse(stdout) as Array<Record<string, unknown>>
      return rows.map(
        (r): BenchTask => ({
          id: String(r.instance_id),
          payload: {
            subset: split,
            prompt: [
              `Repository: ${r.repo} @ ${r.base_commit}`,
              '',
              `The repository is ALREADY cloned at ${SWE_REPO_DIR} relative to your initial session workspace, checked out at commit ${r.base_commit}. Work there directly (\`cd ${SWE_REPO_DIR}\`); do not re-clone.`,
              '',
              'Resolve this issue by editing the repository SOURCE so the failing tests pass without breaking the passing ones. Do NOT edit test files — the evaluation runs hidden tests on a fresh checkout, so editing tests does not count. Keep the change minimal and confined to the cloned repo.',
              'Work iteratively: reproduce the issue, implement the fix in the source, and re-run the relevant tests until they pass. You do NOT need to print the diff — the harness reads your source edits directly from the repo, including uncommitted changes.',
              '',
              '--- Issue ---',
              String(r.problem_statement ?? ''),
            ].join('\n'),
          },
          metadata: r,
        }),
      )
    },

    async evaluate(task: BenchTask, artifact: string): Promise<BenchEvaluation> {
      const useLegacyFlags = await ensureLegacyFlags()
      const runId = safeRunId('bench', task.id)
      const capture = options.captureEvaluatorArtifacts?.({
        taskId: task.id,
        runId,
        attemptSequence: ++attemptSequence,
      })
      return runStagedJudge({
        tmpPrefix: 'swebench-',
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(capture === undefined ? {} : { capture }),
        // Debug: retain the staged dir (holds swebench's per-instance apply/run
        // logs) for post-mortem when SWEBENCH_KEEP_TMP is set. Off by default.
        ...(process.env.SWEBENCH_KEEP_TMP ? { keepTmp: true } : {}),
        async stage(dir) {
          await stageFile(
            join(dir, 'preds.json'),
            JSON.stringify([
              { instance_id: task.id, model_name_or_path: MODEL_NAME, model_patch: artifact },
            ]),
          )
        },
        // The official evaluation harness. Pulls/builds the instance image, applies
        // the patch, runs the test spec, writes a per-run report JSON in cwd.
        argv: (dir) => sweEvaluationArgvForHarness({
          predictionsPath: join(dir, 'preds.json'),
          runId,
          instanceId: task.id,
          cacheLevel,
          namespace: scorerNamespace(),
        }, useLegacyFlags),
        async parseReport(dir) {
          const report = await readJsonReport<SweReport>(join(dir, `${MODEL_NAME}.${runId}.json`))
          const logDir = join(dir, 'logs', 'run_evaluation', runId, MODEL_NAME, task.id)
          const log = await readFile(join(logDir, 'run_instance.log'), 'utf8').catch(() => '')
          return scoreSweReport(task.id, report, log)
        },
      })
    },

    runtime: {
      output: swePatchOutput,

      // Extract the patch from repo STATE, not printed text: stage every edit the
      // agent made in the cloned repo and diff it against the checked-out
      // base_commit (`HEAD`), without `SWE_PATCH_EXCLUDES`. Without `--binary`, one
      // binary file makes `git apply` refuse the whole patch. The
      // paths come out `a/<repo-relative>` (cwd = repo root), matching the gold
      // patch format the swebench judge's `git apply` expects.
      // Pre-stage: clone the instance repo at base_commit into SWE_REPO_DIR so the
      // agent only edits (the harness owns the checkout — a stochastic model can't be
      // trusted to clone to an exact path). `--quiet` keeps the exec output small.
      workspaceSetup(task) {
        const { repo, base } = sweMetadata(task)
        return {
          command: `rm -rf ${shellQuote(SWE_REPO_DIR)} && git clone --quiet ${shellQuote(`https://github.com/${repo}`)} ${shellQuote(SWE_REPO_DIR)} && git -C ${shellQuote(SWE_REPO_DIR)} checkout --quiet ${shellQuote(base)}`,
        }
      },
      workspaceExtract() {
        return {
          command: `git -C ${shellQuote(SWE_REPO_DIR)} add -A && git -C ${shellQuote(SWE_REPO_DIR)} diff --cached --binary -- . ${SWE_PATCH_EXCLUDES.map(shellQuote).join(' ')}`,
        }
      },

      async preflight() {
        await preflightVenvImports({
          modules: ['swebench'],
          requireDocker: true,
          fix:
            `Fix: (1) python3 -m venv bench/.venv && bench/.venv/bin/pip install 'swebench>=4,<6' ; ` +
            `(2) ensure the Docker daemon is running (the judge builds per-instance images).`,
        })
        legacyFlags = await detectLegacyFlags()
      },

      async goldArtifact(task: BenchTask) {
        const gold = task.metadata?.patch
        return typeof gold === 'string' ? gold : undefined
      },
    },
  })

  async function detectLegacyFlags(): Promise<boolean> {
    const script = `
import subprocess, sys
result = subprocess.run([sys.executable, '-m', 'swebench.harness.run_evaluation', '--help'], capture_output=True, text=True)
if result.returncode != 0:
    raise SystemExit(result.stderr or result.stdout or str(result.returncode))
print('legacy' if '--namespace' in result.stdout and '--cache_level' in result.stdout else 'modern')
`
    return (await runVenvPython(script)).trim() === 'legacy'
  }

  async function ensureLegacyFlags(): Promise<boolean> {
    if (legacyFlags === undefined) legacyFlags = await detectLegacyFlags()
    return legacyFlags
  }
}
