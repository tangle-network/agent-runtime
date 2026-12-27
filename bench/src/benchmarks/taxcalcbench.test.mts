/**
 * TaxCalcBench's 50 public returns through the publisher's own scorer at the pinned commit; no model runs. The adapter
 * must accept every right return and refuse every return with one scored line $1 off, left out, given twice, given an
 * amount the publisher cannot parse or given no answer. Needs uv and network for the publisher's checkout.
 * AGENT_BENCH_PYTHON is fixed before the adapter loads because the harness resolves its interpreter at import time.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const root = await realpath(await mkdtemp(join(tmpdir(), 'taxcalcbench-')))
after(() => rm(root, { recursive: true, force: true }))
const checkout = join(root, 'checkout')
process.env.AGENT_BENCH_PYTHON = join(root, 'venv', 'bin', 'python')
process.env.TAXCALC_BENCH_DIR = checkout

const { createTaxCalcBenchAdapter, gradeTaxReturns, TAXCALCBENCH_COMMIT } = await import('./taxcalcbench')

const run = (command: string, ...args: string[]) => execFileSync(command, args, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] })
run('uv', 'venv', '--quiet', '--python', '3.13', 'venv')
run('uv', 'pip', 'install', '--quiet', '--python', process.env.AGENT_BENCH_PYTHON, 'lxml==6.1.0', 'numpy')
run('git', 'clone', '--quiet', '--filter=blob:none', '--no-checkout', 'https://github.com/column-tax/tax-calc-bench', checkout)
run('git', '-C', checkout, 'sparse-checkout', 'set', '--no-cone', '/tax_calc_bench/*.py', '/tax_calc_bench/ty25/test_data/')
run('git', '-C', checkout, 'checkout', '--quiet', '--detach', TAXCALCBENCH_COMMIT)

const adapter = createTaxCalcBenchAdapter()
await adapter.runtime.preflight!()
const tasks = await adapter.loadAll()

test('every right return passes; one line $1 off, left out, given twice, unparseable or undetermined never does', async () => {
  assert.equal(tasks.length, 50)
  let lines = 0
  let leftOutButAcceptedByPublisher = 0
  for (const task of tasks) {
    const right = (await adapter.runtime.goldArtifact!(task))!
    const rows = right.split('\n')
    const change = (edit: (row: string) => string[]) => rows.map((row, i) => [...rows.slice(0, i), ...edit(row), ...rows.slice(i + 1)].join('\n'))
    const label = (row: string) => row.slice(0, row.indexOf('|')).trim()
    const amount = (row: string) => Number(row.slice(row.lastIndexOf('|') + 1))
    const wrong = [
      ...change((row) => [`${label(row)} | | ${amount(row) + 1}`]),
      ...change(() => []),
      ...change((row) => [row, row]),
      ...change((row) => [`${label(row)} | | 1,234 loss`]),
      ...change((row) => [`${label(row)} | | Undetermined`]),
    ]
    // A zero line whose label the model reworded is still given: the publisher counts it, and so does the adapter.
    const reworded = rows.map((row) => amount(row) === 0 ? `${row.split(':')[0]}: reworded | $0` : row).join('\n')
    const [accepted, alsoAccepted, ...refused] = await gradeTaxReturns(task, [right, reworded, ...wrong])
    assert.deepEqual([accepted!.passed, accepted!.score, accepted!.dimensions], [true, 1, { lineScore: 1 }], task.id)
    assert.equal(alsoAccepted!.passed, true, task.id)
    for (const [i, verdict] of refused.entries()) {
      assert.deepEqual([verdict.passed, verdict.score], [false, 0], `${task.id} accepted wrong return ${i}`)
      assert.equal(verdict.raw.linesRight, rows.length - 1, task.id)
    }
    lines += rows.length
    leftOutButAcceptedByPublisher += refused.slice(rows.length, 2 * rows.length).filter(({ raw }) => raw.publisherStrict).length
  }
  // The publisher's scorer alone accepts 251 of the 820 returns with a line left out: the ones whose right value is 0.
  assert.deepEqual({ lines, leftOutButAcceptedByPublisher }, { lines: 820, leftOutButAcceptedByPublisher: 251 })
})

test('the worker gets the taxpayer documents and never an expected amount; no case is a holdout', async () => {
  const [task] = await adapter.loadAll({ ids: ['ty25-va-002'] })
  assert.match(String(task!.metadata!.warning), /no evidence/)
  const { notes } = await adapter.evaluate(task!, '')
  assert.deepEqual(Object.keys(JSON.parse(notes!)), ['linesRight', 'lines'])

  // The same command, reading the pinned checkout instead of GitHub's file host.
  const setUp = (pdfs: unknown) => {
    const { command } = adapter.runtime.workspaceSetup!({ ...task!, metadata: { ...task!.metadata, pdfs } })
    const local = command.replaceAll(`https://raw.githubusercontent.com/column-tax/tax-calc-bench/${TAXCALCBENCH_COMMIT}/`, `file://${checkout}/`)
    execFileSync('sh', ['-c', local], { cwd: root })
  }
  assert.throws(() => setUp(['missing.pdf', ...(task!.metadata!.pdfs as string[])]))
  setUp(task!.metadata!.pdfs)
  const documents = join(root, 'taxpayer-documents')
  const names = (await readdir(documents)).sort()
  assert.deepEqual(names, task!.metadata!.pdfs)
  for (const name of names) {
    assert.deepEqual(await readFile(join(documents, name)), await readFile(join(String(task!.metadata!.resourceRoot), name)))
  }
  assert.deepEqual(await adapter.loadDataset('holdout'), [])
})
