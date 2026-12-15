import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { expect, it } from 'vitest'
import {
  discoverDurableSupervisionRun,
  FileObserverJournal,
  superviseGraphPursuit,
} from '../../src/durable/index'
import type {
  Agent,
  AgentGraph,
  AgentSpec,
  Executor,
  ExecutorResult,
} from '../../src/runtime/index'
import { loadTopSnapshot, type TopSnapshot } from '../../src/tui/index'
import { renderTopFrame } from '../../src/tui/top-frame'
import { transcriptHistory } from '../../src/tui/top-transcript'
import { HANG_BOUND_MS, waitForState, within } from '../helpers/observable-state'

const runProcess = promisify(execFile)

/** The leaf process wrote its pid: the file event, not a polling budget. */
function leafStarted(root: string, signal: AbortSignal): Promise<void> {
  const started = async () =>
    Number(await readFile(join(root, 'started'), 'utf8').catch(() => '0')) > 0
  return within(waitForState(root, started, signal), HANG_BOUND_MS, 'leaf process start')
}
// No deadline: nothing here reads one, and a leaf that starts late on a loaded gate host would let
// a 10 s run deadline end the run before the test releases the leaf.
const budget = { maxIterations: 10, maxTokens: 10000 }
const profile = {
  name: 'stage',
  harness: 'claude-code' as const,
  model: { provider: 'anthropic', default: 'requested-process-model' },
  prompt: { systemPrompt: 'Execute the caller-owned process stage.' },
}
const graph: AgentGraph = {
  nodes: [{ id: 'stage', profile }],
  edges: [],
  entry: [{ node: 'stage', task: 'hold' }],
  budget,
  deliverable: { check: () => true },
}

// Real OS execution through the public leaf port: no provider protocol or model is emulated.
function processLeaf(cwd: string, known: boolean, fail: boolean, iterations = 1) {
  return (selected: AgentProfile = profile) => {
    const stop = new AbortController()
    let pending: Promise<ExecutorResult<string>> | undefined
    let result: ExecutorResult<string> | undefined
    const executor: Executor<string> = {
      runtime: 'durable-reader-process',
      execute(_task, signal) {
        const script =
          "const fs=require('node:fs');fs.writeFileSync('started',String(process.pid));" +
          "const poll=setInterval(()=>{if(fs.existsSync('release')){clearInterval(poll);" +
          (fail
            ? "process.stderr.write('actual-process-refusal');process.exit(7)"
            : "process.stdout.write('delivered')") +
          ' }},10)'
        const started = performance.now()
        pending = (async () => {
          let stdout = ''
          for (let step = 0; step < iterations; step++) {
            const completed = await runProcess(process.execPath, ['-e', script], {
              cwd,
              signal: AbortSignal.any([signal, stop.signal]),
              timeout: 30000,
            })
            stdout = completed.stdout
          }
          return { stdout }
        })().then(({ stdout }) => {
          result = {
            out: stdout,
            outRef: `sha256:${createHash('sha256').update(JSON.stringify(stdout)).digest('hex')}`,
            verdict: { valid: true, score: 1 },
            spent: {
              iterations,
              tokens: { input: 37, output: 11 },
              usd: 0,
              tokensKnown: known,
              usdKnown: known,
              ms: performance.now() - started,
            },
          }
          return result
        })
        return pending
      },
      resultArtifact() {
        if (!result) throw new Error('process has no accepted result')
        return result
      },
      async teardown() {
        stop.abort()
        await pending?.catch(() => undefined)
        return { destroyed: true }
      },
    }
    const executorSpec: AgentSpec = { profile: selected, harness: null, executor }
    return {
      name: selected.name,
      act: async () => {
        throw new Error('executor owns execution')
      },
      executorSpec,
    } as Agent<unknown, unknown> & { executorSpec: AgentSpec }
  }
}

function expectUnavailableHeader(snapshot: TopSnapshot) {
  const header = renderTopFrame(snapshot, { color: false, width: 320 }).split('\n')[0]
  expect(header).toContain('unknown  tok ?/?')
  expect(header).not.toContain('$0')
}

function expectUnknownWorkerLog(
  snapshot: TopSnapshot,
  workerId: string | undefined,
  status: 'done' | 'down',
) {
  expect(workerId).toBeDefined()
  const supervisor = snapshot.supervisors.find((row) =>
    row.workers.some((worker) => worker.id === workerId),
  )
  // This real process graph has one worker, so the selected terminal row is unambiguous.
  expect(supervisor?.workers.map((worker) => worker.id)).toEqual([workerId])
  expect(
    supervisor?.journalTail.find((event) => event.kind === 'settled' && event.id === workerId),
  ).toMatchObject({ kind: 'settled', id: workerId, status })
  const log = renderTopFrame(snapshot, {
    color: false,
    mode: 'log',
    selectedSupervisorId: supervisor?.id,
    width: 320,
    height: 120,
  }).split('JOURNAL TAIL')[1]
  const terminal = log
    ?.split('\n')
    .find((line) => line.includes(` ${status.toUpperCase()} `) && line.includes('unknown'))
  expect(terminal).toContain(status === 'down' ? '?/?' : '≥37?/≥11?')
}

it.each([
  { known: true, fail: false, refuse: false },
  { known: false, fail: false, refuse: false },
  { known: false, fail: true, refuse: false },
  { known: true, fail: false, refuse: true },
])(
  'reads live and settled actual durable process history: %j',
  async ({ known, fail, refuse }) => {
    const root = await mkdtemp(join(tmpdir(), 'durable-top-reader-'))
    const runDir = join(root, 'durable')
    const runId = 'actual-runtime-run'
    const pursuitId = 'different-pursuit-identity'
    const stop = new AbortController()
    const executionGraph: AgentGraph = refuse
      ? {
          ...graph,
          nodes: [...graph.nodes, { id: 'review', profile: { ...profile, name: 'review' } }],
          edges: [
            {
              kind: 'routes',
              from: 'stage',
              to: 'review',
              directive: { surface: 'delegates/worker-brief', version: 1 },
            },
          ],
          // A pool no admissible slice fits: the stage spends all 3 iterations, so the review's default (2) has
          // nothing to be lowered to (#2620's fitDefaultBudget) and refuses. A stage that spends 2 leaves 1, which
          // the lowered default fits; a pool of 2 equals perWorker, which setup refuses before any spawn.
          budget: { ...budget, maxIterations: 3 },
        }
      : graph
    const pending = superviseGraphPursuit(executionGraph, {
      runDir,
      runId,
      pursuitId,
      signal: stop.signal,
      makeLeafAgent: processLeaf(root, known, fail, refuse ? 3 : 1),
      perWorker: { maxIterations: refuse ? 2 : 1, maxTokens: 1000 },
      driverRetry: { enabled: false },
    })
    let continuation: typeof pending | undefined
    try {
      await Promise.race([pending, leafStarted(root, stop.signal)])
      const live = await loadTopSnapshot(root, { runDir })
      expect(live.completeness).toBe('complete')
      expect(live.pursuit?.pursuitId).toBe(pursuitId)
      expect(live.supervisors.map((row) => row.id)).toContain(runId)
      const liveWorker = live.supervisors
        .flatMap((row) => row.workers)
        .find((row) => row.runtime === 'durable-reader-process')
      expect(liveWorker?.status).toBe('running')
      expect(liveWorker?.spend.usdKnown).toBe(false)
      expect(renderTopFrame(live, { color: false, width: 180 })).toContain('unknown')
      const liveObserver = await readFile(join(runDir, 'observer.jsonl'))
      await writeFile(join(root, 'release'), '')
      const finished = await pending
      const snapshot = await loadTopSnapshot(root, { runDir })
      expect(snapshot.pursuit).toEqual(finished.pursuit)
      if (known && !refuse) {
        // The observer may still have only the live prefix after result.json was sealed.
        const observerPath = join(runDir, 'observer.jsonl')
        const completeObserver = await readFile(observerPath)
        try {
          await writeFile(observerPath, liveObserver)
          const reopened = await loadTopSnapshot(root, { runDir })
          const supervisor = reopened.supervisors.find((row) => row.id === runId)
          const tokens = finished.result.result.spentTotal.tokens
          expect(tokens).toMatchObject({ input: 37, output: 11 })
          expect(supervisor?.totals).toMatchObject({
            tokensInput: 37,
            tokensOutput: 11,
            tokensTotal: 48,
            tokensKnown: true,
          })
          expect(supervisor?.workers.find((row) => row.id === liveWorker?.id)?.spend).toMatchObject(
            { tokensInput: 37, tokensOutput: 11 },
          )
        } finally {
          await writeFile(observerPath, completeObserver)
        }
      }
      const rootView = snapshot.supervisors.find((row) => row.id === runId)
      expect(rootView?.outcome?.kind).toBe(finished.result.result.kind)
      if (refuse) {
        expect(finished.result.result).toMatchObject({
          kind: 'no-winner',
          reason: 'budget-exhausted',
        })
        expect(finished.result.stopped).toMatchObject({ at: 'review', code: 'budget-exhausted' })
        expect(rootView).toMatchObject({
          status: 'no-winner',
          outcome: { kind: 'no-winner', reason: 'budget-exhausted' },
          lastRoute: { kind: 'stopped', at: 'review', code: 'budget-exhausted' },
        })
        expect(rootView?.reason).toContain('iterations')
        expect(rootView?.workers).toHaveLength(1)
      }
      const worker = snapshot.supervisors
        .flatMap((row) => row.workers)
        .find((row) => row.id === liveWorker?.id)
      expect(worker?.status).toBe(fail ? 'down' : 'done')
      const observed = snapshot.pursuit?.nodes.find((node) => node.id === worker?.id)
      expect(observed?.runId).toBe(runId)
      expect(observed?.identity).toBeDefined()
      const recorded = await transcriptHistory(worker!, runDir, observed)
      // A delivered worker without a native conversation still shows what it delivered.
      expect(recorded.map((row) => row.event.provenance)).toEqual(
        fail
          ? ['delegated-input', 'capture-unavailable']
          : ['delegated-input', 'capture-unavailable', 'recorded-result'],
      )
      if (!fail) expect(recorded[2]?.event.text).toContain('delivered')
      expect(recorded[0]?.event).toMatchObject({ kind: 'notice', provenance: 'delegated-input' })
      expect(recorded[0]?.event.source).toContain('parent actual-runtime-run')
      expect(recorded[0]?.event.source).toContain('profile sha256:')
      expect(recorded[1]?.event.provenance).toBe('capture-unavailable')
      expect(recorded[0]?.event.text).toContain('hold')
      expect(recorded[0]?.event.text).not.toContain('delivered')
      expect(observed?.materialization).toMatchObject({ status: 'unknown' })
      expect(observed?.model).toBeUndefined()
      if (fail) expect(observed?.reason).toContain('actual-process-refusal')
      else {
        expect(observed?.cost?.usdKnown).toBe(known)
        expect(worker?.spend.usdKnown).toBe(known)
        expect(snapshot.supervisors.find((row) => row.id === runId)?.totals.usdKnown).toBe(known)
      }
      const frame = renderTopFrame(snapshot, { color: false, width: 180 })
      expect(frame).not.toContain('NaN')
      if (!known || fail) {
        expect(frame).toContain('unknown')
        expectUnknownWorkerLog(snapshot, worker?.id, fail ? 'down' : 'done')
      }
      const clipped = renderTopFrame(snapshot, { color: true, width: 88 })
      // Actual process data must remain bounded without emitting a partial terminal escape.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip complete ANSI sequences
      const plain = clipped.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      expect(plain).not.toContain('\x1b')
      expect(plain.split('\n').every((line) => line.length <= 88)).toBe(true)
      const discovery = await discoverDurableSupervisionRun(runDir)
      expect(discovery.roots).toContain(finished.result.result.tree.root)
      expect(finished.result.result.tree.root).toBe(runId)
      expect(worker?.id).not.toBe(runId)
      expect(snapshot.supervisors.find((row) => row.id === runId)).toMatchObject({
        budget: graph.budget.maxTokens,
        budgetKnown: true,
      })
      const spawnBytes = await readFile(discovery.spawnJournalPath, 'utf8')
      for (const broken of [`${spawnBytes}{corrupt}\n`, '']) {
        await writeFile(discovery.spawnJournalPath, broken)
        const partial = await loadTopSnapshot(root, { runDir })
        expect(partial).toMatchObject({
          completeness: 'partial',
          loaded: 0,
          pursuit: finished.pursuit,
        })
        expectUnavailableHeader(partial)
      }
      await writeFile(discovery.spawnJournalPath, spawnBytes)
      const coordinationBytes = await readFile(discovery.coordinationLogPath, 'utf8').catch(
        (error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
          throw error
        },
      )
      await writeFile(discovery.coordinationLogPath, `${coordinationBytes}{corrupt}\n`)
      const partialCoordination = await loadTopSnapshot(root, { runDir })
      expect(partialCoordination).toMatchObject({
        completeness: 'partial',
        loaded: 0,
        pursuit: finished.pursuit,
      })
      expectUnavailableHeader(partialCoordination)
      await writeFile(discovery.coordinationLogPath, coordinationBytes)
      const observer = await FileObserverJournal.open(join(runDir, 'observer.jsonl'))
      expect(observer?.pursuitId).toBe(pursuitId)
      const bytes = await readFile(join(runDir, 'observer.jsonl'), 'utf8')
      await writeFile(join(runDir, 'observer.jsonl'), `${bytes}{torn`)
      expect((await loadTopSnapshot(root, { runDir })).pursuit).toEqual(finished.pursuit)
      await writeFile(join(runDir, 'observer.jsonl'), `${bytes}{corrupt}\n`)
      const corruptObserver = await loadTopSnapshot(root, { runDir })
      expect(corruptObserver).toMatchObject({ completeness: 'partial', loaded: 0 })
      expectUnavailableHeader(corruptObserver)
      await rm(join(runDir, 'observer.jsonl'))
      const missingObserver = await loadTopSnapshot(root, { runDir })
      expect(missingObserver).toMatchObject({
        completeness: 'partial',
        diagnostics: [{ reason: 'missing', source: 'observer-journal' }],
      })
      expectUnavailableHeader(missingObserver)
      expect(await FileObserverJournal.open(join(root, 'absent.jsonl'))).toBeUndefined()
      await expect(readFile(join(root, 'absent.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
      const legacyDir = join(root, '.agent', 'supervisor', 'legacy')
      await mkdir(legacyDir, { recursive: true })
      await writeFile(
        join(legacyDir, 'state.json'),
        JSON.stringify({
          id: 'legacy',
          status: 'done',
          task: 'old snapshot',
          workspaceDir: root,
          budget: 100,
        }),
      )
      const legacy = loadTopSnapshot(root, 1234)
      expect(legacy).not.toBeInstanceOf(Promise)
      expect(legacy.generatedAt).toBe(1234)
      expect(legacy.supervisors.map((row) => row.id)).toEqual(['legacy'])
      expect(legacy).not.toHaveProperty('pursuit')
      expect(renderTopFrame(legacy, { color: false })).toContain('$0')
      // Feed the actual process journal through the legacy fold as well as the canonical reader.
      await writeFile(join(legacyDir, 'spawn-journal.jsonl'), spawnBytes)
      const legacyRecorded = loadTopSnapshot(root)
      expect(legacyRecorded.supervisors[0]?.totals.usdKnown !== false).toBe(known && !fail)
      expect(legacyRecorded.supervisors[0]?.totals.tokensKnown !== false).toBe(known && !fail)
      if (!known || fail) expectUnknownWorkerLog(legacyRecorded, worker?.id, fail ? 'down' : 'done')
      if (refuse) {
        // Same run and graph, explicitly reopened with room for the refused stage.
        await writeFile(join(runDir, 'observer.jsonl'), bytes)
        await rm(join(root, 'started'))
        await rm(join(root, 'release'))
        continuation = superviseGraphPursuit(executionGraph, {
          runDir,
          runId,
          pursuitId,
          signal: stop.signal,
          makeLeafAgent: processLeaf(root, known, false, 2),
          perWorker: { maxIterations: 2, maxTokens: 1000 },
          driverRetry: { enabled: false },
          reopen: {
            operator: 'process-proof',
            reason: 'admit refused review',
            operationId: 'review-room',
            budget: { ...budget, maxIterations: 6, maxTokens: 20000 },
          },
        })
        await Promise.race([continuation, leafStarted(root, stop.signal)])
        const resumed = await loadTopSnapshot(root, { runDir })
        expect(resumed.completeness).toBe('complete')
        const resumedRoot = resumed.supervisors.find((row) => row.id === runId)
        expect(resumedRoot).toMatchObject({ status: 'running', budget: 20000 })
        expect(resumedRoot?.outcome).toBeUndefined()
        expect(resumedRoot?.lastRoute).toBeUndefined()
        expect(resumedRoot?.reason).toBeUndefined()
        expect(resumedRoot?.completedAt).toBeUndefined()
        expect(resumedRoot?.workers.filter((row) => row.status === 'running')).toHaveLength(1)
        await writeFile(join(root, 'release'), '')
        const winner = await continuation
        expect(winner.result.result.kind).toBe('winner')
        const completed = await loadTopSnapshot(root, { runDir })
        expect(completed.completeness).toBe('complete')
        const completedRoot = completed.supervisors.find((row) => row.id === runId)
        expect(completedRoot).toMatchObject({ status: 'done', outcome: { kind: 'winner' } })
        expect(completedRoot?.lastRoute).toBeUndefined()
        expect(completedRoot?.reason).toBeUndefined()
        expect(completed.pursuit?.runs.map((row) => [row.attemptIndex, row.status])).toEqual([
          [0, 'done'],
          [1, 'done'],
        ])
      }
    } finally {
      stop.abort()
      await writeFile(join(root, 'release'), '')
      await Promise.allSettled([pending, ...(continuation ? [continuation] : [])])
      await rm(root, { recursive: true, force: true })
    }
  },
  90000,
)

it('admits a process worker with one turn from a two-iteration graph budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'small-graph-budget-'))
  try {
    await writeFile(join(root, 'release'), '')
    const { result } = await superviseGraphPursuit(
      { ...graph, budget: { maxIterations: 2, maxTokens: 30000 } },
      {
        runDir: join(root, 'durable'),
        pursuitId: 'small-budget-proof',
        runId: 'small-budget-run',
        makeLeafAgent: processLeaf(root, true, false),
        async onCoordinationEvent(context, id, { event }) {
          if (event.type !== 'settled') return
          const receipt = { run: context.runId, worker: event.worker.id, id }
          await writeFile(join(root, 'settled.json'), JSON.stringify(receipt), { flag: 'wx' })
        },
      },
    )
    expect(result.result.kind).toBe('winner')
    expect(result.result.tree.nodes).toHaveLength(1)
    expect(JSON.parse(await readFile(join(root, 'settled.json'), 'utf8'))).toEqual({
      run: 'small-budget-run',
      worker: result.result.tree.nodes[0]?.id,
      id: expect.stringMatching(/[a-f0-9]{64}$/u),
    })
    expect(result.result.tree.nodes[0]).toMatchObject({
      budget: { maxIterations: 1, maxTokens: 7500 },
      ownSpent: { iterations: 1 },
    })
    expect(result.result.spentTotal.iterations).toBeLessThanOrEqual(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
