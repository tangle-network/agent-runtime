import { mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import {
  type AgentProfile,
  agentProfileSchema,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type { z } from 'zod'
import { ValidationError } from '../../errors'
import { assertJsonData } from '../../json-data'
import type { AnalystRegistry } from '../../mcp/tools/coordination-analysts'
import type { RouteWhen } from '../../mcp/tools/coordination-route-contracts'
import { harnessResumesConversation, resumingHarnesses } from '../harness-role'
import type { AgentGraph, GraphEdge, GraphTopology } from './graph'
import { expandGraphMacros } from './graph-file-macros'
import {
  type graphFileNeedSchema,
  type graphFileNodeSchema,
  graphFileSchema,
  graphFileSubgraphSchema,
} from './graph-file-schema'
import { validateFlowGraph } from './graph-flow'
import {
  assertGraphTriggerBindings,
  bindGraphParameters,
  compileGraphParameters,
  type GraphTriggerBinding,
} from './graph-parameters'
import { graphDigest, type StoredGraph, type StoredGraphInput } from './graph-registry'
import { parseGraphYaml } from './graph-strings'
import { holdsCheckNode, validateGraphTopology } from './graph-topology'
import { assertExecutableAgentProfile, concreteProfileModel } from './model-policy'
import { kernelPromptRegistry, type PromptRegistry } from './prompt-registry'
import { bridgeProfileRefusal } from './supervise-profile-admission'

export type GraphFileSeat = NonNullable<AgentProfile['seats']>[number]
export type GraphFileNeed = z.infer<typeof graphFileNeedSchema>

/** A provider name in authored data needs an environment-owned canonical connection binding. */
export class GraphFileResolutionError extends Error {
  readonly code = 'CONNECTION_REQUIRED' as const
  readonly fixCommand = 'tangle graph run --help'

  constructor(
    readonly provider: string,
    readonly node: string,
  ) {
    super(`loadGraphFile: node ${node} needs an environment binding for provider ${provider}`)
    this.name = 'GraphFileResolutionError'
  }
}

export interface LoadGraphFileOptions {
  /** Exact authored bytes. The file argument still names the format and default working directory. */
  readonly source?: string
  readonly cwd?: string
  readonly signal?: AbortSignal
  readonly params?: Readonly<Record<string, unknown>>
  readonly trigger?: Readonly<Record<string, unknown>>
  /** Concrete Bridge inventory defaults, in preference order. No authentication is performed here. */
  readonly seats?: readonly GraphFileSeat[]
  /** One CLI override for every agent node, at any depth (a maps item graph's nodes included),
   *  ahead of per-node options and authored seats. */
  readonly seat?: string
  /** Per-node overrides, keyed by a node id at any depth or by the id a replicated node was
   *  written with (`prover` for `prover-1` to `prover-N`). An exact id wins over its group. */
  readonly nodeSeats?: Readonly<Record<string, string | readonly string[]>>
  /** Bridge-owned syntax, model and login resolution. Undefined marks an unavailable candidate;
   *  errors propagate unchanged. The loader does not parse aliases or reasoning effort. */
  readonly resolveSeat?: (
    seat: string | undefined,
    context: Pick<LoadGraphFileOptions, 'cwd' | 'signal'> & {
      readonly node: string
      readonly lastCandidate: boolean
    },
  ) => GraphFileSeat | undefined | Promise<GraphFileSeat | undefined>
  /** Environment-owned provider-name bindings; files never carry Hub credentials. */
  readonly needs?: Readonly<Record<string, NonNullable<AgentProfile['connections']>[number]>>
  /** Optional host resolution for providers without an own static binding. Calls may overlap;
   * the host owns coalescing, authentication and cancellation; errors propagate unchanged. */
  readonly resolveNeed?: (
    provider: string,
    context: Pick<LoadGraphFileOptions, 'cwd' | 'signal'> & {
      readonly node: string
      readonly account?: string
    },
  ) =>
    | NonNullable<AgentProfile['connections']>[number]
    | undefined
    | Promise<NonNullable<AgentProfile['connections']>[number] | undefined>
  readonly registry?: PromptRegistry
  readonly analysts?: AnalystRegistry
}

export interface LoadedGraphFile {
  readonly graph: StoredGraph
  readonly params: Readonly<Record<string, unknown>>
  /** Deployment metadata is preserved separately and never contributes to the graph digest. */
  readonly on?: unknown
}

function refuse(message: string): never {
  throw new ValidationError(`loadGraphFile: ${message}`)
}

function bindParameters(
  raw: Record<string, unknown>,
  supplied: LoadGraphFileOptions['params'],
): Record<string, unknown> {
  const definitions = graphFileSchema.shape.params.parse(raw.params) ?? {}
  for (const key of Object.keys(supplied ?? {})) {
    if (!Object.hasOwn(definitions, key)) refuse(`unknown parameter ${key}`)
  }
  return Object.fromEntries(
    Object.entries(definitions).map(([key, definition]) => {
      let value = supplied && Object.hasOwn(supplied, key) ? supplied[key] : definition.default
      if (value === undefined) refuse(`missing parameter ${key}`)
      const type = definition.type
      // CLI --param values are strings; declarations alone authorize conversion.
      if (typeof value === 'string' && type && type !== 'string') {
        try {
          value = JSON.parse(value)
        } catch {
          refuse(`parameter ${key} must be ${type}`)
        }
      }
      if (type) {
        const valid =
          type === 'integer'
            ? Number.isSafeInteger(value)
            : type === 'null'
              ? value === null
              : type === 'array'
                ? Array.isArray(value)
                : type === 'object'
                  ? value !== null && typeof value === 'object' && !Array.isArray(value)
                  : typeof value === type
        if (!valid) refuse(`parameter ${key} must be ${type}`)
      }
      assertJsonData(value, 'loadGraphFile')
      return [key, value]
    }),
  )
}

/** The seat a host override names for a node: the loader's `seat`, then `nodeSeats` by the
 *  node's own id, then by the id its replicas were written with. */
function seatOverride(
  options: LoadGraphFileOptions,
  id: string,
  group: string | undefined,
): string | readonly string[] | undefined {
  return (
    options.seat ??
    options.nodeSeats?.[id] ??
    (group === undefined ? undefined : options.nodeSeats?.[group])
  )
}

async function expandProfile(
  node: {
    id: string
    profile?: Record<string, unknown>
    seat?: string | string[]
    needs?: GraphFileNeed[]
  },
  options: LoadGraphFileOptions,
  group?: string,
): Promise<AgentProfile> {
  if (node.id === 'params' || node.id === 'trigger') refuse(`reserved node id ${node.id}`)
  const authored = seatOverride(options, node.id, group) ?? node.seat
  const resolveSeat = options.resolveSeat
  const context = { node: node.id, cwd: options.cwd, signal: options.signal }
  let selected: AgentProfile | undefined
  let incompatible: string | undefined
  function select(seat: GraphFileSeat): boolean {
    const profile: Record<string, unknown> = {
      ...node.profile,
      name: node.id,
      harness: seat.harness,
      model: {
        ...(node.profile?.model as object | undefined),
        provider: seat.provider,
        default: seat.model,
        ...(seat.reasoningEffort === undefined ? {} : { reasoningEffort: seat.reasoningEffort }),
      },
    }
    delete profile.seats
    const parsed = agentProfileSchema.safeParse(profile)
    if (!parsed.success) refuse(`node ${node.id} has an invalid profile: ${parsed.error.message}`)
    incompatible = bridgeProfileRefusal(parsed.data)
    if (incompatible) return false
    selected = parsed.data
    return true
  }

  if (authored !== undefined) {
    if (!resolveSeat)
      refuse(
        `node ${node.id} has unresolved seat shorthand; supply resolveSeat from Bridge login inventory or a canonical profile`,
      )
    const candidates = typeof authored === 'string' ? [authored] : authored
    if (!candidates.length) refuse(`node ${node.id} has an empty seat preference list`)
    for (const [index, candidate] of candidates.entries()) {
      const seat = await resolveSeat(candidate, {
        ...context,
        lastCandidate: index === candidates.length - 1,
      })
      if (seat && select(seat)) break
    }
    if (!selected)
      refuse(
        incompatible
          ? `node ${node.id}: ${incompatible}`
          : `node ${node.id} has no available Bridge seat; sign in through Bridge or choose another seat`,
      )
  } else if (Array.isArray(node.profile?.seats)) {
    const parsed = agentProfileSchema.safeParse({ ...node.profile, name: node.id })
    if (!parsed.success) refuse(`node ${node.id} has an invalid profile: ${parsed.error.message}`)
  } else if (
    !node.profile?.harness ||
    !concreteProfileModel(node.profile as AgentProfile) ||
    !(node.profile.model as AgentProfile['model'])?.provider
  ) {
    if (options.seats?.length) options.seats.some(select)
    else {
      const seat = await resolveSeat?.(undefined, { ...context, lastCandidate: true })
      if (seat) select(seat)
    }
    if (!selected)
      refuse(
        incompatible
          ? `node ${node.id}: ${incompatible}`
          : `node ${node.id} needs a canonical profile or resolveSeat from Bridge login inventory`,
      )
  }
  // A repeated need is one need: resolve it once, before any host I/O such as an OAuth grant.
  const connections = await Promise.all(
    [
      ...new Map((node.needs ?? []).map((need) => [canonicalCandidateDigest(need), need])).values(),
    ].map(async (need) => {
      const { provider, account, capabilities, alias } =
        typeof need === 'string'
          ? { provider: need, account: undefined, capabilities: undefined, alias: undefined }
          : need
      const key = account === undefined ? provider : `${provider}:${account}`
      const hasStatic = options.needs && Object.hasOwn(options.needs, key)
      const connection = hasStatic
        ? options.needs![key]!
        : await options.resolveNeed?.(provider, {
            ...context,
            ...(account === undefined ? {} : { account }),
          })
      if (connection === undefined) {
        if (hasStatic) refuse(`node ${node.id} has an invalid static binding for ${provider}`)
        throw new GraphFileResolutionError(provider, node.id)
      }
      if (capabilities === undefined) return connection
      const grant = agentProfileSchema.parse({ name: node.id, connections: [connection] })
        .connections![0]!
      if (
        !grant.capabilities.includes('*') &&
        capabilities.some((capability) => !grant.capabilities.includes(capability))
      )
        refuse(`node ${node.id} asks for capabilities outside the host binding for ${provider}`)
      return {
        ...grant,
        capabilities: [...new Set(capabilities)],
        ...(alias === undefined ? {} : { alias }),
      }
    }),
  )
  const profile: Record<string, unknown> = { ...(selected ?? node.profile), name: node.id }
  if (node.needs && (connections.length > 0 || node.profile?.connections !== undefined)) {
    // An exact duplicate reference, authored or resolved, collapses; distinct aliases, capabilities
    // and conflicting explicit aliases stay for the profile schema and the Hub resolver to judge.
    const seen = new Set<string>()
    profile.connections = [
      ...((node.profile?.connections as unknown[] | undefined) ?? []),
      ...connections,
    ].filter((connection) => {
      // Anything that is not a canonical document stays, for the profile schema to refuse.
      let key: string
      try {
        key = canonicalCandidateDigest(connection)
      } catch {
        return true
      }
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }
  const parsed = agentProfileSchema.safeParse(profile)
  if (!parsed.success) refuse(`node ${node.id} has an invalid profile: ${parsed.error.message}`)
  assertExecutableAgentProfile(parsed.data, `loadGraphFile node ${node.id}`)
  return parsed.data
}

type GraphFileNode = z.infer<typeof graphFileNodeSchema>

/** How a file's nodes resolve: the loader options, and the id each replica was written with. */
interface Materialization {
  readonly options: LoadGraphFileOptions
  readonly groups: ReadonlyMap<string, string>
}

/**
 * One authored node as stored data. A check node becomes `{ id, profile: { name: id }, check }`.
 * A top-level agent node always resolves its profile and seat. A node of a maps item graph is kept
 * as authored when it already names a harness and a model and no host override names it, so a
 * file that wrote canonical nested profiles keeps its digest; one that uses `seat`, `needs`, an
 * incomplete profile or a loader `seat`/`nodeSeats` override resolves as a top-level node does.
 */
async function materializeNode(
  node: GraphFileNode,
  { options, groups }: Materialization,
  nested: boolean,
): Promise<StoredGraphInput['nodes'][number]> {
  if (node.id === 'params' || node.id === 'trigger' || node.id === 'replica')
    refuse(`reserved node id ${node.id}`)
  if (nested && node.derive !== undefined)
    refuse(`node ${node.id} of a maps item graph declares derive; only the graph's own nodes do`)
  const derive = node.derive === undefined ? {} : { derive: node.derive }
  if (node.check !== undefined) {
    if (node.profile || node.seat || node.needs || node.budget)
      refuse(`check node ${node.id} runs a command and takes no profile, seat, needs or budget`)
    return { id: node.id, profile: { name: node.id }, check: node.check, ...derive }
  }
  const budget = { ...(node.budget === undefined ? {} : { budget: node.budget }), ...derive }
  const group = groups.get(node.id)
  if (
    nested &&
    seatOverride(options, node.id, group) === undefined &&
    node.seat === undefined &&
    node.needs === undefined &&
    node.profile?.harness !== undefined &&
    node.profile.model !== undefined
  )
    return { id: node.id, profile: node.profile as AgentProfile, ...budget }
  return { id: node.id, profile: await expandProfile(node, options, group), ...budget }
}

const itemGraphKeys: ReadonlyArray<string> = ['nodes', 'edges', 'entry', 'perWorker']

/**
 * The edges as stored data. The graph a maps edge runs per item is authored like the file itself,
 * so its nodes are materialized the same way, at any depth; a bare entry id takes the item
 * (`{ item: true }`), which is what an item graph's entry is for.
 */
async function materializeEdges(
  edges: ReadonlyArray<Record<string, unknown>>,
  materialization: Materialization,
  where: string,
): Promise<GraphEdge[]> {
  return Promise.all(
    edges.map(async (edge, index) => {
      const graph = edge.graph
      // A graph with a key no topology has is refused by the topology's own validator, by name.
      if (
        edge.kind !== 'maps' ||
        graph === null ||
        typeof graph !== 'object' ||
        Object.keys(graph).some((key) => !itemGraphKeys.includes(key))
      )
        return edge as unknown as GraphEdge
      const at = `${where}[${index}].graph`
      const parsed = graphFileSubgraphSchema.safeParse(graph)
      if (!parsed.success) refuse(`${at} is not a graph: ${parsed.error.message}`)
      const item: GraphTopology = {
        nodes: await Promise.all(
          parsed.data.nodes.map((node) => materializeNode(node, materialization, true)),
        ),
        edges: await materializeEdges(parsed.data.edges, materialization, `${at}.edges`),
        ...(parsed.data.entry === undefined
          ? {}
          : {
              entry: parsed.data.entry.map((entry) =>
                typeof entry === 'string' ? { node: entry, task: { item: true } } : entry,
              ),
            }),
        ...(parsed.data.perWorker === undefined
          ? {}
          : { perWorker: parsed.data.perWorker as NonNullable<GraphTopology['perWorker']> }),
      }
      return { ...edge, graph: item } as unknown as GraphEdge
    }),
  )
}

/**
 * A `continuity: 'resume'` edge continues its target's earlier harness conversation, so every
 * harness the target may run on must keep one. Refusing here, before any node runs, is what keeps a
 * resumed node from starting a new conversation partway through a run (#2755).
 */
function refuseUnresumableEdges(graph: Pick<StoredGraphInput, 'nodes' | 'edges'>): void {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  for (const edge of graph.edges as ReadonlyArray<{
    kind?: unknown
    from?: unknown
    to?: unknown
    continuity?: unknown
  }>) {
    if (edge.continuity !== 'resume') continue
    const targets = typeof edge.to === 'string' ? [edge.to] : Array.isArray(edge.to) ? edge.to : []
    for (const id of targets) {
      const node = typeof id === 'string' ? nodes.get(id) : undefined
      if (node === undefined || node.check !== undefined) continue
      const harnesses = Array.isArray(node.profile.seats)
        ? node.profile.seats.map((seat) => seat.harness)
        : [node.profile.harness]
      const cannot = [...new Set(harnesses)].filter(
        (harness) => harness !== undefined && !harnessResumesConversation(harness),
      )
      if (cannot.length === 0) continue
      const from = Array.isArray(edge.from) ? edge.from.join(', ') : String(edge.from)
      const starts = cannot.length === 1 ? 'starts' : 'start'
      refuse(
        `the ${String(edge.kind)} edge from ${from} resumes ${id}, but ${cannot.join(' and ')} ` +
          `${starts} every turn in a new conversation; give ${id} a seat on ` +
          `${resumingHarnesses.join(', ')}, or route it with continuity: fresh`,
      )
    }
  }
}

/** Compile canonical YAML/JSON to content-addressed graph data. Host resolvers may perform I/O. */
export async function loadGraphFile(
  file: string,
  options: LoadGraphFileOptions = {},
): Promise<LoadedGraphFile> {
  const format = extname(file).toLowerCase()
  if (!['.yaml', '.yml', '.json'].includes(format)) refuse('file must be YAML or JSON')
  const text = options.source ?? (await readFile(file, 'utf8'))
  const document = parseGraphYaml(text, 'loadGraphFile')
  const raw: unknown = format === '.json' ? JSON.parse(text) : document.toJS({ maxAliasCount: 100 })
  assertJsonData(raw, 'loadGraphFile')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('definition must be an object')
  const source = raw as Record<string, unknown>
  const params = bindParameters(source, options.params)
  const { params: _definitions, on, ...declared } = source
  // Named subgraphs, call vertices and replicas become plain nodes and edges first, so every
  // step below, the digest included, reads one ordinary graph.
  const { graph: authored, replicaGroups } = expandGraphMacros(declared, params)
  const bindings = { params, trigger: options.trigger }
  const bindingOptions = options.trigger === undefined ? { defer: ['trigger'] as const } : {}
  const compiled = compileGraphParameters(authored, bindings, bindingOptions)
  const bound = graphFileSchema.parse(compiled.value)
  if (bound.entry && bound.continuation) refuse('continuation with entry has no root manager')
  const boundOn = on === undefined ? undefined : bindGraphParameters(on, bindings, bindingOptions)
  if (bound.check && bound.deliverable) refuse('use check or deliverable, not both')
  let deliverable: StoredGraphInput['deliverable'] | undefined = bound.deliverable
  if (bound.check) {
    if ('command' in bound.check) {
      deliverable = {
        ...((bound.check.describe ?? bound.describe) === undefined
          ? {}
          : { describe: bound.check.describe ?? bound.describe }),
        checkRef: 'command',
        command: bound.check.command,
      }
    } else {
      const { describe, ...condition } =
        'describe' in bound.check ? bound.check : { ...bound.check, describe: undefined }
      deliverable = {
        ...((describe ?? bound.describe) === undefined
          ? {}
          : { describe: describe ?? bound.describe }),
        checkRef: 'route',
        when: condition as RouteWhen,
      }
    }
  }
  if (!deliverable) refuse('check or deliverable is required')
  if (deliverable.checkRef === 'route' && !deliverable.when)
    refuse('route deliverable requires when')
  if (deliverable.checkRef === 'command' && !deliverable.command)
    refuse('command deliverable requires command')
  const resolution = {
    options: { ...options, cwd: options.cwd ?? dirname(file) },
    groups: replicaGroups,
  }
  const nodes = await Promise.all(
    bound.nodes.map((node) => materializeNode(node, resolution, false)),
  )
  const edges = await materializeEdges(bound.edges, resolution, 'edges')
  const nodeIds = new Set(nodes.map((node) => node.id))
  // A seat override may name an agent node at any depth, or the id a replicated node was written
  // with; anything else is a mistake in the override.
  const agentIds = new Set<string>()
  const collect = (topology: GraphTopology): void => {
    for (const node of topology.nodes) {
      if (node.check !== undefined) continue
      agentIds.add(node.id)
      const group = replicaGroups.get(node.id)
      if (group !== undefined) agentIds.add(group)
    }
    for (const edge of topology.edges) if (edge.kind === 'maps' && edge.graph) collect(edge.graph)
  }
  collect({ nodes, edges })
  for (const id of Object.keys(options.nodeSeats ?? {})) {
    if (!agentIds.has(id)) refuse(`seat override references unknown node ${id}`)
  }
  if (nodes.some((node) => node.check) && !bound.entry)
    refuse('check nodes run only in a flow graph (one with entry)')
  if (deliverable.checkRef === 'command' && holdsCheckNode({ nodes, edges }))
    refuse('a command check judges the run only; use a route check beside check nodes')
  if (bound.peerMail !== undefined && bound.entry)
    refuse(
      'peerMail needs a root node — mail is served by a harness-driven root, and a flow graph ' +
        '(one with entry) has none; give the team a root node and delegates edges',
    )
  if (deliverable.when) {
    for (const condition of 'all' in deliverable.when ? deliverable.when.all : [deliverable.when]) {
      if (condition.node !== undefined && !nodeIds.has(condition.node))
        refuse(`check references unknown node ${condition.node}`)
    }
  }
  const topology: StoredGraphInput = {
    nodes,
    edges,
    budget: bound.budget,
    ...(bound.perWorker === undefined ? {} : { perWorker: bound.perWorker }),
    ...(bound.peerMail === undefined ? {} : { peerMail: bound.peerMail }),
    deliverable,
    ...(bound.entry
      ? {
          entry: bound.entry.map((entry) =>
            typeof entry === 'string' ? { node: entry, task: {} } : entry,
          ),
        }
      : {}),
    ...(bound.gates ? { gates: bound.gates as AgentGraph['gates'] } : {}),
    ...(bound.workspace ? { workspace: bound.workspace } : {}),
    ...(bound.continuation ? { continuation: bound.continuation } : {}),
  }
  // Lower provenance alongside the authoring envelope: only these authored slots may bind later.
  const triggerBindings = compiled.triggerBindings.flatMap((slot): GraphTriggerBinding[] => {
    const [top, index, field, ...tail] = slot.path
    if (top === 'nodes') {
      if (field === 'check') refuse('trigger slots in a check node command are not shell data')
      if (field === 'budget') return [slot]
      if (field === 'id') return [slot, { ...slot, path: ['nodes', index!, 'profile', 'name'] }]
      if (field === 'profile') {
        if (tail[0] === 'name') return [] // Profile names come from node IDs, never this field.
        // Seat materialization owns these identity fields and can replace authored values.
        if (
          tail[0] === 'harness' ||
          (tail[0] === 'model' &&
            ['provider', 'default', 'reasoningEffort'].includes(String(tail[1])))
        ) {
          let before: unknown = bound.nodes[index as number]!.profile
          let after: unknown = nodes[index as number]!.profile
          for (const key of tail) {
            before = (before as Record<string | number, unknown> | undefined)?.[key]
            after = (after as Record<string | number, unknown> | undefined)?.[key]
          }
          if (before !== after) return []
        }
        return [slot]
      }
      refuse(
        'trigger slots in seat/needs must be supplied to loadGraphFile before profile resolution',
      )
    }
    if (top === 'check') {
      if (index === 'describe') return [{ ...slot, path: ['deliverable', 'describe'] }]
      return [
        {
          ...slot,
          path: [
            'deliverable',
            index === 'command' ? 'command' : 'when',
            ...(index === 'command' ? slot.path.slice(2) : slot.path.slice(1)),
          ],
        },
      ]
    }
    if (top === 'describe')
      return bound.check?.describe !== undefined || bound.deliverable
        ? []
        : [{ ...slot, path: ['deliverable', 'describe'] }]
    if (top === 'entry' && slot.path.length === 2)
      return [{ ...slot, path: ['entry', index!, 'node'] }]
    if (top === 'edges') {
      // A node of a maps item graph: its command and its seat are bound as a top-level node's are.
      const nested = slot.path.lastIndexOf('nodes')
      const nestedField = nested === -1 ? undefined : slot.path[nested + 2]
      if (nestedField === 'check')
        refuse('trigger slots in a check node command are not shell data')
      if (nestedField === 'seat' || nestedField === 'needs')
        refuse(
          'trigger slots in seat/needs must be supplied to loadGraphFile before profile resolution',
        )
    }
    return [
      'edges',
      'budget',
      'perWorker',
      'peerMail',
      'gates',
      'entry',
      'deliverable',
      'continuation',
    ].includes(String(top))
      ? [slot]
      : []
  })
  assertGraphTriggerBindings(topology, triggerBindings)
  const content: StoredGraphInput = { ...topology, triggerBindings }
  const registry = options.registry ?? kernelPromptRegistry()
  if (content.entry) validateFlowGraph(content, registry, options.analysts)
  else validateGraphTopology(content.nodes, content.edges, registry, options.analysts)
  refuseUnresumableEdges(content)
  const digest = graphDigest(content)
  if (bound.digest !== undefined && bound.digest !== digest)
    refuse('supplied digest does not match the materialized graph')
  return {
    graph: { ...content, digest } as StoredGraph,
    params,
    ...(boundOn === undefined ? {} : { on: boundOn }),
  }
}

/**
 * The directory a graph run's nodes work in. `workspace: cwd` (the default) is `cwd`. `workspace:
 * fresh` is a new empty directory the run owns, `<root>/<runId>` (default root
 * `~/.tangle/workspaces`); a resumed run with the same id reuses it. The host passes the result as
 * the backend's working directory, where agent and check nodes both run.
 */
export async function graphWorkspace(
  graph: Pick<AgentGraph, 'workspace'>,
  options: { readonly cwd: string; readonly runId: string; readonly root?: string },
): Promise<string> {
  if ((graph.workspace ?? 'cwd') === 'cwd') return options.cwd
  if (!/^(?!\.\.?$)[A-Za-z0-9._-]+$/.test(options.runId))
    throw new ValidationError(
      `graphWorkspace: run id ${JSON.stringify(options.runId)} is not a directory name`,
    )
  const directory = join(options.root ?? join(homedir(), '.tangle', 'workspaces'), options.runId)
  await mkdir(directory, { recursive: true })
  return directory
}
