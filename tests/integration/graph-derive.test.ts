/**
 * Derive nodes of a stored flow graph memoize through one derivation ledger across runs: the same
 * graph under a second run id runs no node, and a changed input reruns only the nodes downstream
 * of it. Agent nodes run through `makeLeafAgent`; the check node runs a real /bin/sh command; the
 * ledger is SQLite on disk. The graph machinery around them is the shipped path.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import { openDerivationLedger } from '../../src/durable/derive'
import { createSqliteDerivationStore } from '../../src/durable/derive-store'
import type { WorkerSpawnContext } from '../../src/mcp/tools/coordination-contracts'
import { runSettledCommand } from '../../src/mcp/worktree-harness'
import { runGraph } from '../../src/runtime/supervise/graph'
import { loadGraphFile } from '../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../src/runtime/supervise/graph-registry'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { AgentSpec, ExecutorResult } from '../../src/runtime/supervise/types'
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
    { node: 'left', task: '${trigger.left}' },
    { node: 'right', task: '${trigger.right}' },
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
function scripted(steps: Step[]) {
  return (agentProfile: AgentProfile, _context?: WorkerSpawnContext) => {
    const name = agentProfile.name ?? 'unnamed'
    let artifact: ExecutorResult<unknown> | undefined
    const executorSpec: AgentSpec = {
      profile: agentProfile,
      harness: null,
      executor: {
        runtime: 'scripted-derive',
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

it('runs each derive node once across run ids and reruns only what a changed input reaches', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-derive-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cwd = join(directory, 'work')
  await mkdir(cwd)
  const { database, adapter } = openSql(join(directory, 'ledger.db'))
  onTestFinished(() => database.close())
  const ledger = openDerivationLedger({ store: await createSqliteDerivationStore(adapter) })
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
  await ledger.close()
}, 120_000)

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
