/**
 * A harness-run graph lead submits through Runtime's actual local HTTP MCP endpoint.
 * The brain and leaf executor are offline fixtures; this is not hosted model or harness proof.
 */

import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolSpan } from '@tangle-network/agent-eval'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { describe, expect, it, vi } from 'vitest'
import { InMemorySpawnJournal } from '../../src/durable/in-memory-spawn-stores'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import type {
  MakeWorkerAgent,
  WorkerSpawnContext,
} from '../../src/mcp/tools/coordination-contracts'
import * as observation from '../../src/runtime/supervise/scope-observation'
import type { DriveHarness } from '../../src/runtime/supervise/supervisor-agent'
import { createPushTraceSource } from '../../src/runtime/supervise/trace-source'
import type { Agent, AgentSpec, Executor, ExecutorResult } from '../../src/runtime/supervise/types'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { driverWakeEvents, scriptedDriverBrain } from './scripted-brain'
import { runtimeToolDeclarations, testAgentProfile } from './test-agent-profile'

// ── Leaf fixtures (the offline execution seam; the graph machinery around them is real) ────────

const toolSpan = (runId: string): ToolSpan => ({
  spanId: `${runId}-t0`,
  runId,
  kind: 'tool',
  name: 'write_file',
  toolName: 'write_file',
  args: { path: 'out.ts' },
  status: 'ok',
  startedAt: 100,
  endedAt: 105,
})

interface LeafOptions {
  /** Block settlement until a deliver() arrives (so a steer can reach a LIVE worker). */
  awaitSteer?: boolean
  /** Expose a tool-trace source so settle-time analysts have evidence to read. */
  withTrace?: boolean
  /** Record this many IDENTICAL failing tool calls into a LIVE (push) trace at execute start —
   *  the stuck-loop storm the online detector panel fires on. Implies a live trace source. */
  storm?: number
  /** Settle by throwing instead of delivering. */
  fail?: boolean
  /** Settle `done` with an INVALID verdict — a completed worker that delivered nothing usable. */
  invalid?: boolean
  /** The result, computed from the spawn's task. Default `{ built: <name> }`. */
  output?: (task: unknown) => unknown
  /** Settle by throwing for these tasks only. */
  failOn?: (task: unknown) => boolean
  /** Hold the execution this long, per task, so concurrent executions overlap. */
  delayMs?: (task: unknown) => number
  /** Counts this node's concurrent executions. */
  running?: { now: number; max: number }
  /** Each task, in the order its execution finished. */
  completed?: unknown[]
}

/** A leaf agent whose PROFILE (what the graph pinned + the directive) is captured for assertion.
 *  `opts` may be one option set for every node, or per-node-name option sets. `contexts` captures
 *  each spawn's `WorkerSpawnContext` (the analyst marker + composed task assertions read it). */
function leafSeam(
  received: AgentProfile[],
  optsByNode: LeafOptions | Record<string, LeafOptions> = {},
  contexts?: Array<WorkerSpawnContext | undefined>,
): MakeWorkerAgent {
  const optionsFor = (name: string): LeafOptions =>
    'awaitSteer' in optsByNode ||
    'withTrace' in optsByNode ||
    'storm' in optsByNode ||
    'fail' in optsByNode ||
    'invalid' in optsByNode
      ? (optsByNode as LeafOptions)
      : ((optsByNode as Record<string, LeafOptions>)[name] ?? {})
  return (profile, context) => {
    received.push(profile)
    contexts?.push(context)
    const name = profile.name ?? 'leaf'
    const opts = optionsFor(name)
    let release: (() => void) | undefined
    const gate = opts.awaitSteer
      ? new Promise<void>((resolve) => {
          release = resolve
        })
      : undefined
    const pushed =
      opts.storm !== undefined ? createPushTraceSource({ runId: `leaf-${name}` }) : undefined
    let artifact: ExecutorResult<unknown> | undefined
    const ex: Executor<unknown> = {
      runtime: 'router',
      ...(opts.awaitSteer
        ? {
            deliver: () => {
              release?.()
              return true
            },
          }
        : {}),
      ...(pushed
        ? { traceSource: () => pushed.source }
        : opts.withTrace
          ? {
              traceSource: () => ({
                onSpan: () => () => {},
                collect: async () => [toolSpan(`leaf-${name}`)],
              }),
            }
          : {}),
      async execute() {
        for (let i = 0; i < (opts.storm ?? 0); i += 1) {
          pushed?.record({
            toolName: 'bash',
            args: { cmd: 'pnpm test' },
            status: 'error',
            error: '1 failing',
          })
        }
        if (gate) await gate
        const task = context?.task
        const running = opts.running
        if (running) {
          running.now += 1
          running.max = Math.max(running.max, running.now)
        }
        try {
          const delay = opts.delayMs?.(task) ?? 0
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
          if (opts.fail || opts.failOn?.(task) === true) {
            throw new Error(`${name}: deliberate failure`)
          }
          artifact = {
            outRef: `w:${name}`,
            out: opts.output ? opts.output(task) : { built: name },
            verdict: opts.invalid ? { valid: false, score: 0 } : { valid: true, score: 1 },
            spent: { iterations: 1, tokens: { input: 5, output: 5 }, usd: 0, ms: 0 },
          }
          opts.completed?.push(task)
          return artifact
        } finally {
          if (running) running.now -= 1
        }
      },
      teardown: () => Promise.resolve({ destroyed: true }),
      resultArtifact: () => {
        if (!artifact) throw new Error('leaf: no terminal artifact')
        return artifact
      },
    }
    const spec: AgentSpec = { profile, harness: null, executor: ex }
    return { name, act: async () => undefined, executorSpec: spec } as Agent<unknown, unknown> & {
      executorSpec: AgentSpec
    }
  }
}

describe('run_graph — a director runs an agent graph as ONE subtask of its own run', () => {
  /** The graph as a model writes it: plain data, directives as `<surface>/v<n>` strings. */
  const refineGraph = {
    nodes: [
      {
        id: 'lead',
        profile: testAgentProfile('lead', {
          harness: 'cli-base',
          tools: runtimeToolDeclarations('spawn_worker'),
          prompt: { systemPrompt: 'Run generate, then critique, then refine.' },
        }),
      },
      {
        id: 'generate',
        profile: testAgentProfile('generate', { prompt: { systemPrompt: 'You write a draft.' } }),
      },
      {
        id: 'critique',
        profile: testAgentProfile('critique', {
          prompt: { systemPrompt: 'You name the weakest line.' },
        }),
      },
      {
        id: 'refine',
        profile: testAgentProfile('refine', {
          prompt: { systemPrompt: 'You fix what the critique names.' },
        }),
      },
    ],
    edges: ['generate', 'critique', 'refine'].map((to) => ({
      kind: 'delegates',
      from: 'lead',
      to,
      directive: 'delegates/worker-brief/v1',
    })),
  }
  const director = testAgentProfile('director', {
    harness: 'cli-base',
    tools: runtimeToolDeclarations('run_graph', 'spawn_worker'),
  })

  it.each(['memory', 'file'])('avoids per-item map snapshots on %s', async (store) => {
    const dir = store === 'file' ? await mkdtemp(join(tmpdir(), 'map-observation-')) : undefined
    const items = Array.from({ length: 64 }, (_, index) => index)
    const contexts: Array<WorkerSpawnContext | undefined> = []
    const snapshots = vi.spyOn(observation, 'makeTreeView')
    try {
      const graph = {
        nodes: ['list', 'review', 'join'].map((id) => ({ id, profile: testAgentProfile(id) })),
        entry: [{ node: 'list', task: 'enumerate' }],
        edges: [
          {
            kind: 'maps',
            from: 'list',
            pointer: '/items',
            to: 'review',
            join: 'join',
            directive: 'delegates/worker-brief/v1',
            maxItems: items.length,
            concurrency: 8,
            onItemFailure: 'all-or-refuse',
          },
        ],
        perWorker: { maxIterations: 2, maxTokens: 1000 },
      }
      const args = {
        graph,
        deliverable: 'review all items',
        budget: { maxIterations: 200, maxTokens: 100_000 },
      }
      await superviseForTest(director, 'review', {
        runId: 'map-observation',
        journal: dir
          ? new FileSpawnJournal(join(dir, 'journal.jsonl'))
          : new InMemorySpawnJournal(),
        budget: { maxIterations: 250, maxTokens: 200_000 },
        makeLeafAgent: leafSeam([], { list: { output: () => ({ items }) } }, contexts),
        brain: scriptedDriverBrain([
          { toolCalls: [{ name: 'run_graph', arguments: args }] },
          { content: 'waiting' },
          { content: 'done' },
        ]),
      })
      expect(contexts).toHaveLength(items.length + 2)
      expect(contexts.at(-1)?.task).toMatchObject({
        failures: [],
        results: items.map((index) => ({ index, item: index })),
      })
      expect(new Set(contexts.map((c) => c?.parentNodeId))).toEqual(new Set(['map-observation:s0']))
      // Introspection at startup and join is fine. Per-item full projections make the map quadratic.
      expect(snapshots.mock.calls.length).toBeGreaterThan(0)
      expect(snapshots.mock.calls.length).toBeLessThan(items.length)
    } finally {
      snapshots.mockRestore()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  it('pins selected workspace inputs on graph nodes before admission, including map items', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'graph-inputs-'))
    const payload = 'an input only the reviewers need'
    const received: AgentProfile[] = []
    const seen: Array<ReadonlyArray<Record<string, unknown>>> = []
    const journal = new InMemorySpawnJournal()
    const node = (id: string, path?: string) => ({
      id,
      profile: {
        ...testAgentProfile(id),
        ...(path
          ? {
              resources: {
                files: [{ path: 'input', resource: { kind: 'inline', name: 'source', path } }],
              },
            }
          : {}),
      },
    })
    const call = (path: string) => ({
      name: 'run_graph',
      arguments: {
        deliverable: 'check the input',
        budget: { maxIterations: 60, maxTokens: 100_000 },
        graph: {
          nodes: [node('list'), node('join')],
          entry: [{ node: 'list', task: 'choose reviewers' }],
          edges: [
            {
              kind: 'maps',
              from: 'list',
              pointer: '/items',
              join: 'join',
              directive: 'delegates/worker-brief/v1',
              maxItems: 2,
              concurrency: 1,
              onItemFailure: 'all-or-refuse',
              itemBudget: { maxIterations: 10, maxTokens: 20_000 },
              graph: {
                nodes: [node('review', path)],
                entry: [{ node: 'review', task: { item: true } }],
                edges: [],
                perWorker: { maxIterations: 2, maxTokens: 1000 },
              },
            },
          ],
          perWorker: { maxIterations: 2, maxTokens: 1000 },
        },
      },
    })
    try {
      await writeFile(join(cwd, 'source.txt'), payload)
      await superviseForTest(director, 'review', {
        runId: 'graph-inputs',
        journal,
        budget: { maxIterations: 100, maxTokens: 200_000 },
        driverBackend: {
          backend: 'bridge',
          bridgeUrl: 'http://127.0.0.1',
          bridgeBearer: 'unused',
          cwd,
        },
        makeLeafAgent: leafSeam(received, { list: { output: () => ({ items: [1, 2] }) } }),
        brain: scriptedDriverBrain(
          [
            { toolCalls: [call('missing.txt')] },
            { toolCalls: [call('source.txt')] },
            { content: 'waiting' },
            { content: 'done' },
          ],
          seen,
        ),
      })
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
    const replies = seen
      .at(-1)
      ?.filter((message) => message.role === 'tool')
      .map((message) => JSON.parse(String(message.content)))
    const at = 'graph.edges[0].graph.nodes[0].profile.resources.files[0].resource'
    expect(replies?.[0]).toMatchObject({
      error: 'invalid-graph',
      reason: expect.stringContaining(at),
    })
    expect(replies?.[1]).toMatchObject({
      workerId: 'graph-inputs:s0',
      resourcesFromPath: [
        { at, path: 'source.txt', sha256: createHash('sha256').update(payload).digest('hex') },
      ],
    })
    expect(received.map((p) => p.name)).toEqual(['list', 'review', 'review', 'join'])
    for (const profile of received) {
      expect(profile.resources?.files?.[0]?.resource).toEqual(
        profile.name === 'review'
          ? { kind: 'inline', name: 'source', content: payload }
          : undefined,
      )
    }
  })

  it('a harness-run graph lead with spawn rights starts and settles on its own submission', async () => {
    // test-canary-graph-tools-20261018c and -d (2026-10-18): run_graph refused every graph whose
    // lead runs on a harness. The lead held the node check and no continuation policy, which
    // supervisorAgent refuses for any harness manager, so the graph failed before its lead started.
    const journal = new InMemorySpawnJournal()
    const seen: Array<ReadonlyArray<Record<string, unknown>>> = []
    const submissions: unknown[] = []
    const harnessGraph = {
      ...refineGraph,
      nodes: refineGraph.nodes.map((node) =>
        node.id === 'lead'
          ? {
              ...node,
              profile: {
                ...node.profile,
                harness: 'opencode',
                tools: runtimeToolDeclarations('spawn_worker', 'submit_result'),
              },
            }
          : node,
      ),
    }
    const driveHarness: DriveHarness = async ({ profile, coordinationMcpUrl }) => {
      if (profile.name !== 'lead') return
      const response = await fetch(coordinationMcpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'submit',
          method: 'tools/call',
          params: { name: 'submit_result', arguments: { result: 'the refined haiku' } },
        }),
      })
      submissions.push(await response.json())
    }
    await superviseForTest(director, 'write a haiku through a graph', {
      runId: 'grg-harness-lead',
      journal,
      budget: { maxIterations: 100, maxTokens: 200_000 },
      deliverable: { describe: 'what only the run deadline ends', check: () => false },
      makeLeafAgent: leafSeam([]),
      driveHarness,
      brain: scriptedDriverBrain(
        [
          {
            toolCalls: [
              {
                name: 'run_graph',
                arguments: {
                  graph: harnessGraph,
                  deliverable: 'a refined haiku',
                  budget: { maxIterations: 30, maxTokens: 40_000 },
                },
              },
            ],
          },
          { content: 'waiting for the graph' },
          { content: 'done' },
        ],
        seen,
      ),
    })

    // The lead ran and its one submission was accepted.
    expect(submissions).toHaveLength(1)
    expect(JSON.stringify(submissions)).not.toMatch(/accepted\\?"\s*:\s*false/)
    // The graph settled done and woke the director with it.
    const subtree = (await journal.loadTree('grg-harness-lead')) ?? []
    expect(
      subtree.find((event) => event.kind === 'settled' && event.id === 'grg-harness-lead:s0'),
    ).toMatchObject({ status: 'done' })
    expect(driverWakeEvents(seen[2]!)).toContainEqual(
      expect.objectContaining({ type: 'settled', status: 'done' }),
    )
  })
})
