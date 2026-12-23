import { isRecord } from '@tangle-network/agent-core'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { McpToolDescriptor } from '../server'
import { spawnBudgetArg, usdCapped } from './coordination-budget'
import type { CoordinationToolsOptions, SpawnAdmission } from './coordination-contracts'
import { obj, str } from './coordination-input'
import {
  hostDirectoryReader,
  type ResolvedSpawnResourcePath,
  resolveSpawnResourcePaths,
  type SpawnResourceRead,
  type SpawnResourceReader,
} from './spawn-resource-paths'

/** Pin each source path once per authored graph, before validation and identity capture. A map's
 * item graph belongs to this same author, even when an item later runs on a different machine. */
async function resolveGraphInputs(raw: unknown, opts: CoordinationToolsOptions) {
  const source =
    opts.spawnResourceReader ??
    (opts.spawnResourceRoot === undefined ? undefined : hostDirectoryReader(opts.spawnResourceRoot))
  const reads = new Map<string, SpawnResourceRead>()
  const reader: SpawnResourceReader | undefined = source && {
    describe: source.describe,
    async read(path) {
      const bytes = reads.get(path) ?? (await source.read(path))
      reads.set(path, bytes)
      return bytes
    },
  }
  const resolved: ResolvedSpawnResourcePath[] = []
  // Only visit profile slots. Preserve unknown fields and leave malformed graphs to graphs.prepare.
  async function visit(
    graph: unknown,
    at: string,
  ): Promise<{ graph: unknown } | { error: string }> {
    if (!isRecord(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges))
      return { graph }
    const nodes = [...graph.nodes]
    const edges = [...graph.edges]
    for (const [i, node] of nodes.entries()) {
      if (!isRecord(node)) continue
      const prefix = `${at}.nodes[${i}].profile.resources.`
      const result = await resolveSpawnResourcePaths(node.profile, reader)
      if (!result.ok)
        return {
          error: (result.issues ?? [result])
            .map((issue) => `${prefix}${issue.at}: ${issue.reason}`)
            .join('; '),
        }
      if (result.resolved.length === 0) continue
      nodes[i] = { ...node, profile: result.profile }
      for (const item of result.resolved) resolved.push({ ...item, at: prefix + item.at })
    }
    for (const [i, edge] of edges.entries()) {
      if (!isRecord(edge) || edge.kind !== 'maps' || edge.graph === undefined) continue
      const child = await visit(edge.graph, `${at}.edges[${i}].graph`)
      if ('error' in child) return child
      edges[i] = { ...edge, graph: child.graph }
    }
    return { graph: { ...graph, nodes, edges } }
  }
  return { ...(await visit(raw, 'graph')), resolved }
}

export function mountGraphsTools({
  opts,
  tools,
  admitSpawn,
}: {
  readonly opts: CoordinationToolsOptions
  readonly tools: McpToolDescriptor[]
  readonly admitSpawn: (input: SpawnAdmission) => Promise<unknown>
}): void {
  if (opts.graphs) {
    const graphs = opts.graphs
    tools.push({
      name: 'run_graph',
      description:
        'Run an agent graph as ONE subtask instead of one worker: a fixed topology whose nodes are ' +
        'profiles and whose edges carry directives, driven by its root node. Pass `graph` ' +
        "({ nodes: [{ id, profile }], edges: [{ kind: 'delegates', from, to, directive: " +
        "'delegates/worker-brief/v1' }] }, where each profile.name equals its node id and the " +
        'root node grants agent_runtime_coordination_spawn_worker) or `graphDigest` (a graph ' +
        "stored in this run's graph registry). `deliverable` is what the graph must deliver; it " +
        "becomes the root node's task. The subtask reserves `budget` (merged over the per-worker " +
        'default, as for spawn_worker) from your conserved pool, and the whole graph spends only ' +
        'that. Every node runs its own pinned profile, and a node settles on its own ' +
        'submit_result: the run keeps its checks and graders, which judge your result and are ' +
        'never graph nodes. Returns a workerId as spawn_worker does; end your turn and ' +
        'you are woken when the graph settles. Its output is { deliverable, edges }: the root ' +
        "node's result and the edge ledger (every traversal, also recorded in the run journal).",
      inputSchema: {
        type: 'object',
        properties: {
          graph: {
            type: 'object',
            description:
              'The graph as data: { nodes: [{ id, profile }], edges: [...] }. Delegates edges ' +
              'run from the root to each worker node; an optional analyzes edge ' +
              "({ kind: 'analyzes', analyst, over, to, directive }) names an analyst node. With " +
              "entry ([{ node, task }]) it is a flow graph of routes edges ({ kind: 'routes', from, " +
              'to, directive, when? }), where Runtime starts the entries and decides every spawn. ' +
              'In node profile.resources use { kind: "inline", name, path } as in spawn_worker. ' +
              'Runtime reads each path from your workspace once, including in maps item graphs, ' +
              'and returns node-specific SHA-256 receipts. ' +
              'Set perWorker to reserve a default share of the granted subtask budget for each child.',
            additionalProperties: true,
          },
          graphDigest: {
            type: 'string',
            description: "A stored graph's digest in this run's graph registry, instead of graph.",
          },
          deliverable: {
            type: 'string',
            description: "What the graph must deliver. It becomes the root node's task.",
          },
          budget: spawnBudgetArg(usdCapped(opts)),
          label: { type: 'string', description: 'Optional trace label.' },
          key: {
            type: 'string',
            description:
              'Optional semantic name for this subtask. The same key never runs twice, as for ' +
              'spawn_worker: a completed key returns its committed result.',
          },
        },
        required: ['deliverable'],
      },
      handler: async (raw) => {
        const a = obj(raw)
        const deliverable = typeof a.deliverable === 'string' ? a.deliverable.trim() : ''
        if (deliverable.length === 0) {
          return {
            error: 'invalid-graph' as const,
            reason: 'deliverable must be a non-empty string: what the graph must deliver',
          }
        }
        if ((a.graph === undefined) === (a.graphDigest === undefined)) {
          return {
            error: 'invalid-graph' as const,
            reason: 'pass exactly one of graph (the graph as data) or graphDigest (a stored graph)',
          }
        }
        if (a.graphDigest !== undefined && typeof a.graphDigest !== 'string') {
          return { error: 'invalid-graph' as const, reason: 'graphDigest must be a string' }
        }
        const key = a.key === undefined ? undefined : str(a.key, 'key')
        const inputs =
          typeof a.graphDigest === 'string'
            ? { graphDigest: a.graphDigest, resolved: [] }
            : await resolveGraphInputs(a.graph, opts)
        if ('error' in inputs) return { error: 'invalid-graph' as const, reason: inputs.error }
        const { resolved, ...request } = inputs
        const prepared = await graphs.prepare(request)
        if (!prepared.ok) return { error: 'invalid-graph' as const, reason: prepared.reason }
        const profile = detachedFrozen(prepared.profile)
        return admitSpawn({
          profile,
          args: a,
          task: deliverable,
          key,
          // A graph root starts fresh: its continuity is its nodes' edges, inside the graph.
          continuity: { continuity: 'fresh' },
          successorOf: undefined,
          resourcesFromPath: resolved,
          defaultLabel: `graph:${prepared.root}`,
          accepted: { graph: { root: prepared.root, nodes: prepared.nodes } },
        })
      },
    })
  }
}
