/**
 * TaxCalcBench (column-tax/tax-calc-bench, MIT), tax year 2025: 50 test taxpayers, ten each for the federal
 * Form 1040 and the California, Illinois, New York and Virginia returns. The worker reads the taxpayer's PDFs and
 * writes the return as text; the publisher's own scorer compares its lines with the expected return. No model judges.
 *
 * PRACTICE ONLY. The 50 expected returns are public in the publisher's repository, so an agent that can search the
 * web can look them up. A score here is never a final exam: no task is ever in the holdout split. The publisher also
 * asks that inputs, answers and outputs stay out of model training; nothing of theirs is copied into this package.
 *
 * `passed` and `score` are the strict whole return: every scored line right to the dollar, or 0. `dimensions.lineScore`
 * is the share of lines right. The publisher reads a line that is left out, repeated or unparseable as 0, and so
 * accepts it when the right value is 0. Here it is wrong; the publisher's own verdict stays beside ours in `raw`.
 *
 * Needs `TAXCALC_BENCH_DIR`, a clean checkout at `TAXCALCBENCH_COMMIT`, and a Python with `lxml` and `numpy`.
 */

import { join, resolve } from 'node:path'
import { deterministicSplit, selectBenchmarkItems } from '@tangle-network/agent-eval/benchmarks'
import { benchRoot, cleanCheckoutCommit, preflightVenvImports, runVenvScriptStdin } from './_harness'
import { type BenchEvaluation, type BenchTask, type RuntimeBenchmark, runtimeBenchmark } from './types'

const REPOSITORY = 'https://github.com/column-tax/tax-calc-bench'
/** The publisher corrects its answers and inputs, so a score names the exact commit that graded it. */
export const TAXCALCBENCH_COMMIT = '03afd844ed327e257817257190cfef84d5c97de1'
const CASES = 'tax_calc_bench/ty25/test_data'
const DOCUMENTS = './taxpayer-documents'

const NO_EVIDENCE =
  'The input says there is no evidence for a vehicle\'s business use, but the expected return still deducts its miles.'
/** Cases the publisher's README warns about at `TAXCALCBENCH_COMMIT`. */
const WARNINGS: Readonly<Record<string, string>> = {
  'ty25-ca-008': NO_EVIDENCE,
  'ty25-il-003': NO_EVIDENCE,
  'ty25-va-002': NO_EVIDENCE,
  'ty25-va-006':
    'The publisher changed this expected return on 2026-12-03 (age deduction split evenly; lines 9 and 15 each $1 lower), so older scores differ.',
}

// The publisher's tree also holds about 35,000 saved model outputs, which a run never reads.
const SETUP =
  `Fix: git clone --filter=blob:none --no-checkout ${REPOSITORY} <dir> && ` +
  `git -C <dir> sparse-checkout set --no-cone '/tax_calc_bench/*.py' '/${CASES}/' && ` +
  `git -C <dir> checkout --detach ${TAXCALCBENCH_COMMIT}, then set TAXCALC_BENCH_DIR=<dir>.`

interface CaseRow {
  id: string
  jurisdiction: string
  prompt: string
  pdfs: string[]
}

interface Verdict {
  lines: number
  linesRight: number
  /** Lines the publisher counts right, reading them as 0, that the return leaves out, repeats or gives another amount. */
  zeroLinesNotGiven: string[]
  publisherStrict: boolean
  publisherLineScore: number
  publisherReport: string
}

function checkoutDir(): string {
  const dir = process.env.TAXCALC_BENCH_DIR
  if (!dir) throw new Error(`TAXCALC_BENCH_DIR is required. ${SETUP}`)
  return resolve(dir) // The bridge runs in another directory.
}

async function bridge<T>(mode: 'load' | 'grade', input = ''): Promise<T> {
  const dir = checkoutDir()
  const commit = await cleanCheckoutCommit(dir, 'taxcalcbench', REPOSITORY)
  if (commit !== TAXCALCBENCH_COMMIT) {
    throw new Error(`taxcalcbench: ${dir} is at ${commit}, not the pinned ${TAXCALCBENCH_COMMIT}. ${SETUP}`)
  }
  return JSON.parse(await runVenvScriptStdin(join(benchRoot, 'scripts', 'taxcalcbench_bridge.py'), [mode, dir], input)) as T
}

function gradeCase(taskId: string, returns: readonly string[]) {
  return bridge<{ rightReturn: string; verdicts: Verdict[] }>('grade', JSON.stringify({ case: taskId, returns }))
}

function toEvaluation(taskId: string, verdict: Verdict): BenchEvaluation {
  const passed = verdict.linesRight === verdict.lines
  return {
    passed,
    score: passed ? 1 : 0,
    dimensions: { lineScore: verdict.linesRight / verdict.lines },
    // A looped worker can see the notes, so they say nothing about any single line.
    notes: JSON.stringify({ linesRight: verdict.linesRight, lines: verdict.lines }),
    raw: {
      ...verdict,
      publisherCommit: TAXCALCBENCH_COMMIT,
      answersArePublic: true,
      ...(WARNINGS[taskId] ? { warning: WARNINGS[taskId] } : {}),
    },
  }
}

/** Grade many returns for one case in one scorer process: re-scoring saved returns, or checking the scorer itself. */
export async function gradeTaxReturns(task: BenchTask, returns: readonly string[]): Promise<BenchEvaluation[]> {
  return (await gradeCase(task.id, returns)).verdicts.map((verdict) => toEvaluation(task.id, verdict))
}

export function createTaxCalcBenchAdapter(): RuntimeBenchmark {
  return runtimeBenchmark({
    id: 'taxcalcbench',

    // Public answers never make a holdout.
    assignSplit(taskId) {
      const split = deterministicSplit(`taxcalcbench::${taskId}`)
      return split === 'holdout' ? 'dev' : split
    },

    async loadAll(opts = {}) {
      const rows = (await bridge<CaseRow[]>('load')).filter((row) => !opts.subset || row.jurisdiction === opts.subset)
      const tasks = selectBenchmarkItems(rows, opts).map((row): BenchTask => ({
        id: row.id,
        payload: { subset: row.jurisdiction, prompt: `The attached PDF files are in ${DOCUMENTS}.\n\n${row.prompt}` },
        metadata: {
          pdfs: row.pdfs,
          // The taxpayer's documents only: the expected return sits in the parent directory.
          resourceRoot: join(checkoutDir(), CASES, row.id, 'input'),
          publisherCommit: TAXCALCBENCH_COMMIT,
          answersArePublic: true,
          ...(WARNINGS[row.id] ? { warning: WARNINGS[row.id] } : {}),
        },
      }))
      if (tasks.length === 0) throw new Error(`taxcalcbench: no case matched ${JSON.stringify(opts)}`)
      return tasks
    },

    async evaluate(task, artifact) {
      return (await gradeTaxReturns(task, [artifact]))[0]!
    },

    runtime: {
      workspaceSetup(task) {
        const base = `${REPOSITORY.replace('github.com', 'raw.githubusercontent.com')}/${TAXCALCBENCH_COMMIT}/${CASES}/${task.id}/input`
        const downloads = (task.metadata!.pdfs as string[]).map((pdf) => `-O '${base}/${pdf}'`)
        // Without --fail-early curl reports only the last file, and the worker would start with a form missing.
        return { command: `mkdir -p ${DOCUMENTS} && cd ${DOCUMENTS} && curl -fsSL --fail-early --retry 3 ${downloads.join(' ')}` }
      },

      async preflight() {
        await preflightVenvImports({
          modules: ['lxml.etree', 'numpy'],
          fix: 'Fix: install lxml and numpy in the bench Python (AGENT_BENCH_PYTHON, or bench/.venv).',
        })
        await bridge('load')
      },

      async goldArtifact(task) {
        return (await gradeCase(task.id, [])).rightReturn
      },
    },
  })
}
