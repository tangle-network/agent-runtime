/**
 * Derive nodes of a stored flow graph memoize through one derivation ledger across runs: the same
 * graph under a second run id runs no node, and a changed input reruns only the nodes downstream
 * of it. Agent nodes run through `makeLeafAgent`; the check node runs a real /bin/sh command; the
 * ledger is SQLite on disk, and Postgres when `DERIVE_POSTGRES_URL` names one. The graph machinery
 * around them is the shipped path.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import { type DerivationLedger, openDerivationLedger } from '../../src/durable/derive'
import {
  createPostgresDerivationStore,
  createSqliteDerivationStore,
  type DerivationStore,
} from '../../src/durable/derive-store'
import type { WorkerSpawnContext } from '../../src/mcp/tools/coordination-contracts'
import { runSettledCommand } from '../../src/mcp/worktree-harness'
import { type AgentGraph, type RunGraphOptions, runGraph } from '../../src/runtime/supervise/graph'
import { bindGraphDeriveNodes } from '../../src/runtime/supervise/graph-derive'
import { loadGraphFile } from '../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../src/runtime/supervise/graph-registry'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { bindGraphCommand } from '../../src/runtime/supervise/stored-graph-check'
import { storedGraphCheck } from '../../src/runtime/supervise/stored-route-check'
import type { AgentSpec, ExecutorResult } from '../../src/runtime/supervise/types'
import { loadTopSnapshot } from '../../src/tui/top-snapshot'
import { openPostgres, POSTGRES_URL } from '../helpers/durability/postgres-adapter'
import { openSql } from '../helpers/durability/sql-adapter'

const profile = {
  harness: 'cli-base',
  model: { provider: 'offline', default: 'offline/local-process' },
}
const directive = { surface: 'delegates/worker-brief', version: 1 }
const mergeCode = `sha256:${createHash('sha256').update('merge v1').digest('hex')}`

/** Two independent entries, a check node that joins them, and an agent that summarizes. */
const source = {
  graph: 'derive-fan-in',
  nodes: [
    { id: 'left', profile, derive: {} },
    { id: 'right', profile, derive: { params: { language: 'en' } } },
    {
      id: 'merge',
      check: {
        command:
          'echo run >> merge.count; printf \'{"left":%s,"right":%s}\\n\' "$(cat "$GRAPH_EVIDENCE/left.json")" "$(cat "$GRAPH_EVIDENCE/right.json")"',
      },
      derive: { code: mergeCode },
    },
    { id: 'summary', profile, derive: {} },
  ],
  entry: [
    { node: 'left', task: `\${trigger.left}` },
    { node: 'right', task: `\${trigger.right}` },
  ],
  edges: [
    { kind: 'routes', from: ['left', 'right'], to: 'merge', directive },
    { kind: 'routes', from: 'merge', to: 'summary', evidence: ['merge'], directive },
  ],
  budget: { maxIterations: 40 },
  check: { node: 'summary', pointer: '/by', exists: true },
}

interface Step {
  readonly name: string
  readonly task: unknown
}

/** Agent nodes settle what they were handed, so a changed input changes their output. */
function scripted(steps: Step[], runtime = 'scripted-derive') {
  return (agentProfile: AgentProfile, _context?: WorkerSpawnContext) => {
    const name = agentProfile.name ?? 'unnamed'
    let artifact: ExecutorResult<unknown> | undefined
    const executorSpec: AgentSpec = {
      profile: agentProfile,
      harness: null,
      executor: {
        runtime,
        async execute(task) {
          steps.push({ name, task })
          const out = { by: name, saw: contentAddress(task) }
          artifact = {
            out,
            outRef: contentAddress(out),
            verdict: { valid: true, score: 1 },
            spent: { iterations: 1, tokens: { input: 3, output: 5 }, usd: 0, ms: 1 },
          }
          return artifact
        },
        async teardown() {
          return { destroyed: true }
        },
        resultArtifact() {
          if (!artifact) throw new Error(`${name} has not executed`)
          return artifact
        },
      },
    }
    return { name, act: async () => '', executorSpec }
  }
}

/** The ledger's store on one backend, closed when the case finishes. */
const backends: Array<{
  readonly name: string
  readonly skip: boolean
  open(directory: string): Promise<DerivationStore>
}> = [
  {
    name: 'sqlite',
    skip: false,
    async open(directory) {
      const { database, adapter } = openSql(join(directory, 'ledger.db'))
      onTestFinished(() => database.close())
      return createSqliteDerivationStore(adapter)
    },
  },
  {
    name: 'postgres',
    skip: POSTGRES_URL === undefined,
    async open() {
      const connection = await openPostgres(POSTGRES_URL as string)
      onTestFinished(() => connection.close())
      return createPostgresDerivationStore(connection.adapter, {
        tablePrefix: `g_${randomUUID().replaceAll('-', '').slice(0, 16)}`,
        listen: connection.listen,
      })
    },
  },
]

for (const backend of backends)
  it.skipIf(backend.skip)(
    `runs each derive node once across run ids and reruns only what a changed input reaches on ${backend.name}`,
    () => runsEachNodeOnce(backend.open),
    120_000,
  )

async function runsEachNodeOnce(open: (directory: string) => Promise<DerivationStore>) {
  const directory = await mkdtemp(join(tmpdir(), 'graph-derive-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const ledger = openDerivationLedger({ store: await open(directory) })
  const loaded = await loadGraphFile('derive-fan-in.graph.json', { source: JSON.stringify(source) })
  expect(loaded.graph.nodes.map((node) => [node.id, node.derive])).toEqual([
    ['left', {}],
    ['right', { params: { language: 'en' } }],
    ['merge', { code: mergeCode }],
    ['summary', {}],
  ])

  const run = async (runId: string, trigger: { left: string; right: string }) => {
    const steps: Step[] = []
    const runDir = join(directory, runId)
    const result = await runGraph(graphFromStored(loaded.graph, { trigger }), {
      runId,
      runDir,
      derivations: ledger,
      checkProcess: { cwd, run: runSettledCommand },
      driverRetry: { enabled: false },
      makeLeafAgent: scripted(steps),
    })
    expect(result.result.kind, JSON.stringify([result.stopped, result.ledger])).toBe('winner')
    const snapshot = await loadTopSnapshot(directory, { runDir, format: 'journal' })
    const routes = snapshot.supervisors[0]!.routes ?? []
    const inputs = ['left', 'right'].map((name) => routes.find((row) => row.to === name)!.id)
    expect(routes.find((row) => row.to === 'merge')?.sources).toEqual(inputs)
    const context = createFileRunContext(runDir)
    const derivations: Array<{ hit: boolean; published?: unknown }> = []
    for (const event of (await context.journal.loadTree(runId)) ?? []) {
      if (event.kind !== 'execution-evidence') continue
      const blob = (await context.blobs.get(event.outRef)) as { derivation?: { hit: boolean } }
      if (blob?.derivation) derivations.push(blob.derivation)
    }
    const merges = (await readFile(join(cwd, 'merge.count'), 'utf8')).trim().split('\n').length
    return { result, steps: steps.map((step) => step.name).sort(), derivations, merges }
  }

  const first = await run('derive-a', { left: 'L1', right: 'R1' })
  expect(first.steps).toEqual(['left', 'right', 'summary'])
  expect(first.merges).toBe(1)
  expect(first.derivations).toHaveLength(4)
  expect(first.derivations.every((row) => !row.hit && row.published === 'done')).toBe(true)

  // The same stored graph under another run id: every node replays from the ledger.
  const second = await run('derive-b', { left: 'L1', right: 'R1' })
  expect(second.steps).toEqual([])
  expect(second.merges).toBe(1)
  expect(second.derivations).toEqual([
    expect.objectContaining({ hit: true }),
    expect.objectContaining({ hit: true }),
    expect.objectContaining({ hit: true }),
    expect.objectContaining({ hit: true }),
  ])
  if (first.result.result.kind !== 'winner' || second.result.result.kind !== 'winner')
    throw new Error('unreachable')
  expect(second.result.result.out).toEqual(first.result.result.out)
  // The three agent nodes and the merge command check each spend one iteration.
  expect(first.result.result.spentSplit?.children.iterations).toBe(4)
  // A hit costs nothing against the run's budget.
  expect(second.result.result.spentSplit?.children).toMatchObject({
    iterations: 0,
    tokens: { input: 0, output: 0 },
    usd: 0,
  })

  // One changed entry input: its node and everything downstream rerun; the other entry replays.
  const third = await run('derive-c', { left: 'L2', right: 'R1' })
  expect(third.steps).toEqual(['left', 'summary'])
  expect(third.merges).toBe(2)
  expect(third.derivations.filter((row) => row.hit)).toHaveLength(1)

  // Lineage: what the first left input reached, and not the right entry.
  const leftInput = contentAddress('L1')
  const reached = await ledger.lineage.descendantsOf(leftInput)
  expect(reached).toHaveLength(3)
  const rightKeys = (await ledger.lineage.readersOf(contentAddress('R1'))).map((edge) => edge.key)
  expect(rightKeys).toHaveLength(1)
  expect(reached).not.toContain(rightKeys[0])
  // Each edge that carries an upstream node's result names the derivation that produced it, so
  // the closure follows that producer and not every node that ever settled the same JSON.
  const edges = (await Promise.all(reached.map((key) => ledger.lineage.inputsOf(key)))).flat()
  const upstream = edges.filter((edge) => /^(from|evidence):/.test(edge.name))
  expect(upstream.length).toBeGreaterThan(0)
  for (const edge of upstream) expect([...reached, ...rightKeys]).toContain(edge.producer)
  await ledger.close()
}

it('recomputes a derive node when the executor that runs it or the run check changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-derive-identity-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { database, adapter } = openSql(join(directory, 'ledger.db'))
  onTestFinished(() => database.close())
  const ledger = openDerivationLedger({ store: await createSqliteDerivationStore(adapter) })
  const load = (pointer: string) =>
    loadGraphFile('one.graph.json', {
      source: JSON.stringify({
        graph: 'derive-one',
        nodes: [{ id: 'answer', profile, derive: {} }],
        entry: [{ node: 'answer', task: `\${trigger.q}` }],
        edges: [{ kind: 'routes', from: 'answer', to: { finish: 'done' }, directive }],
        budget: { maxIterations: 10 },
        check: { node: 'answer', pointer, exists: true },
      }),
    })
  const run = async (
    runId: string,
    runtime: string,
    pointer: string,
    edit = (graph: AgentGraph) => graph,
  ) => {
    const steps: Step[] = []
    const loaded = await load(pointer)
    const graph = edit(graphFromStored(loaded.graph, { trigger: { q: 'same' } }))
    const result = await runGraph(graph, {
      runId,
      runDir: join(directory, runId),
      derivations: ledger,
      driverRetry: { enabled: false },
      makeLeafAgent: scripted(steps, runtime),
    })
    expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
    return steps.map((step) => step.name)
  }
  expect(await run('v1', 'scripted-v1', '/by')).toEqual(['answer'])
  expect(await run('v1-again', 'scripted-v1', '/by')).toEqual([])
  // Another executor computes the node again rather than replaying v1's output.
  expect(await run('v2', 'scripted-v2', '/by')).toEqual(['answer'])
  // A changed run check would judge the replayed verdict differently, so the node reruns.
  expect(await run('v2-check', 'scripted-v2', '/saw')).toEqual(['answer'])
  // A stored graph's check is its data; the text of the function Runtime builds from it is not.
  const rebuilt = (graph: AgentGraph): AgentGraph => ({
    ...graph,
    deliverable: {
      ...graph.deliverable,
      check: storedGraphCheck(graph.deliverable.check.bind(null), graph.deliverable.when!),
    },
  })
  expect(await run('v2-rebuilt', 'scripted-v2', '/saw', rebuilt)).toEqual([])
  await ledger.close()
})

it('refuses derive on managed nodes, resume targets and command deliverables', () => {
  const derivations = {} as DerivationLedger
  const flow = (nodes: unknown[], edges: unknown[] = []) =>
    ({
      nodes,
      edges,
      entry: [{ node: (nodes[0] as { id: string }).id, task: 'go' }],
      deliverable: { check: () => true },
      budget: { maxIterations: 4 },
    }) as unknown as AgentGraph
  const bind = (graph: AgentGraph) =>
    bindGraphDeriveNodes(graph, { derivations } as unknown as RunGraphOptions)
  const coordinating = {
    ...profile,
    tools: { agent_runtime_coordination_spawn_worker: true },
  }
  expect(() => bind(flow([{ id: 'plan', profile: coordinating, derive: {} }]))).toThrow(
    'derive node plan runs as a managed node',
  )
  const seated = {
    harness: 'claude-code',
    model: { provider: 'anthropic', default: 'claude-sonnet-5-5' },
    seats: [{ harness: 'claude-code', provider: 'anthropic', model: 'claude-sonnet-5-5' }],
  }
  expect(() => bind(flow([{ id: 'write', profile: seated, derive: {} }]))).toThrow(
    'derive node write runs as a managed node',
  )
  const resumed = flow(
    [
      { id: 'write', profile, derive: {} },
      { id: 'review', profile },
    ],
    [
      { kind: 'routes', from: 'write', to: 'review', directive },
      { kind: 'routes', from: 'review', to: 'write', directive, continuity: 'resume' },
    ],
  )
  expect(() => bind(resumed)).toThrow(
    "derive node write is the target of a continuity: 'resume' edge",
  )
  // A command deliverable runs inside each leaf; a hit runs no leaf and writes no receipt.
  const commanded = {
    ...flow([{ id: 'write', profile, derive: {} }]),
    deliverable: { check: () => true, command: { command: 'true' } },
  } as unknown as AgentGraph
  expect(() => bindGraphCommand(commanded, {} as RunGraphOptions)).toThrow(
    'derive node write needs a data or caller check',
  )
  expect(bind(flow([{ id: 'write', profile, derive: {} }]))?.names).toEqual(['write'])
})

it('refuses derive nodes without a ledger, outside a flow, and inside a maps item graph', async () => {
  const loaded = await loadGraphFile('derive-fan-in.graph.json', { source: JSON.stringify(source) })
  // Everything but the ledger is supplied, so the command check binds and the derive refusal fires.
  const directory = await mkdtemp(join(tmpdir(), 'graph-derive-refusals-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  expect(() =>
    runGraph(graphFromStored(loaded.graph, { trigger: { left: 'a', right: 'b' } }), {
      runId: 'no-ledger',
      runDir: join(directory, 'run'),
      checkProcess: { cwd, run: runSettledCommand },
      makeLeafAgent: scripted([]),
    }),
  ).toThrow('derive nodes need RunGraphOptions.derivations')
  await expect(
    loadGraphFile('nested.graph.json', {
      source: JSON.stringify({
        graph: 'nested-derive',
        nodes: [
          { id: 'plan', profile },
          { id: 'join', profile },
        ],
        entry: ['plan'],
        edges: [
          {
            kind: 'maps',
            from: 'plan',
            pointer: '/items',
            graph: {
              nodes: [{ id: 'item', profile, derive: {} }],
              entry: ['item'],
              edges: [{ kind: 'routes', from: 'item', to: { finish: 'done' }, directive }],
            },
            join: 'join',
            directive,
            maxItems: 4,
            concurrency: 2,
            onItemFailure: 'settled-subset',
          },
        ],
        budget: { maxIterations: 10 },
        check: { node: 'join', pointer: '/by', exists: true },
      }),
    }),
  ).rejects.toThrow('declares derive')
})
