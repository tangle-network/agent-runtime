import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isRecord } from '@tangle-network/agent-core'
import { agentCandidateArtifactRefSchema } from '@tangle-network/agent-interface'
import { FileResultBlobStore } from '../durable/spawn-journal/result-blob-store'
import type { SpawnForest } from '../durable/spawn-journal/spawn-forest'
import { defaultRedactor } from '../redact'
import { createPrivateCasArtifactPort } from '../runtime/private-cas'
import type { StoredGraph } from '../runtime/supervise/graph-registry'
import type { SupervisorView, TopSnapshot } from './top-types'

export interface TopGraphRoute {
  id: string
  from: string
  to: string
  sources: string[]
}

export interface TopCheckFile {
  readonly path: string
  readonly artifact: { readonly sha256: string; readonly byteLength: number }
  readonly artifactId?: string
}

export interface TopGraphCheck {
  nodeId: string
  status: string
  reason?: string
  pass?: boolean
  exitCode?: number | null
  json?: unknown
  tail?: string
  truncated?: boolean
  outputs?: { files: TopCheckFile[]; status: string; missing: unknown[] }
}

// Keep the read capability private, scoped to the exact evidence of a current supervisor.
// Neither paths supplied over HTTP nor arbitrary hashes can address objects in the store.
const openFile = new WeakMap<TopCheckFile, () => Promise<Uint8Array>>()

export async function readTopFile(snapshots: Iterable<TopSnapshot>, id: string) {
  for (const snapshot of snapshots) {
    for (const run of snapshot.supervisors) {
      for (const check of run.checks ?? []) {
        const file = check.outputs?.files.find((item) => item.artifactId === id)
        if (file) return openFile.get(file)?.()
      }
    }
  }
}

function outputsOf(run: SupervisorView, value: unknown): TopGraphCheck['outputs'] {
  if (!isRecord(value) || !Array.isArray(value.files)) return
  const files: TopCheckFile[] = []
  for (const entry of value.files) {
    if (!isRecord(entry) || typeof entry.path !== 'string') continue
    const parsed = agentCandidateArtifactRefSchema.safeParse(entry.artifact)
    if (!parsed.success) continue
    const ref = parsed.data
    const { locator, sha256, byteLength } = ref
    const local =
      locator.kind === 'private-cas' && locator.namespace === run.id && locator.digest === sha256
    const file = {
      path: String(defaultRedactor(entry.path)),
      artifact: { sha256, byteLength },
      ...(local
        ? {
            artifactId: createHash('sha256').update(`${run.id}:${sha256}`).digest('hex'),
          }
        : {}),
    }
    if (local)
      openFile.set(file, () =>
        createPrivateCasArtifactPort(join(run.stateDir, 'artifacts'), run.id).read(ref),
      )
    files.push(file)
  }
  return {
    status:
      value.status === 'retained' &&
      files.length === value.files.length &&
      Array.isArray(value.missing) &&
      value.missing.length === 0
        ? 'retained'
        : 'incomplete',
    files,
    missing: Array.isArray(value.missing) ? value.missing.map((item) => defaultRedactor(item)) : [],
  }
}

/** Only committed check outputs are shown here. Agent messages retain their own selective reader. */
export async function topGraphChecks(run: SupervisorView): Promise<TopGraphCheck[]> {
  const store = new FileResultBlobStore(join(run.stateDir, 'blobs'))
  const result: TopGraphCheck[] = []
  for (const worker of run.workers) {
    if (worker.runtime !== 'graph-check' || !worker.outRef) continue
    const identity = { nodeId: worker.id, status: worker.status }
    const value = await store.get(worker.outRef).catch(() => undefined)
    if (!isRecord(value) || typeof value.pass !== 'boolean') {
      result.push({
        ...identity,
        reason: 'The recorded output is missing or could not be verified.',
      })
      continue
    }
    const output = typeof value.output === 'string' ? String(defaultRedactor(value.output)) : ''
    result.push({
      ...identity,
      pass: value.pass,
      exitCode: typeof value.exitCode === 'number' ? value.exitCode : null,
      ...(value.json === undefined ? {} : { json: defaultRedactor(value.json) }),
      tail: output.slice(-8192),
      truncated: output.length > 8192,
      ...(value.outputs === undefined ? {} : { outputs: outputsOf(run, value.outputs) }),
    })
  }
  return result
}

// Runtime writes a join's logical sources as a single name. Recover their
// declared order from the executed graph, never by splitting a worker's label.
function declaredBranches(graph?: StoredGraph) {
  const forks = new Map<string, readonly string[]>()
  const joins = new Map<string, readonly string[]>()
  for (const edge of graph?.edges ?? []) {
    if (!('kind' in edge) || edge.kind !== 'routes') continue
    const name = typeof edge.from === 'string' ? edge.from : edge.from.join('+')
    // Legacy journals identify fork siblings only by their ordered deliveries.
    if (Array.isArray(edge.to)) {
      const key = JSON.stringify([name, edge.to[0]])
      forks.set(key, forks.has(key) ? [] : edge.to)
    }
    if (typeof edge.from === 'string') continue
    // A join member can only leave through its one join. A second definition
    // with the same spelling, or a literal node of that name, is ambiguous.
    joins.set(name, joins.has(name) ? [] : edge.from)
  }
  for (const node of graph?.nodes ?? []) {
    if (joins.has(node.id)) joins.set(node.id, [])
  }
  return { joins, forks }
}

interface RouteScope {
  latest: Map<string, string>
  delivered: Set<string>
  entering: boolean
}
interface LegacyFork {
  from: string
  targets: readonly string[]
  next: number
  sources: string[]
}

/** A route is a delivery to a real worker, independent of who supervised it. */
export function projectTopGraphRoutes(forest: SpawnForest, graph?: StoredGraph): TopGraphRoute[] {
  const { joins, forks } = declaredBranches(graph)
  const routes = new Map<string, TopGraphRoute>()
  for (const tree of forest.trees) {
    const labels = new Map(tree.view.nodes.map(({ id, label }) => [id, label]))
    // A manager may run another graph in the same journal. Only a delivered
    // worker's own settlement can make it the next source in that graph.
    const scopes = new Map<string | undefined, RouteScope>()
    let fork: LegacyFork | undefined
    const settled = new Set<string>()
    for (const event of tree.events) {
      if (event.kind === 'settled') {
        fork = undefined
        settled.add(event.id)
        continue
      }
      if (
        event.kind !== 'edge' ||
        (event.edge.kind !== 'routes' &&
          !(event.edge.kind === 'analyzes' && event.edge.sourceWorkers)) ||
        event.outcome !== 'delivered' ||
        event.gate
      )
        continue
      const { id, graph: owner, edge } = event
      const { from, to } = edge
      const entry = from === 'entry'
      let scope = scopes.get(owner)
      // Several distinct entry workers may start together. A repeat or a
      // return to entry begins a new invocation, with no prior attempts.
      if (!scope || (entry && (!scope.entering || scope.latest.has(to)))) {
        scope = { latest: new Map(), delivered: new Set(), entering: true }
        scopes.set(owner, scope)
      }
      const { latest, delivered } = scope
      scope.entering = entry
      if (labels.get(id) !== to || id === tree.ownerNodeId) {
        fork = undefined
        latest.delete(to)
        continue
      }
      const legacy = tree.root === forest.root && owner === undefined && !edge.sourceWorkers
      const join = legacy ? joins.get(from) : undefined
      const names = entry ? [] : (join ?? [from])
      // A fork can retry its own source before dispatching the next sibling.
      // Both consume the same settled inputs, even after the new attempt starts.
      const siblings: LegacyFork | undefined =
        legacy && fork?.from === from && fork.targets[fork.next] === to ? fork : undefined
      const sources =
        edge.sourceWorkers ?? siblings?.sources ?? names.map((name) => latest.get(name))
      const verified =
        Array.isArray(sources) &&
        sources.every(
          (source): source is string =>
            typeof source === 'string' && delivered.has(source) && settled.has(source),
        ) &&
        sources.map((source) => labels.get(source)).join('+') === from
      const inputs = verified ? [...sources] : []
      const targets: readonly string[] | undefined =
        legacy && verified
          ? (siblings?.targets ?? forks.get(JSON.stringify([from, to])))
          : undefined
      const next: number = (siblings?.next ?? 0) + 1
      fork = targets && targets.length > next ? { from, targets, next, sources: inputs } : undefined
      latest.set(to, id)
      delivered.add(id)
      // Recovery walks the same committed workers again before starting new
      // work. Rebuild its source scope, but display each actual attempt once.
      const prior = routes.get(id)
      if (!prior || (verified && !prior.sources.length && prior.from === from && prior.to === to))
        routes.set(id, { id, from, to, sources: inputs })
    }
  }
  return [...routes.values()]
}
