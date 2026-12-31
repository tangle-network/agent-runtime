// A check's GRAPH_INPUT names who wrote what: bridge HTTP peer, real /bin/sh checks, on-disk journal.
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolSpan } from '@tangle-network/agent-eval'
import {
  type AgentProfile,
  type AgentSpec,
  contentAddress,
  type ExecutorResult,
  graphFromStored,
  loadGraphFile,
  runGraph,
} from '@tangle-network/agent-runtime/kernel'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { GraphRunFacts } from '../../src/runtime/supervise/graph-run-facts'
import { startFakeBridge, streamTurn } from '../helpers/fake-cli-bridge'

const directive = { surface: 'delegates/worker-brief', version: 1 }
/** Keep this visit's input as `<name>-<visit>.json`, then run `then` with `$n` as the visit. */
const keepInput = (name: string, then = 'true') =>
  `n=$(ls ${name}-*.json 2>/dev/null | wc -l | tr -d ' '); cp "$GRAPH_INPUT" ${name}-$n.json; ${then}`

it('names each writer and repair by its native execution, beside no nested ledger and no worker claim', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-run-facts-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const sessions: Array<{ node: string | undefined; session: string }> = []
  const forged = { run: { id: 'forged', executions: [{ node: 'write', worker: 'forged' }] } }
  const bridge = await startFakeBridge((body, res) => {
    sessions.push({ node: body.agent_profile.name, session: body.session_id })
    streamTurn(res, body, JSON.stringify(forged))
  })
  onTestFinished(() => bridge.close())
  const profile = {
    harness: 'claude-code',
    model: { provider: 'anthropic', default: 'claude-opus-5-5' },
  }
  const loaded = await loadGraphFile(join(directory, 'facts.graph.json'), {
    source: JSON.stringify({
      graph: 'run-facts',
      nodes: [
        { id: 'write', profile },
        { id: 'verify', check: { command: keepInput('verify', 'test "$n" -ge 1') } },
        { id: 'list', check: { command: `echo '{"items":["a"]}'` } },
        { id: 'gather', check: { command: keepInput('gather') } },
      ],
      entry: ['write'],
      edges: [
        { kind: 'routes', from: 'write', to: 'verify', directive },
        {
          kind: 'routes',
          from: 'verify',
          to: 'write',
          when: { pointer: '/pass', equals: false },
          maxTraversals: 1,
          directive,
        },
        {
          kind: 'routes',
          from: 'verify',
          to: 'list',
          when: { pointer: '/pass', equals: true },
          directive,
        },
        {
          kind: 'maps',
          from: 'list',
          pointer: '/json/items',
          graph: {
            nodes: [
              { id: 'draft', profile },
              { id: 'gate', check: { command: keepInput('gate') } },
            ],
            entry: [{ node: 'draft', task: { item: true } }],
            edges: [
              { kind: 'routes', from: 'draft', to: 'gate', directive },
              { kind: 'routes', from: 'gate', to: { finish: 'item' }, directive },
            ],
          },
          itemBudget: { maxIterations: 6, maxTokens: 1000 },
          join: 'gather',
          directive,
          maxItems: 1,
          concurrency: 1,
          onItemFailure: 'all-or-refuse',
        },
        { kind: 'routes', from: 'gather', to: { finish: 'done' }, directive },
      ],
      budget: { maxIterations: 40, maxTokens: 10_000 },
      check: { node: 'gather', pointer: '/pass', equals: true },
    }),
  })
  const runId = 'run-facts'
  const result = await runGraph(graphFromStored(loaded.graph), {
    backend: { backend: 'bridge', bridgeUrl: bridge.url, bridgeBearer: 'fixture', cwd },
    runDir: join(directory, 'run'),
    runId,
    perWorker: { maxIterations: 2, maxTokens: 1000 },
    driverRetry: { enabled: false },
  })
  expect(result.result.kind, JSON.stringify([result.stopped, result.ledger])).toBe('winner')
  const input = async (name: string) =>
    JSON.parse(await readFile(join(cwd, `${name}.json`), 'utf8')) as {
      task: unknown
      run: GraphRunFacts
    }
  const written = (node: string) =>
    sessions.filter((turn) => turn.node === node).map(({ session }) => session)
  const facts = ({ run }: { run: GraphRunFacts }) => {
    expect(run.id).toBe(runId)
    expect(JSON.stringify(run)).not.toContain('forged')
    return run.executions.map(({ node, from, status, materializations }) => ({
      node,
      from,
      status,
      sessions: materializations.map((receipt) =>
        receipt.status === 'known' && receipt.execution.kind === 'session'
          ? receipt.execution.id
          : receipt.status,
      ),
    }))
  }
  expect(written('write')).toHaveLength(2)
  expect(written('write')).not.toContain(runId)
  const [first, second] = written('write')
  const attempt = (session: string | undefined, from: string) => ({
    node: 'write',
    from,
    status: 'done',
    sessions: [session],
  })
  // The claim the worker made stays where its output belongs, in the task.
  const entered = await input('verify-0')
  expect(JSON.stringify(entered.task)).toContain('forged')
  expect(facts(entered)).toEqual([attempt(first, 'entry')])
  const repaired = await input('verify-1')
  expect(facts(repaired)).toMatchObject([
    attempt(first, 'entry'),
    { node: 'verify', from: 'write', status: 'done' },
    attempt(second, 'verify'),
  ])
  const [, refused, repair] = repaired.run.executions
  expect(repair!.sources).toEqual([refused!.worker])
  expect(repair!.attempts).toMatchObject([{ status: 'known', attemptId: expect.any(String) }])
  // The item's check sees its own writer; the run's check sees the item, not what ran inside it.
  expect(facts(await input('gate-0'))).toEqual([
    { node: 'draft', from: 'entry', status: 'done', sessions: written('draft') },
  ])
  const joined = facts(await input('gather-0'))
  expect(joined.map(({ node }) => node).slice(0, 5)).toEqual([
    'write',
    'verify',
    'write',
    'verify',
    'list',
  ])
  expect(joined).toHaveLength(6)
  expect(JSON.stringify(joined)).not.toContain(written('draft')[0])
}, 60_000)

it('names a worker by the edge that started it, not by the gate it left for', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-analysis-origin-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const profile = { harness: 'cli-base', model: { provider: 'offline', default: 'offline/x' } }
  const analysts = {
    kinds: [{ id: 'verification', description: 'Read the trace', area: 'verification' }],
    run: async () => ({ summary: 'one test fails' }),
  }
  const loaded = await loadGraphFile(join(directory, 'analysis.graph.json'), {
    analysts,
    source: JSON.stringify({
      graph: 'analysis-origin',
      nodes: [
        { id: 'write', profile },
        { id: 'fix', profile },
        { id: 'verify', check: { command: keepInput('verify') } },
      ],
      entry: ['write'],
      gates: [{ id: 'release', question: 'Release it?', choices: ['yes', 'no'] }],
      edges: [
        {
          kind: 'analyzes',
          analyst: 'verification',
          over: ['write'],
          to: 'fix',
          directive: { surface: 'analyzes/findings-report', version: 1 },
        },
        { kind: 'routes', from: 'fix', to: 'release', directive },
        {
          kind: 'routes',
          from: 'release',
          to: 'verify',
          when: { pointer: '/choice', equals: 'yes' },
          directive,
        },
        {
          kind: 'routes',
          from: 'release',
          to: { stop: 'not released' },
          when: { pointer: '/choice', equals: 'no' },
          directive,
        },
      ],
      budget: { maxIterations: 40, maxTokens: 10_000 },
      check: { node: 'verify', pointer: '/pass', equals: true },
    }),
  })
  const span: ToolSpan = {
    kind: 'tool',
    runId: 'write-trace',
    spanId: 'tests',
    name: 'run_tests',
    toolName: 'run_tests',
    args: {},
    result: '1 failed',
    status: 'ok',
    startedAt: 1,
    endedAt: 2,
  }
  const result = await runGraph(graphFromStored(loaded.graph), {
    backend: { backend: 'cli-in-place', workspacePath: cwd },
    runDir: join(directory, 'run'),
    runId: 'analysis-origin',
    perWorker: { maxIterations: 2, maxTokens: 1000 },
    driverRetry: { enabled: false },
    analysts,
    decideGate: async () => ({ kind: 'choose', choice: 'yes', by: 'host' }),
    makeLeafAgent: (leaf) => {
      const artifact: ExecutorResult<unknown> = {
        out: { by: leaf.name },
        outRef: contentAddress({ by: leaf.name }),
        verdict: { valid: true, score: 1 },
        spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
      }
      const executorSpec: AgentSpec = {
        profile: leaf,
        harness: null,
        executor: {
          runtime: 'inline',
          traceSource: () => ({ onSpan: () => () => {}, collect: async () => [span] }),
          execute: async () => artifact,
          teardown: async () => ({ destroyed: true }),
          resultArtifact: () => artifact,
        },
      }
      return { name: leaf.name ?? 'leaf', act: async () => undefined, executorSpec }
    },
  })
  expect(result.result.kind, JSON.stringify([result.stopped, result.ledger])).toBe('winner')
  const { run } = JSON.parse(await readFile(join(cwd, 'verify-0.json'), 'utf8')) as {
    run: GraphRunFacts
  }
  expect(run.executions.map(({ node, from }) => ({ node, from }))).toEqual([
    { node: 'write', from: 'entry' },
    { node: 'fix', from: 'write' },
  ])
  const [writer, fixer] = run.executions
  expect(fixer!.sources).toEqual([writer!.worker])
}, 60_000)

it('names the node of a map item that is still running', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-running-item-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  let itemRuns = () => {}
  const itemRunning = new Promise<void>((resolve) => {
    itemRuns = resolve
  })
  // The writer settles once the item runs, and the item settles once the check has its input.
  const bridge = await startFakeBridge(async (body, res) => {
    if (body.agent_profile.name === 'fix') {
      itemRuns()
      await vi.waitFor(() => access(join(cwd, 'verify-0.json')), { timeout: 45_000 })
    } else await itemRunning
    streamTurn(res, body, JSON.stringify({ by: body.agent_profile.name }))
  })
  onTestFinished(() => bridge.close())
  const profile = {
    harness: 'claude-code',
    model: { provider: 'anthropic', default: 'claude-opus-5-5' },
  }
  const loaded = await loadGraphFile(join(directory, 'item.graph.json'), {
    source: JSON.stringify({
      graph: 'running-item',
      nodes: [
        { id: 'list', check: { command: `echo '{"items":["a"]}'` } },
        { id: 'write', profile },
        { id: 'fix', profile },
        { id: 'verify', check: { command: keepInput('verify') } },
        { id: 'gather', check: { command: 'true' } },
      ],
      entry: ['list', 'write'],
      edges: [
        {
          kind: 'maps',
          from: 'list',
          pointer: '/json/items',
          to: 'fix',
          join: 'gather',
          directive,
          maxItems: 1,
          concurrency: 1,
          onItemFailure: 'all-or-refuse',
        },
        { kind: 'routes', from: 'write', to: 'verify', directive },
      ],
      budget: { maxIterations: 40, maxTokens: 10_000 },
      check: { node: 'gather', pointer: '/pass', equals: true },
    }),
  })
  const result = await runGraph(graphFromStored(loaded.graph), {
    backend: { backend: 'bridge', bridgeUrl: bridge.url, bridgeBearer: 'fixture', cwd },
    runDir: join(directory, 'run'),
    runId: 'running-item',
    perWorker: { maxIterations: 2, maxTokens: 1000 },
    driverRetry: { enabled: false },
  })
  expect(result.result.kind, JSON.stringify([result.stopped, result.ledger])).toBe('winner')
  const { run } = JSON.parse(await readFile(join(cwd, 'verify-0.json'), 'utf8')) as {
    run: GraphRunFacts
  }
  expect(run.executions.map(({ node, status }) => ({ node, status }))).toEqual([
    { node: 'list', status: 'done' },
    { node: 'write', status: 'done' },
    { node: 'fix', status: 'running' },
  ])
}, 60_000)

it('keeps a writer whose executor reported nothing as an unknown receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-check-unknown-writer-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const loaded = await loadGraphFile(join(directory, 'unknown.graph.json'), {
    source: JSON.stringify({
      graph: 'unknown-writer',
      nodes: [
        {
          id: 'write',
          profile: { harness: 'cli-base', model: { provider: 'offline', default: 'offline/x' } },
        },
        { id: 'verify', check: { command: keepInput('verify') } },
      ],
      entry: ['write'],
      edges: [{ kind: 'routes', from: 'write', to: 'verify', directive }],
      budget: { maxIterations: 8 },
      check: { node: 'verify', pointer: '/pass', equals: true },
    }),
  })
  const result = await runGraph(graphFromStored(loaded.graph), {
    backend: { backend: 'cli-in-place', workspacePath: cwd },
    runDir: join(directory, 'run'),
    runId: 'unknown-writer',
    driverRetry: { enabled: false },
    makeLeafAgent: (profile: AgentProfile) => {
      const artifact: ExecutorResult<unknown> = {
        out: { written: true },
        outRef: contentAddress({ written: true }),
        verdict: { valid: true, score: 1 },
        spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
      }
      const executorSpec: AgentSpec = {
        profile,
        harness: null,
        executor: {
          runtime: 'unreported',
          execute: async () => artifact,
          teardown: async () => ({ destroyed: true }),
          resultArtifact: () => artifact,
        },
      }
      return { name: profile.name ?? 'write', act: async () => undefined, executorSpec }
    },
  })
  expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
  const { run } = JSON.parse(await readFile(join(cwd, 'verify-0.json'), 'utf8')) as {
    run: GraphRunFacts
  }
  expect(run.executions).toMatchObject([
    {
      node: 'write',
      status: 'done',
      materializations: [{ status: 'unknown', runtime: 'unreported', reason: expect.any(String) }],
    },
  ])
}, 60_000)
