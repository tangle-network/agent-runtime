/**
 * Offline test for the bench unifier: a stub adapter (in-memory tasks + deterministic judge) and a
 * stub shot prove the matrix expansion, the adapter-judged aggregation, the error accounting, and
 * the fail-loud guards — without a model, sandbox, or dataset. Run: `tsx bench/src/run-benchmarks.test.mts`.
 */
import assert from 'node:assert/strict'
import { type BenchEvaluation, type BenchTask, type RuntimeBenchmark, runtimeBenchmark } from './benchmarks/types'
import { runBenchmarks, type BenchShot, type BenchExecution, type BenchExecutionContext } from './run-benchmarks'

function stubAdapter(name: string, n: number): RuntimeBenchmark {
  const tasks: BenchTask[] = Array.from({ length: n }, (_, i) => ({
    id: `${name}-${i}`,
    payload: { prompt: `solve ${name} ${i}` },
    metadata: { gold: `GOLD-${name}-${i}` },
  }))
  return runtimeBenchmark({
    id: name,
    loadAll: async (o) => {
      let t = tasks
      if (o?.ids) t = t.filter((x) => o.ids!.includes(x.id))
      if (o?.limit !== undefined) t = t.slice(0, o.limit)
      return t
    },
    evaluate: async (task, artifact): Promise<BenchEvaluation> => {
      const gold = String(task.metadata?.gold)
      return { passed: artifact === gold, score: artifact === gold ? 1 : 0, raw: {} }
    },
    runtime: {
      preflight: async () => {},
      goldArtifact: async (task) => String(task.metadata?.gold),
    },
  })
}

const REGISTRY: Record<string, RuntimeBenchmark> = { alpha: stubAdapter('alpha', 4), beta: stubAdapter('beta', 4) }
const resolveStub = (key: string): RuntimeBenchmark => {
  const a = REGISTRY[key]
  if (!a) throw new Error(`unknown benchmark: ${key}`)
  return a
}

/** A perfect cell returns each task's gold; a half cell solves even-indexed tasks; a broken cell throws. */
const shot: BenchShot = async ({ adapter, task, cell }) => {
  const gold = String(task.metadata?.gold)
  if (cell.label === 'broken') throw new Error('harness down')
  if (cell.label === 'perfect') return { artifact: gold, ok: true }
  const idx = Number(task.id.split('-').pop())
  return idx % 2 === 0 ? { artifact: gold, ok: true } : { artifact: 'WRONG', ok: true }
}

async function main(): Promise<void> {
  await managedExecutionProof()
  // Matrix: 2 benchmarks × 3 cells × 4 tasks = 24 shots.
  const report = await runBenchmarks({
    benchmarks: ['alpha', 'beta'],
    cells: [{ label: 'perfect', model: 'm' }, { label: 'half', model: 'm' }, { label: 'broken', model: 'm' }],
    routerBaseUrl: 'x',
    routerKey: 'x',
    runShot: shot,
    resolveAdapter: resolveStub,
  })

  assert.equal(report.perTask.length, 24, 'matrix expands to benchmarks × cells × tasks')
  assert.equal(report.rows.length, 6, 'one row per (benchmark × cell)')

  const measured = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'measured', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', resolveAdapter: resolveStub, n: 1,
    runShot: async () => ({ artifact: 'WRONG', ok: true, usage: { input: 23, output: 7, costUsd: 0.04 } }),
  })
  assert.equal(measured.perTask[0]?.artifact, 'WRONG', 'the exact judged artifact reaches the caller even when it fails')
  assert.deepEqual(measured.perTask[0]?.usage, { input: 23, output: 7, costUsd: 0.04 }, 'measured usage reaches the caller')

  const judgeFailure = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'measured', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', n: 1, verifyJudge: false,
    resolveAdapter: () => ({ ...REGISTRY.alpha!, evaluate: async () => { throw new Error('judge unavailable') } }),
    runShot: async () => ({ artifact: 'PATCH', ok: true, usage: { input: 23, output: 7, costUsd: 0.04 } }),
  })
  assert.equal(judgeFailure.perTask[0]?.ok, false)
  assert.equal(judgeFailure.perTask[0]?.artifact, 'PATCH', 'a judge outage retains the completed agent artifact')
  assert.equal(judgeFailure.perTask[0]?.usage?.costUsd, 0.04, 'a judge outage retains already incurred usage')
  assert.equal(judgeFailure.perTask[0]?.measurement, 'unavailable')
  assert.deepEqual(judgeFailure.perTask[0]?.execution, { phase: 'started', terminalOutcome: 'succeeded' })

  const failedExecution = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'paid-failure', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', n: 1, resolveAdapter: resolveStub,
    runShot: async () => ({
      artifact: '', ok: false, artifactAvailable: true,
      execution: { phase: 'started', terminalOutcome: 'failed' },
      usage: { input: 23, output: 7, costUsd: 0.04 },
    }),
  })
  assert.equal(failedExecution.perTask[0]?.measurement, 'available')
  assert.equal(failedExecution.perTask[0]?.resolved, false)
  assert.equal(failedExecution.rows[0]?.errored, 0, 'a measured paid failure stays in the comparison')
  assert.equal(failedExecution.perTask[0]?.usage?.input, 23)

  const controller = new AbortController()
  let started = 0
  const cancelled = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'cancelled', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', resolveAdapter: resolveStub, concurrency: 1,
    signal: controller.signal,
    runShot: async ({ signal }) => {
      assert.equal(signal, controller.signal)
      started += 1
      controller.abort()
      return { artifact: 'PATCH', ok: true, usage: { input: 1, output: 2, costUsd: 0.01 } }
    },
  })
  assert.equal(started, 1, 'cancellation prevents every queued model call')
  assert.equal(cancelled.perTask.length, 4, 'cancelled work remains visible')
  assert.equal(cancelled.perTask.filter((row) => row.execution?.phase === 'not-started').length, 3)
  assert.equal(cancelled.perTask[0]?.usage?.costUsd, 0.01)

  const row = (b: string, c: string) => report.rows.find((r) => r.benchmark === b && r.cell === c)!
  assert.equal(row('alpha', 'perfect').resolveRate, 1, 'perfect cell resolves every task')
  assert.equal(row('alpha', 'half').resolveRate, 0.5, 'half cell resolves the even tasks')
  assert.equal(row('alpha', 'half').meanScore, 0.5, 'mean graded score tracks resolveRate here')

  const broken = row('alpha', 'broken')
  assert.equal(broken.errored, 4, 'a throwing shot is errored, not scored')
  assert.equal(broken.resolved, 0, 'broken cell resolves nothing')
  assert.equal(broken.resolveRate, 0, 'errored shots leave resolveRate at 0 (denominator floored at 1)')

  // Leaderboard sort: within a benchmark, descending resolveRate.
  const alpha = report.rows.filter((r) => r.benchmark === 'alpha')
  assert.deepEqual(alpha.map((r) => r.cell), ['perfect', 'half', 'broken'], 'rows sorted by descending resolveRate')

  // Subset: ids + n restrict the task set.
  const subset = await runBenchmarks({
    benchmarks: ['alpha'],
    cells: [{ label: 'perfect', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', runShot: shot, resolveAdapter: resolveStub,
    ids: ['alpha-0', 'alpha-2'],
  })
  assert.equal(subset.perTask.length, 2, 'ids restrict the task subset')

  // reps multiply shots per task.
  const repped = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'perfect', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', runShot: shot, resolveAdapter: resolveStub, reps: 3, n: 2,
  })
  assert.equal(repped.perTask.length, 6, 'reps × tasks')

  // Looped cells feed safe failure feedback into the next attempt and stop once the judge passes.
  let prompts: string[] = []
  const retryShot: BenchShot = async ({ task, prompt }) => {
    prompts.push(prompt ?? task.payload.prompt)
    return { artifact: prompts.length === 1 ? 'WRONG' : String(task.metadata?.gold), ok: true, usage: { input: 11, output: 3, costUsd: 0.02 } }
  }
  const oneShot = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'retrying', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', runShot: retryShot, resolveAdapter: resolveStub, n: 1,
  })
  assert.equal(oneShot.rows[0]!.resolveRate, 0, 'without the loop, the first bad attempt fails')
  prompts = []
  const looped = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'retrying', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', runShot: retryShot, resolveAdapter: resolveStub, n: 1, loopAttempts: 2,
  })
  assert.equal(looped.rows[0]!.resolveRate, 1, 'with loopAttempts=2, the retry can pass')
  assert.equal(prompts.length, 2, 'loop stops after the passing second attempt')
  assert.match(prompts[1]!, /Previous attempts and safe checker feedback/)
  assert.match(looped.perTask[0]!.detail ?? '', /"mode":"refine-loop"/)
  assert.deepEqual(looped.perTask[0]?.usage, { input: 22, output: 6, costUsd: 0.04 }, 'retry cost includes the rejected attempt')

  const failedRetry = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'retrying', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', resolveAdapter: resolveStub, n: 1, loopAttempts: 2,
    runShot: async ({ attempt }) => {
      if (attempt === 2) throw new Error('connection lost after dispatch')
      return { artifact: 'WRONG', ok: true, usage: { input: 11, output: 3, costUsd: 0.02 } }
    },
  })
  assert.deepEqual(failedRetry.perTask[0]?.usage, {
    input: 11, output: 3, costUsd: 0.02, tokensKnown: false, usdKnown: false,
  }, 'an unreported retry preserves the measured floor without claiming complete accounting')

  const measuredFailedRetry = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'failed-retries', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', resolveAdapter: resolveStub, n: 1, loopAttempts: 2,
    runShot: async ({ attempt }) => ({
      artifact: attempt === 1 ? '' : 'WRONG', ok: false, artifactAvailable: attempt === 2,
      execution: { phase: 'started', terminalOutcome: 'failed' },
      usage: { input: 11, output: 3, costUsd: 0.02 },
    }),
  })
  assert.equal(measuredFailedRetry.perTask[0]?.artifact, 'WRONG')
  assert.equal(measuredFailedRetry.perTask[0]?.measurement, 'available')
  assert.equal(measuredFailedRetry.rows[0]?.errored, 0, 'a measured failed retry stays in the comparison')
  assert.deepEqual(measuredFailedRetry.perTask[0]?.usage, { input: 22, output: 6, costUsd: 0.04 })

  let validAttempts = 0
  const validRetry = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'retrying', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', resolveAdapter: resolveStub, n: 1, loopAttempts: 3,
    runShot: async ({ task, attempt }) => {
      validAttempts += 1
      return { artifact: attempt === 1 ? 'WRONG' : String(task.metadata?.gold), ok: attempt !== 2 }
    },
  })
  assert.equal(validAttempts, 3, 'a failed execution cannot stop refinement with apparent gold')
  assert.equal(validRetry.perTask[0]?.ok, true)
  const validIncumbent = await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'retrying', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', resolveAdapter: resolveStub, n: 1, loopAttempts: 2,
    runShot: async ({ task, attempt }) => ({
      artifact: attempt === 1 ? 'WRONG' : String(task.metadata?.gold), ok: attempt === 1,
    }),
  })
  assert.equal(validIncumbent.perTask[0]?.artifact, 'WRONG', 'a failed execution cannot replace a valid incumbent')
  assert.equal(validIncumbent.perTask[0]?.ok, true)

  // A benchmark's detail may include hidden answer fields; those must never be fed back as hints.
  const leakyGold = 'SECRET-GOLD'
  const leaky: RuntimeBenchmark = runtimeBenchmark({
    id: 'leaky',
    loadAll: async () => [{ id: 'leaky-0', payload: { prompt: 'Answer the hidden task.' }, metadata: { gold: leakyGold } }],
    evaluate: async (_task, artifact) => ({
      passed: artifact === leakyGold,
      score: artifact === leakyGold ? 1 : 0,
      notes: JSON.stringify({ bestGold: leakyGold, expectedAnswer: leakyGold, publicHint: 'retry' }),
      raw: {},
    }),
    runtime: {
      preflight: async () => {},
      goldArtifact: async () => leakyGold,
    },
  })
  const leakyPrompts: string[] = []
  const leakyShot: BenchShot = async ({ prompt }) => {
    leakyPrompts.push(prompt ?? '')
    return { artifact: leakyPrompts.length === 1 ? 'WRONG' : leakyGold, ok: true }
  }
  await runBenchmarks({
    benchmarks: ['leaky'], cells: [{ label: 'retrying', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', runShot: leakyShot, resolveAdapter: () => leaky, loopAttempts: 2,
  })
  assert.equal(leakyPrompts.length, 2)
  assert.equal(leakyPrompts[1]!.includes(leakyGold), false, 'retry prompt redacts hidden gold fields')
  assert.match(leakyPrompts[1]!, /publicHint/)

  const runtime = await import('@tangle-network/agent-runtime/kernel')
  if (runtime.openSandboxRun.toString().includes('beforeStart')) {
    // The default shot path supports benchmark-owned box setup/extract without real sandbox infra.
    const order: string[] = []
    let createdOptions: unknown
    let controlCredential: string | undefined
    let completed = true
    let text = 'fallback text'
    let streamThrows = false
    let setupFails = false
    const fakeClient = {
      async create(options: unknown) {
        createdOptions = options
        return {
          id: 'box-default-shot',
          async exec(command: string, options?: { sessionId?: string }) {
            order.push(`exec:${command}:streams=${order.filter((x) => x.startsWith('stream:')).length}:session=${options?.sessionId ? 'yes' : 'no'}`)
            return { exitCode: setupFails && command === 'setup-repo' ? 1 : 0, stdout: command === 'extract-patch' ? 'PATCH\n\n' : '', stderr: '' }
          },
          async *streamPrompt(_prompt: string, options?: { sessionId?: string }) {
            order.push(`stream:session=${options?.sessionId ? 'yes' : 'no'}`)
            yield { type: 'llm_call', data: { tokensIn: 23, tokensOut: 7, costUsd: 0.04 } }
            if (streamThrows) throw new Error('stream disconnected')
            yield { type: 'result', data: { finalText: text, success: completed, status: completed ? 'success' : 'failed' } }
            yield { type: 'done', data: { outcome: { type: completed ? 'completed' : 'failed' } } }
          },
          async delete() {
            order.push('delete')
          },
        }
      },
    }
    const boxAdapter: RuntimeBenchmark = runtimeBenchmark({
      id: 'boxy',
      loadAll: async () => [{ id: 'boxy-0', payload: { prompt: 'edit repo' }, metadata: {} }],
      // The line endings are part of the patch: `git apply` refuses one that lost the last.
      evaluate: async (_task, artifact) => ({ passed: artifact === 'PATCH\n\n', score: artifact === 'PATCH\n\n' ? 1 : 0, raw: {} }),
      runtime: {
        preflight: async () => {},
        goldArtifact: async () => 'PATCH\n\n',
        workspaceSetup: () => ({ command: 'setup-repo' }),
        workspaceExtract: () => ({ command: 'extract-patch' }),
      },
    })
    const boxy = await runBenchmarks({
      benchmarks: ['boxy'],
      cells: [{ label: 'default-shot', model: 'm', backend: 'sandbox' }],
      routerBaseUrl: 'x',
      routerKey: 'sandbox-control-token',
      modelApiKey: 'model-grant-token',
      resolveAdapter: () => boxAdapter,
      resolveClient: (options) => {
        controlCredential = options.routerKey
        return fakeClient as never
      },
    })
    assert.equal(boxy.rows[0]!.resolveRate, 1, 'workspaceExtract artifact is judged instead of fallback text')
    assert.equal(boxy.perTask[0]?.artifact, 'PATCH\n\n')
    assert.deepEqual(boxy.perTask[0]?.usage, { input: 23, output: 7, costUsd: 0.04 })
    assert.deepEqual(boxy.perTask[0]?.execution, { phase: 'started', terminalOutcome: 'succeeded' })
    assert.equal(boxy.perTask[0]?.measurement, 'available')
    assert.equal(controlCredential, 'sandbox-control-token', 'inference grant never authorizes sandbox control')
    assert.equal((createdOptions as { backend: { model: { apiKey: string } } }).backend.model.apiKey, 'model-grant-token')
    assert.deepEqual(
      order.slice(0, 3),
      ['exec:setup-repo:streams=0:session=yes', 'stream:session=yes', 'exec:extract-patch:streams=1:session=yes'],
      'setup runs before the prompt stream, extract runs after the prompt stream, both in the same session',
    )
    for (const failure of ['stream', 'parser'] as const) {
      streamThrows = failure === 'stream'
      const failed = await runBenchmarks({
        benchmarks: ['boxy'], cells: [{ label: failure, model: 'm', backend: 'sandbox' }],
        routerBaseUrl: 'x', routerKey: 'x',
        resolveAdapter: () => ({ ...boxAdapter, runtime: { ...boxAdapter.runtime, output: { parse: () => { throw new Error('parser failed') } } } }),
        resolveClient: () => fakeClient as never,
      })
      assert.equal(failed.perTask[0]?.measurement, 'unavailable')
      assert.equal(failed.perTask[0]?.execution?.phase, 'started')
      assert.deepEqual(failed.perTask[0]?.usage, {
        input: 23, output: 7, costUsd: 0.04, tokensKnown: false, usdKnown: false,
      }, `${failure} failure retains paid receipts without claiming complete accounting`)
      assert.equal(failed.perTask[0]?.events?.length, failure === 'stream' ? 1 : 3, 'observed events are retained once')
      assert.match(failed.perTask[0]?.detail ?? '', failure === 'stream' ? /stream disconnected/ : /parser failed/)
    }
    streamThrows = false
    setupFails = true
    const setupFailure = await runBenchmarks({
      benchmarks: ['boxy'], cells: [{ label: 'setup-failure', model: 'm', backend: 'sandbox' }],
      routerBaseUrl: 'x', routerKey: 'x', resolveAdapter: () => boxAdapter,
      resolveClient: () => fakeClient as never,
    })
    assert.deepEqual(setupFailure.perTask[0]?.execution, { phase: 'unknown', terminalOutcome: 'unknown' })
    assert.equal(setupFailure.perTask[0]?.measurement, 'unavailable')
    assert.equal(setupFailure.perTask[0]?.usage?.tokensKnown, false, 'no observed receipt does not prove zero usage')
    assert.equal(setupFailure.perTask[0]?.usage?.usdKnown, false)
    assert.equal(setupFailure.perTask[0]?.events?.length, 0)
    setupFails = false
    for (const success of [false, true]) {
      completed = success
      text = ''
      const empty = await runBenchmarks({
        benchmarks: ['alpha'], cells: [{ label: 'empty', model: 'm', backend: 'sandbox' }],
        routerBaseUrl: 'x', routerKey: 'x', n: 1, resolveAdapter: resolveStub,
        resolveClient: () => fakeClient as never,
      })
      assert.equal(empty.perTask[0]?.ok, false)
      assert.equal(empty.perTask[0]?.measurement, 'available', 'captured empty output is a measurable failure')
      assert.equal(empty.perTask[0]?.execution?.terminalOutcome, success ? 'succeeded' : 'failed')
      assert.equal(empty.rows[0]?.errored, 0)
      assert.equal(empty.perTask[0]?.usage?.input, 23)
    }
  }

  // An unavailable benchmark (preflight throws) is skipped, not fatal; the sweep still runs the rest.
  const down = stubAdapter('down', 2)
  const flaky: Record<string, RuntimeBenchmark> = {
    ok: stubAdapter('ok', 2),
    down: { ...down, runtime: { ...down.runtime, preflight: async () => { throw new Error('no docker') } } },
  }
  const mixed = await runBenchmarks({
    benchmarks: ['ok', 'down'], cells: [{ label: 'perfect', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', runShot: shot,
    resolveAdapter: (k) => { const a = flaky[k]; if (!a) throw new Error(`unknown: ${k}`); return a },
  })
  assert.equal(mixed.unavailable.length, 1, 'the unavailable benchmark is recorded')
  assert.equal(mixed.unavailable[0]!.benchmark, 'down')
  assert.ok(mixed.rows.every((r) => r.benchmark === 'ok'), 'only the available benchmark produced rows')

  // Judge self-verification: a miscalibrated judge (rejects its own gold) marks the bench unavailable.
  const miscalibrated: RuntimeBenchmark = { ...stubAdapter('mis', 2), evaluate: async () => ({ passed: false, score: 0, raw: {} }) }
  const guarded = await runBenchmarks({
    benchmarks: ['mis'], cells: [{ label: 'perfect', model: 'm' }],
    routerBaseUrl: 'x', routerKey: 'x', runShot: shot,
    resolveAdapter: () => miscalibrated, verifyJudge: true,
  })
  assert.equal(guarded.unavailable.length, 1, 'a judge that rejects its own gold is caught before spending')
  assert.equal(guarded.perTask.length, 0, 'no shots run against a miscalibrated judge')

  // Fail-loud guards.
  await assert.rejects(
    runBenchmarks({ benchmarks: [], cells: [{ label: 'x', model: 'm' }], routerBaseUrl: 'x', routerKey: 'x', runShot: shot, resolveAdapter: resolveStub }),
    /no benchmarks/,
  )
  await assert.rejects(
    runBenchmarks({ benchmarks: ['alpha'], cells: [], routerBaseUrl: 'x', routerKey: 'x', runShot: shot, resolveAdapter: resolveStub }),
    /no cells/,
  )
  await assert.rejects(
    runBenchmarks({ benchmarks: ['nope'], cells: [{ label: 'x', model: 'm' }], routerBaseUrl: 'x', routerKey: 'x', runShot: shot, resolveAdapter: resolveStub, verifyJudge: false }),
    /unknown benchmark/,
  )

  console.log('run-benchmarks.test: OK (24-shot matrix, subset, reps, unavailable-skip, judge self-check, guards)')
}

async function managedExecutionProof(): Promise<void> {
  function fixture(options: { failure?: 'stream' | 'abort'; signal?: AbortSignal; onSecond?: () => void } = {}) {
    const operations: string[] = []
    const requests: Array<{ prompt: string; sessionId?: string }> = []
    let creates = 0
    let grades = 0
    const client = {
      async create() {
        creates += 1
        let patch = 'WRONG'
        let turns = 0
        return {
          id: `managed-box-${creates}`,
          async exec(command: string, opts?: { sessionId?: string }) {
            operations.push(command)
            assert.ok(opts?.sessionId, 'working checks and extraction address the worker session')
            return { exitCode: 0, stdout: command === 'extract' ? patch : 'working check: repair the missing branch', stderr: '' }
          },
          async *streamPrompt(prompt: string, opts?: { sessionId?: string; signal?: AbortSignal }) {
            turns += 1
            requests.push({ prompt, sessionId: opts?.sessionId })
            operations.push(`prompt:${turns}`)
            // A repeated receipt id across prompts must not collapse paid calls.
            yield { type: 'llm_call', data: { id: 'same-receipt-id', tokensIn: 11, tokensOut: 3, costUsd: 0.02 } }
            if (turns === 2) {
              options.onSecond?.()
              if (options.failure === 'stream') throw new Error('second prompt disconnected')
              if (options.failure === 'abort') {
                assert.equal(opts?.signal?.aborted, true)
                throw Object.assign(new Error('cancelled second prompt'), { name: 'AbortError' })
              }
            }
            if (prompt.includes('repair the missing branch')) patch = 'PATCH'
            yield { type: 'result', data: { finalText: patch, success: true, status: 'success' } }
            yield { type: 'done', data: { outcome: { type: 'completed' } } }
          },
          async delete() { operations.push('delete') },
        }
      },
    }
    const adapter: RuntimeBenchmark = runtimeBenchmark({
      id: 'managed',
      loadAll: async () => [{ id: 'task', payload: { prompt: 'fix the branch' }, metadata: { gold: 'PRIVATE FINAL ORACLE' } }],
      evaluate: async (_task, artifact) => {
        grades += 1
        operations.push('judge')
        return { passed: artifact === 'PATCH', score: artifact === 'PATCH' ? 1 : 0, raw: {} }
      },
      runtime: {
        preflight: async () => {},
        workspaceSetup: () => ({ command: 'setup' }),
        workspaceExtract: () => ({ command: 'extract' }),
        goldArtifact: async () => 'PATCH',
      },
    })
    return {
      operations, requests, get creates() { return creates }, get grades() { return grades },
      run: (execute?: BenchExecution, loopAttempts = 1) => runBenchmarks({
        benchmarks: ['managed'], cells: [{ label: 'worker', model: 'model', backend: 'sandbox' }],
        routerBaseUrl: 'unused', routerKey: 'unused', verifyJudge: false, loopAttempts,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(execute ? { execute } : {}),
        resolveAdapter: () => adapter, resolveClient: () => client as never,
      }),
    }
  }
  const correct: BenchExecution = async (context) => {
    assert.deepEqual(Object.keys(context).sort(), ['attempt', 'benchmark', 'profile', 'prompt', 'run', 'signal', 'taskId'])
    assert.equal('close' in context.run, false)
    assert.equal(context.profile.model?.default, 'model')
    const first = await context.run.start(context.prompt)
    assert.equal(first.out, 'WRONG')
    const feedback = await context.run.box.exec('working-check', { sessionId: context.run.sessionId })
    await context.run.resume(feedback.stdout)
  }
  const enabled = fixture()
  const report = await enabled.run(correct)
  assert.equal(report.perTask[0]?.resolved, true)
  assert.deepEqual(enabled.operations, ['setup', 'prompt:1', 'working-check', 'prompt:2', 'extract', 'delete', 'judge'])
  assert.equal(enabled.creates, 1)
  assert.equal(enabled.grades, 1)
  assert.equal(enabled.requests[0]?.sessionId, enabled.requests[1]?.sessionId)
  assert.equal(enabled.requests[1]?.prompt, 'working check: repair the missing branch')
  assert.deepEqual(report.perTask[0]?.usage, { input: 22, output: 6, costUsd: 0.04 })
  assert.deepEqual(report.perTask[0]?.prompts?.map((p) => [p.attempt, p.index, p.method, p.prompt]), [
    [1, 0, 'start', 'fix the branch'], [1, 1, 'resume', 'working check: repair the missing branch'],
  ])
  assert.equal(report.perTask[0]?.events?.length, 6)
  const disabled = fixture()
  const withheld = await disabled.run(async ({ run, prompt }) => {
    await run.start(prompt)
    await run.resume('try again without a correction')
  })
  assert.equal(withheld.perTask[0]?.resolved, false, 'withholding the correction prevents the scripted repair')
  assert.deepEqual(withheld.perTask[0]?.usage, report.perTask[0]?.usage, 'control spends the same scripted resources')
  const defaultRun = await fixture().run()
  assert.equal(defaultRun.perTask[0]?.prompts?.length, 1)
  assert.deepEqual(defaultRun.perTask[0]?.usage, { input: 11, output: 3, costUsd: 0.02 })

  for (const failure of ['stream', 'abort'] as const) {
    const controller = new AbortController()
    const broken = fixture({ failure, signal: controller.signal, onSecond: () => { if (failure === 'abort') controller.abort() } })
    const failed = await broken.run(correct)
    const row = failed.perTask[0]!
    assert.equal(row.ok, false)
    assert.equal(row.measurement, 'unavailable')
    assert.equal(row.prompts?.length, 2)
    assert.equal(row.events?.length, 4)
    assert.deepEqual(row.usage, { input: 22, output: 6, costUsd: 0.04, tokensKnown: false, usdKnown: false })
    assert.equal(row.prompts?.[0]?.usage.tokensKnown, undefined)
    assert.equal(row.prompts?.[1]?.usage.tokensKnown, false)
    assert.equal(broken.operations.filter((op) => op === 'delete').length, 1)
    assert.equal(broken.operations.includes('extract'), false)
  }
  const policyFailure = fixture()
  const policyFailed = await policyFailure.run(async ({ run, prompt }) => {
    await run.start(prompt)
    throw new Error('policy failed after paid work')
  })
  assert.equal(policyFailed.perTask[0]?.ok, false)
  assert.deepEqual(policyFailed.perTask[0]?.usage, { input: 11, output: 3, costUsd: 0.02 })
  assert.match(policyFailed.perTask[0]?.detail ?? '', /policy failed/)
  assert.equal(policyFailure.operations.filter((op) => op === 'delete').length, 1)

  const policyAbortController = new AbortController()
  const policyAbort = fixture({ signal: policyAbortController.signal })
  const abortedPolicy = await policyAbort.run(async ({ run, prompt }) => {
    await run.start(prompt)
    policyAbortController.abort()
    await new Promise<void>(() => {})
  })
  assert.equal(abortedPolicy.perTask[0]?.ok, false, 'cancellation stops waiting for policy work')
  assert.equal(abortedPolicy.perTask[0]?.prompts?.length, 1)
  assert.deepEqual(abortedPolicy.perTask[0]?.usage, { input: 11, output: 3, costUsd: 0.02 })
  assert.equal(policyAbort.operations.filter((op) => op === 'delete').length, 1)

  const looped = fixture()
  const retried = await looped.run(async ({ run, prompt, attempt }) => {
    await run.start(prompt)
    await run.resume(attempt === 2 ? 'repair the missing branch' : 'check again')
  }, 2)
  assert.equal(retried.perTask[0]?.resolved, true)
  assert.equal(looped.creates, 2)
  assert.deepEqual(retried.perTask[0]?.prompts?.map((p) => [p.attempt, p.index]), [[1, 0], [1, 1], [2, 0], [2, 1]])
  assert.deepEqual(retried.perTask[0]?.usage, { input: 44, output: 12, costUsd: 0.08 })
  assert.equal(looped.operations.filter((op) => op === 'setup').length, 2)
  assert.equal(looped.operations.filter((op) => op === 'extract').length, 2)
  assert.equal(looped.operations.filter((op) => op === 'delete').length, 2)

  const unawaited = fixture()
  const awaitedByOwner = await unawaited.run(async ({ run, prompt }) => { void run.start(prompt) })
  assert.equal(awaitedByOwner.perTask[0]?.prompts?.length, 1)
  assert.deepEqual(unawaited.operations, ['setup', 'prompt:1', 'extract', 'delete', 'judge'])
  const overlapping = fixture()
  const overlap = await overlapping.run(async ({ run, prompt }) => {
    const first = run.start(prompt)
    assert.throws(() => run.resume('overlap'), /sequential/)
    await first
  })
  assert.equal(overlap.perTask[0]?.ok, false)
  assert.equal(overlapping.operations.includes('extract'), false)
  let retained: BenchExecutionContext['run'] | undefined
  await fixture().run(async ({ run, prompt }) => { retained = run; await run.start(prompt) })
  assert.throws(() => retained!.resume('too late'), /settled/)
  const skipped = await fixture().run(async () => {})
  assert.equal(skipped.perTask[0]?.ok, false)
  assert.equal(skipped.perTask[0]?.prompts?.length, 0)
  const passthrough: BenchExecution = async () => {}
  let received: BenchExecution | undefined
  await runBenchmarks({
    benchmarks: ['alpha'], cells: [{ label: 'custom', model: 'm' }], n: 1,
    routerBaseUrl: 'unused', routerKey: 'unused', resolveAdapter: resolveStub,
    execute: passthrough, runShot: async ({ execute }) => { received = execute; return { artifact: '', ok: false } },
  })
  assert.equal(received, passthrough, 'custom shots choose how to consume the callback')
}

void main()
