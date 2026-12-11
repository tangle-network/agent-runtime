/**
 * The macros of a stored graph file. A file may say things that are not nodes and edges:
 *
 * - `profileWhen`: additional profile fields enabled by boolean parameters;
 * - `graphs`: named subgraphs, written once and used by reference;
 * - `call`: a vertex that stands for one named subgraph, inlined where it is called;
 * - `replicas`: a node that stands for N copies of itself, N bound from a parameter.
 *
 * This module replaces them with plain nodes and edges before the file's parameters are
 * compiled, so everything after it (the schema, the validators, the digest, the run) sees one
 * ordinary graph. The expansion is a pure function of the file and its parameters: the digest
 * covers every node a reference or a replica count produced, and a replay expands the same graph.
 */

import { isRecord } from '@tangle-network/agent-core'
import { ValidationError } from '../../errors'
import { assertJsonData } from '../../json-data'
import { graphFileReplicasSchema, graphFileSubgraphSchema } from './graph-file-schema'
import { bindGraphParameters, compileGraphParameters } from './graph-parameters'

type Raw = Record<string, unknown>

/** What one macro vertex stands for in the edges, entries and conditions that name it. */
interface Expansion {
  /** The nodes an edge into the vertex starts. */
  readonly targets: ReadonlyArray<string>
  /** The nodes an edge out of the vertex waits for, and the nodes its evidence carries. */
  readonly sources: ReadonlyArray<string>
  /** How a refusal names the vertex. */
  readonly what: string
  /** A call vertex: an edge that needs one plain node cannot name it. */
  readonly call?: boolean
}

interface Context {
  readonly graphs: ReadonlyMap<string, Raw>
  readonly params: Readonly<Record<string, unknown>>
  /** Each replica's id, mapped to the id its node was written with, at any depth. */
  readonly groups: Map<string, string>
  /** The named graphs being expanded, outermost first: a graph that reaches itself is refused. */
  readonly stack: ReadonlyArray<string>
  /** Where this topology sits in the file, for refusals. */
  readonly where: string
  readonly bindParameters: boolean
}

function refuse(message: string): never {
  throw new ValidationError(`loadGraphFile: ${message}`)
}

/** A file with its macros expanded. */
export interface ExpandedGraphFile {
  /** The authored document as plain nodes and edges: no `graphs`, `call` or `replicas`. */
  readonly graph: Raw
  /** Each replica's id mapped to the id its node was written with (`prover-2` to `prover`), at
   *  any depth; inside a called graph both carry the vertex id (`first.prover-2`). */
  readonly replicaGroups: ReadonlyMap<string, string>
}

const namedGraphKeys: ReadonlyArray<string> = ['describe', 'nodes', 'edges', 'entry', 'perWorker']

function graphCatalog(named: unknown): ReadonlyMap<string, Raw> {
  const graphs = new Map<string, Raw>()
  if (named !== undefined) {
    if (!isRecord(named)) refuse('graphs must be an object of named subgraphs')
    for (const [name, graph] of Object.entries(named)) {
      if (!isRecord(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
        refuse(`graphs.${name} must be a subgraph { nodes, edges, entry?, perWorker? }`)
      }
      // A key no subgraph has would be dropped where the graph is used; refuse it by name.
      const unknown = Object.keys(graph).filter((key) => !namedGraphKeys.includes(key))
      if (unknown.length > 0) {
        refuse(
          `graphs.${name} carries ${unknown.join(', ')}; a named graph is ` +
            '{ describe?, nodes, edges, entry?, perWorker? }',
        )
      }
      graphs.set(name, graph)
    }
  }
  return graphs
}

/** Resolve named graphs and calls for policies checking topology before Runtime binds parameters.
 * Each replicated node has one symbolic copy, and parameter/trigger slots keep their authored
 * text. Use `loadGraphFile` to validate and compile the executable graph for a task. */
export function projectAuthoredGraphTopology(
  declared: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  assertJsonData(declared, 'projectAuthoredGraphTopology')
  const { graphs: named, ...root } = declared
  return expandTopology(root, {
    graphs: graphCatalog(named),
    params: {},
    groups: new Map(),
    stack: [],
    where: 'graph',
    bindParameters: false,
  })
}

/**
 * Expand a file's `graphs`, `call` vertices and `replicas` into plain nodes and edges. `declared`
 * is the authored document without `params` and `on`; the result has no `graphs` key, no `call`
 * and no `replicas`, and every other slot (`${params.x}`, `${trigger.x}`) is exactly as authored.
 */
export function expandGraphMacros(
  declared: Readonly<Raw>,
  params: Readonly<Raw>,
): ExpandedGraphFile {
  const { graphs: named, ...root } = declared
  const graphs = graphCatalog(named)
  const groups = new Map<string, string>()
  const context = { graphs, params, groups, stack: [], where: 'graph', bindParameters: true }
  const graph = expandTopology(root, context)
  // Every named graph is checked as a subgraph once its parameters are bound, used or not, so a
  // mistake in one is found when the file loads and not when an edge first names it.
  for (const name of graphs.keys()) {
    const scratch = {
      ...context,
      groups: new Map<string, string>(),
      where: 'graphs',
    }
    const expanded = expandNamed(name, scratch, `graphs.${name}`)
    const bound = compileGraphParameters(expanded, { params }, { defer: ['trigger'] }).value
    const parsed = graphFileSubgraphSchema.safeParse(bound)
    if (!parsed.success) refuse(`graphs.${name} is not a subgraph: ${parsed.error.message}`)
  }
  return { graph, replicaGroups: groups }
}

/** One named subgraph, expanded. Its `describe` documents the file and is not part of a topology. */
function expandNamed(name: string, ctx: Context, where: string): Raw {
  const graph = ctx.graphs.get(name)
  if (graph === undefined) {
    const known = [...ctx.graphs.keys()]
    refuse(
      `${where} references graph ${JSON.stringify(name)}, which the file does not define ` +
        `(graphs: ${known.length > 0 ? known.join(', ') : 'none'})`,
    )
  }
  if (ctx.stack.includes(name)) {
    refuse(
      `${where} makes graph ${name} reach itself (${[...ctx.stack, name].join(' -> ')}); ` +
        'a subgraph cannot contain itself',
    )
  }
  const { describe: _describe, ...topology } = graph
  return expandTopology(topology, {
    ...ctx,
    stack: [...ctx.stack, name],
    where: `graphs.${name}`,
  })
}

/** Selection happens before interpolation so trigger paths, profile checks and the digest all
 * see the same fields. Only authored fields can be added. A flag never replaces a base grant. */
function expandProfileFields(node: unknown, ctx: Context): unknown {
  if (!isRecord(node) || node.profileWhen === undefined) return node
  const { profileWhen, ...base } = node
  const where = `${ctx.where} node ${String(node.id)} profileWhen`
  if (!isRecord(profileWhen) || !isRecord(base.profile) || base.call != null || base.check != null)
    refuse(`${where} needs an agent profile and a map of boolean parameter names to profile fields`)
  let profile = base.profile
  for (const [flag, fields] of Object.entries(profileWhen)) {
    if (!Object.hasOwn(ctx.params, flag) || typeof ctx.params[flag] !== 'boolean')
      refuse(`${where} needs a boolean parameter ${flag}`)
    if (!isRecord(fields)) refuse(`${where}.${flag} needs profile fields`)
    if (!ctx.params[flag]) continue
    for (const key of Object.keys(fields)) {
      if (Object.hasOwn(profile, key)) refuse(`${where}.${flag} would replace profile.${key}`)
    }
    profile = { ...profile, ...fields }
  }
  return { ...base, profile }
}

function expandTopology(topology: Raw, ctx: Context): Raw {
  // A malformed topology is left for the schema, which refuses it with the field named.
  if (!Array.isArray(topology.nodes) || !Array.isArray(topology.edges)) return topology
  // The graph a maps edge runs per item: written inline, or one named subgraph by reference.
  const frame: Frame = {
    nodes: ctx.bindParameters
      ? topology.nodes.map((node) => expandProfileFields(node, ctx))
      : topology.nodes,
    edges: topology.edges.map((edge, index) =>
      isRecord(edge) && edge.kind === 'maps' && edge.graph !== undefined
        ? {
            ...edge,
            graph: itemGraph(edge.graph, ctx, `${ctx.where}.edges[${index}].graph`),
          }
        : edge,
    ),
    entry: topology.entry,
    check: topology.check,
    deliverable: topology.deliverable,
  }
  const plain = expandCalls(ctx.bindParameters ? expandReplicas(frame, ctx) : frame, ctx)
  return {
    ...topology,
    nodes: plain.nodes,
    edges: plain.edges,
    ...(plain.entry === undefined ? {} : { entry: plain.entry }),
    ...(plain.check === undefined ? {} : { check: plain.check }),
    ...(plain.deliverable === undefined ? {} : { deliverable: plain.deliverable }),
  }
}

function itemGraph(value: unknown, ctx: Context, where: string): unknown {
  if (!isRecord(value)) return value
  if (value.ref === undefined) return expandTopology(value, { ...ctx, where })
  if (typeof value.ref !== 'string' || Object.keys(value).length !== 1) {
    refuse(`${where} must be a subgraph or { ref: <name of one of the file's graphs> } alone`)
  }
  return expandNamed(value.ref, ctx, where)
}

/** The parts of one topology a macro rewrites. `check` and `deliverable` exist at the root only. */
interface Frame {
  readonly nodes: ReadonlyArray<unknown>
  readonly edges: ReadonlyArray<unknown>
  readonly entry: unknown
  readonly check: unknown
  readonly deliverable: unknown
}

const entryNode = (item: unknown): unknown => (isRecord(item) ? item.node : item)

// ── Replicas ───────────────────────────────────────────────────────────────────

/** Bind one copy's `${replica.index}` and `${replica.count}`; every other slot stays as authored. */
function bindReplica<T>(value: T, index: number, count: number): T {
  return compileGraphParameters(
    value,
    { replica: { index, count } },
    { defer: ['params', 'trigger'] },
  ).value as T
}

function expandReplicas(frame: Frame, ctx: Context): Frame {
  const expansions = new Map<string, Expansion>()
  const nodes: unknown[] = []
  for (const [index, node] of frame.nodes.entries()) {
    if (!isRecord(node) || node.replicas === undefined) {
      nodes.push(node)
      continue
    }
    const where = `${ctx.where}.nodes[${index}]`
    const { replicas, ...template } = node
    const id = template.id
    if (typeof id !== 'string' || id.length === 0) refuse(`${where} with replicas needs an id`)
    const bound = bindGraphParameters(replicas, { params: ctx.params })
    const count = graphFileReplicasSchema.safeParse(bound)
    if (!count.success) {
      refuse(`${where}.replicas must be a positive integer, got ${JSON.stringify(bound)}`)
    }
    const ids = Array.from({ length: count.data }, (_, i) => `${id}-${i + 1}`)
    for (const [i, copy] of ids.entries()) {
      nodes.push({ ...bindReplica(template, i + 1, count.data), id: copy })
      ctx.groups.set(copy, id)
    }
    expansions.set(id, {
      targets: ids,
      sources: ids,
      what: `'${id}', which stands for ${count.data} replicas (${ids[0]} to ${ids.at(-1)})`,
    })
  }
  if (expansions.size === 0) return frame
  // An entry that names the node starts every copy, each with its own bound task.
  const entry = Array.isArray(frame.entry)
    ? frame.entry.flatMap((item): unknown[] => {
        const node = entryNode(item)
        const expansion = typeof node === 'string' ? expansions.get(node) : undefined
        if (expansion === undefined) return [item]
        return expansion.targets.map((target, i) =>
          isRecord(item)
            ? { ...bindReplica(item, i + 1, expansion.targets.length), node: target }
            : target,
        )
      })
    : frame.entry
  return { ...rewriteReferences(frame, expansions, ctx.where), nodes, entry }
}

// ── Call vertices ──────────────────────────────────────────────────────────────

function expandCalls(frame: Frame, ctx: Context): Frame {
  const expansions = new Map<string, Expansion>()
  const entries = new Map<string, ReadonlyArray<unknown>>()
  const nodes: unknown[] = []
  const inlined: unknown[] = []
  for (const [index, node] of frame.nodes.entries()) {
    if (!isRecord(node) || node.call === undefined) {
      nodes.push(node)
      continue
    }
    const where = `${ctx.where}.nodes[${index}]`
    const { id, call, replicas: _replicas, ...rest } = node
    if (typeof id !== 'string' || id.length === 0) refuse(`${where} with call needs an id`)
    if (typeof call !== 'string') refuse(`${where}.call must name one of the file's graphs`)
    if (Object.keys(rest).length > 0) {
      refuse(
        `call vertex ${id} carries ${Object.keys(rest).join(', ')} — a call vertex is ` +
          '{ id, call } (and replicas); its nodes are the called graph',
      )
    }
    if (!Array.isArray(frame.entry)) {
      refuse(`call vertex ${id} needs a flow graph (one with entry): a called graph is routed`)
    }
    const called = expandNamed(call, ctx, where)
    if (called.perWorker !== undefined) {
      refuse(
        `call vertex ${id}: graph ${call} sets perWorker, which belongs to a graph a maps edge ` +
          'runs per item; an inlined graph shares its caller, so give its nodes a budget',
      )
    }
    if (!Array.isArray(called.entry) || called.entry.length === 0) {
      refuse(`call vertex ${id}: graph ${call} has no entry — a called graph starts at its entry`)
    }
    const calledNodes = called.nodes as ReadonlyArray<unknown>
    const calledEdges = called.edges as ReadonlyArray<unknown>
    const prefixed = (inner: string): string => `${id}.${inner}`
    const renames = new Map<string, Expansion>()
    for (const inner of calledNodes) {
      if (!isRecord(inner) || typeof inner.id !== 'string') continue
      const renamed = prefixed(inner.id)
      renames.set(inner.id, { targets: [renamed], sources: [renamed], what: `'${inner.id}'` })
      nodes.push({ ...inner, id: renamed })
      const group = ctx.groups.get(inner.id)
      if (group !== undefined) ctx.groups.set(renamed, prefixed(group))
    }
    inlined.push(
      ...calledEdges.flatMap((edge, i) => rewriteEdge(edge, renames, `graphs.${call}.edges[${i}]`)),
    )
    const calledEntry = called.entry.map((item): unknown => {
      const inner = entryNode(item)
      if (typeof inner !== 'string') refuse(`graphs.${call}.entry must name nodes`)
      return isRecord(item) ? { ...item, node: prefixed(inner) } : prefixed(inner)
    })
    entries.set(id, calledEntry)
    expansions.set(id, {
      targets: [...new Set(calledEntry.map((item) => entryNode(item) as string))],
      sources: flowExits(calledNodes, calledEdges, called.entry).map(prefixed),
      what: `call vertex '${id}' (graph ${call})`,
      call: true,
    })
  }
  if (expansions.size === 0) return frame
  // An entry that names the vertex starts the called graph's entries: with the caller's task when
  // it gives one, with each entry's own task otherwise.
  const entry = (frame.entry as ReadonlyArray<unknown>).flatMap((item): unknown[] => {
    const node = entryNode(item)
    const called = typeof node === 'string' ? entries.get(node) : undefined
    if (called === undefined) return [item]
    return isRecord(item)
      ? called.map((inner) => ({ ...item, node: entryNode(inner) }))
      : [...called]
  })
  const rewritten = rewriteReferences(frame, expansions, ctx.where)
  return { ...rewritten, nodes, entry, edges: [...rewritten.edges, ...inlined] }
}

/**
 * The nodes a called graph is left from: the nodes its flow routes (entries, routes targets and
 * maps joins) that no routes, analyzes or maps edge leaves.
 */
function flowExits(
  nodes: ReadonlyArray<unknown>,
  edges: ReadonlyArray<unknown>,
  entry: ReadonlyArray<unknown>,
): string[] {
  const list = (value: unknown): unknown[] =>
    typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  const routed = new Set<unknown>(entry.map(entryNode))
  const left = new Set<unknown>()
  for (const edge of edges) {
    if (!isRecord(edge)) continue
    if (edge.kind === 'routes') {
      for (const to of list(edge.to)) routed.add(to)
      for (const from of list(edge.from)) left.add(from)
    } else if (edge.kind === 'analyzes') {
      routed.add(edge.to)
      for (const over of list(edge.over)) left.add(over)
    } else if (edge.kind === 'maps') {
      routed.add(edge.join)
      left.add(edge.from)
    }
  }
  return nodes.flatMap((node) =>
    isRecord(node) && typeof node.id === 'string' && routed.has(node.id) && !left.has(node.id)
      ? [node.id]
      : [],
  )
}

// ── References ─────────────────────────────────────────────────────────────────

/** Rewrite every edge and final-check condition of a topology that names a macro vertex. */
function rewriteReferences(
  frame: Frame,
  expansions: ReadonlyMap<string, Expansion>,
  where: string,
): Frame {
  const one = single(expansions, where)
  return {
    ...frame,
    edges: frame.edges.flatMap((edge, index) =>
      rewriteEdge(edge, expansions, `${where}.edges[${index}]`),
    ),
    check: rewriteCondition(frame.check, (node) => one(node, 'sources', 'check.node')),
    deliverable:
      isRecord(frame.deliverable) && frame.deliverable.when !== undefined
        ? {
            ...frame.deliverable,
            when: rewriteCondition(frame.deliverable.when, (node) =>
              one(node, 'sources', 'deliverable.when.node'),
            ),
          }
        : frame.deliverable,
  }
}

/** A reference that needs exactly one node: the id itself, the one node a macro stands for, or a
 *  refusal that says how many it stands for. */
function single(expansions: ReadonlyMap<string, Expansion>, where: string) {
  return (id: unknown, side: 'targets' | 'sources', role: string): unknown => {
    const expansion = typeof id === 'string' ? expansions.get(id) : undefined
    if (expansion === undefined) return id
    const ids = expansion[side]
    if (ids.length !== 1) {
      refuse(
        `${where} ${role} names ${expansion.what}; it needs one node` +
          (ids.length > 1 ? ` (one of ${ids.join(', ')})` : ''),
      )
    }
    return ids[0]
  }
}

/** A match, or every match of `all`, with its `node` rewritten. */
function rewriteCondition(when: unknown, rename: (node: unknown) => unknown): unknown {
  const match = (value: unknown): unknown =>
    isRecord(value) && value.node !== undefined ? { ...value, node: rename(value.node) } : value
  if (!isRecord(when)) return when
  return Array.isArray(when.all) ? { ...when, all: when.all.map(match) } : match(when)
}

/** One edge with every macro vertex it names replaced. A delegates edge into N replicas is N edges. */
function rewriteEdge(
  edge: unknown,
  expansions: ReadonlyMap<string, Expansion>,
  where: string,
): unknown[] {
  if (!isRecord(edge)) return [edge]
  const expansionOf = (id: unknown): Expansion | undefined =>
    typeof id === 'string' ? expansions.get(id) : undefined
  const one = single(expansions, where)
  // A fork, a join or an evidence list takes every node a macro stands for.
  const each = (ids: ReadonlyArray<unknown>, side: 'targets' | 'sources', role: string) =>
    ids.flatMap((id): unknown[] => {
      const expansion = expansionOf(id)
      if (expansion === undefined) return [id]
      if (expansion[side].length === 0) {
        refuse(`${where} ${role} names ${expansion.what}, which has no node to ${role}`)
      }
      return [...expansion[side]]
    })
  const ends = (value: unknown, side: 'targets' | 'sources', role: string): unknown => {
    if (typeof value === 'string') {
      const ids = each([value], side, role)
      return ids.length === 1 ? ids[0] : ids
    }
    return Array.isArray(value) ? each(value, side, role) : value
  }
  // A maps item or join and a delegates end is one plain node, never a called graph.
  const plain = (id: unknown, role: string): unknown => {
    if (expansionOf(id)?.call === true) {
      refuse(
        `${where} ${role} names ${expansionOf(id)?.what} — a called graph is routed into and ` +
          'out of; a map runs a subgraph per item with graph: { ref: <name> }',
      )
    }
    return one(id, 'targets', role)
  }
  if (edge.kind === 'routes') {
    return [
      {
        ...edge,
        from: ends(edge.from, 'sources', 'leave from'),
        to: ends(edge.to, 'targets', 'route to'),
        ...(Array.isArray(edge.evidence)
          ? { evidence: each(edge.evidence, 'sources', 'read as evidence') }
          : {}),
        ...(edge.when === undefined
          ? {}
          : { when: rewriteCondition(edge.when, (node) => one(node, 'sources', 'when.node')) }),
        ...(isRecord(edge.draw) && edge.draw.node !== undefined
          ? { draw: { ...edge.draw, node: one(edge.draw.node, 'sources', 'draw.node') } }
          : {}),
      },
    ]
  }
  if (edge.kind === 'maps') {
    return [
      {
        ...edge,
        from: one(edge.from, 'sources', 'from'),
        ...(edge.to === undefined ? {} : { to: plain(edge.to, 'to') }),
        join: plain(edge.join, 'join'),
      },
    ]
  }
  if (edge.kind === 'delegates') {
    const from = plain(edge.from, 'from')
    const targets = expansionOf(edge.to)
    if (targets?.call === true) plain(edge.to, 'to')
    return (targets?.targets ?? [edge.to]).map((to) => ({ ...edge, from, to }))
  }
  if (edge.kind === 'analyzes') {
    return [
      {
        ...edge,
        analyst: plain(edge.analyst, 'analyst'),
        ...(Array.isArray(edge.over) ? { over: each(edge.over, 'sources', 'analyze') } : {}),
        to: one(edge.to, 'targets', 'to'),
      },
    ]
  }
  return [edge]
}
