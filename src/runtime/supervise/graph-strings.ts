import { redact } from '@tangle-network/agent-eval/redaction'
import {
  type AgentProfile,
  agentProfileSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Scalar, visit } from 'yaml'
import { ValidationError } from '../../errors'
import type { ReadonlyAgentProfile } from '../../improvement/profile-types'
import { assertJsonData } from '../../json-data'
import { graphFileSchema } from './graph-file-schema'
import { compileGraphParameters } from './graph-parameters'
import { assertExecutableAgentProfile } from './model-policy'

/** Parse graph YAML strictly: any YAML error, else any warning, refuses under `label`. */
export function parseGraphYaml(text: string, label: string) {
  const document = parseDocument(text, { uniqueKeys: true, strict: true })
  const problems = document.errors.length ? document.errors : document.warnings
  if (problems.length)
    throw new ValidationError(`${label}: ${problems.map((p) => p.message).join('; ')}`)
  return document
}

function parseGraph(text: string) {
  const document = parseGraphYaml(text, 'graph strings')
  // Keep the existing system and append precedence. A lone instruction is also unambiguous.
  const scalars = new Map<string, { path: string[]; scalar: Scalar }>()
  const nodes: unknown = document.toJS({ maxAliasCount: 100 })?.nodes
  for (const [index, node] of (Array.isArray(nodes) ? nodes : []).entries()) {
    const prompt = node?.profile?.prompt
    if (typeof node?.id !== 'string' || !prompt) continue
    const path = ['nodes', `${index}`, 'profile', 'prompt']
    if (typeof prompt.systemPrompt === 'string') path.push('systemPrompt')
    else if (typeof prompt.appendSystemPrompt === 'string') path.push('appendSystemPrompt')
    else if (
      Array.isArray(prompt.instructions) &&
      prompt.instructions.length === 1 &&
      typeof prompt.instructions[0] === 'string'
    )
      path.push('instructions', '0')
    else continue
    if (path.some((_, i) => sharedYaml(document.getIn(path.slice(0, i + 1), true)))) continue
    const scalar = document.getIn(path, true)
    if (isScalar(scalar)) scalars.set(node.id, { path, scalar })
  }
  return { document, own: scalars }
}

/** The graph's value with each node's own prompt blanked: what a strings-only change must keep. */
function maskedDigest({ document, own }: ReturnType<typeof parseGraph>): string {
  const value = document.toJS({ maxAliasCount: 100 })
  for (const { path } of own.values())
    path.slice(0, -1).reduce((at, key) => at[key], value)[path.at(-1)!] = ''
  return canonicalCandidateDigest(value)
}

/** Node id → its prompt string, for each node whose prompt is its own and unshared: an anchored
 *  (`&shared`) or aliased (`*shared`) prompt is left out. */
export function readGraphStrings(graphText: string): Record<string, string> {
  return Object.fromEntries(
    [...parseGraph(graphText).own].map(([id, { scalar }]) => [id, String(scalar.value)]),
  )
}

/**
 * Replace the named nodes' prompt strings in the graph's text and leave every other byte as it
 * was. Each string is written double-quoted over the old scalar's own span, so flow, quoted, `|`
 * and `>-` prompts are replaced alike. Throws `ValidationError` for a node without an unshared
 * prompt of its own, and when the masked graph changed or the strings do not read back as `map`.
 */
export function setGraphStrings(graphText: string, map: Readonly<Record<string, string>>): string {
  const parsed = parseGraph(graphText)
  const replacements = Object.entries(map).map(([id, text]) => {
    const scalar = parsed.own.get(id)?.scalar
    if (!scalar?.range)
      throw new ValidationError(`graph strings: node ${id} has no unshared prompt of its own`)
    return { scalar, text }
  })
  const next = replaceGraphScalars(graphText, replacements)
  const expected = canonicalCandidateDigest({ ...readGraphStrings(graphText), ...map })
  if (
    maskedDigest(parseGraph(next)) !== maskedDigest(parsed) ||
    canonicalCandidateDigest(readGraphStrings(next)) !== expected
  )
    throw new ValidationError('graph strings: the write changed more than the named prompts')
  return next
}

function replaceGraphScalars(
  graphText: string,
  replacements: readonly { scalar: Scalar; text: string }[],
) {
  const spans = replacements.map(({ scalar, text }) => {
    const range = scalar.range
    if (!range) throw new ValidationError('graph text: missing source range')
    const [start, end] = range
    // Keep a block scalar's trailing line break so the next key stays on its own line.
    const trailing = /\s*$/.exec(graphText.slice(start, end))![0].length
    return { start, end: end - trailing, text: JSON.stringify(text) }
  })
  let next = graphText
  for (const span of spans.sort((a, b) => b.start - a.start))
    next = next.slice(0, span.start) + span.text + next.slice(span.end)
  return next
}

function exactProfile(value: unknown, nodeId: string): AgentProfile {
  assertJsonData(value, 'graph profile')
  if (redact(value).report.findings.length)
    throw new ValidationError('graph profile: private literal values are not portable candidates')
  const parsed = agentProfileSchema.safeParse(value)
  if (!parsed.success || canonicalCandidateDigest(value) !== canonicalCandidateDigest(parsed.data))
    throw new ValidationError('graph profile: requires an exact canonical AgentProfile')
  if (parsed.data.name !== nodeId)
    throw new ValidationError('graph profile: profile name must equal the node id')
  assertExecutableAgentProfile(parsed.data, 'graph profile')
  // Bound strings are data at execution, but authored templates would change this candidate.
  compileGraphParameters(parsed.data, {})
  return parsed.data
}

/** An alias, anchor or tag shares or reinterprets YAML another owner may also read. */
function sharedYaml(item: unknown): boolean {
  return (
    isAlias(item) || ((isMap(item) || isSeq(item) || isScalar(item)) && !!(item.anchor || item.tag))
  )
}

/** One authored maps edge on the path to an inline child graph. */
export interface GraphProfileMap {
  readonly from: string
  readonly join: string
}

function graphProfileLocation(graphText: string, nodeId: string, maps: readonly GraphProfileMap[]) {
  const document = parseGraphYaml(graphText, 'graph profile')
  const value: unknown = document.toJS({ maxAliasCount: 100 })
  assertJsonData(value, 'graph profile')
  if (!isMap(document.contents) || sharedYaml(document.contents))
    throw new ValidationError('graph profile: requires an unshared graph mapping')
  let graph = value as Record<string, unknown>
  const path: Array<string | number> = []
  for (const step of maps) {
    const edges = graphFileSchema.shape.edges.parse(graph.edges)
    const matches = edges.flatMap((edge, index) =>
      edge.kind === 'maps' && edge.from === step.from && edge.join === step.join ? [index] : [],
    )
    if (matches.length !== 1)
      throw new ValidationError('graph profile: requires exactly one matching maps edge')
    const index = matches[0]!
    const edgesPath = [...path, 'edges']
    const edgePath = [...edgesPath, index]
    const childPath = [...edgePath, 'graph']
    const child = document.getIn(childPath, true)
    if (
      !isMap(child) ||
      [document.getIn(edgesPath, true), document.getIn(edgePath, true), child].some(sharedYaml)
    )
      throw new ValidationError('graph profile: maps edge requires an unshared inline graph')
    graph = (graph.edges as Array<{ graph: Record<string, unknown> }>)[index]!.graph
    path.push('edges', index, 'graph')
  }
  // Other graph fields may still contain authored bindings; only this profile must be static.
  const graphNodes = graphFileSchema.shape.nodes.parse(graph.nodes)
  const matches = graphNodes.flatMap((node, index) => (node.id === nodeId ? [index] : []))
  if (matches.length !== 1)
    throw new ValidationError('graph profile: requires exactly one matching node')
  const index = matches[0]!
  const node = graphNodes[index]!
  const nodes = document.getIn([...path, 'nodes'], true)
  const nodePath = [...path, 'nodes', index]
  const own = document.getIn(nodePath, true)
  const profilePath = [...nodePath, 'profile']
  const profile = document.getIn(profilePath, true)
  if (
    !isSeq(nodes) ||
    !isMap(own) ||
    !isMap(profile) ||
    [nodes, own, profile].some(sharedYaml) ||
    node.check !== undefined
  )
    throw new ValidationError('graph profile: requires an unshared inline agent profile')
  return { document, owner: graph, index, own, profile, profilePath, node, value }
}

function ownProfile(graphText: string, nodeId: string, maps: readonly GraphProfileMap[]) {
  const location = graphProfileLocation(graphText, nodeId, maps)
  const { node, own } = location
  if (node.seat !== undefined || node.needs !== undefined)
    throw new ValidationError(
      'graph profile: requires an unshared inline agent profile without host overlays',
    )
  visit(own, (_key, item) => {
    if (sharedYaml(item))
      throw new ValidationError(
        'graph profile: aliases, anchors and tags are not owned profile data',
      )
  })
  const canonical = exactProfile({ ...node.profile, name: nodeId }, nodeId)
  return { ...location, canonical }
}

/** Read the exact executable profile owned by one inline graph node. Refuses shared YAML,
 * host overlays, dynamic bindings, incomplete identities and private literals; never resolves them. */
export function readGraphProfile(
  graphText: string,
  nodeId: string,
  maps: readonly GraphProfileMap[] = [],
): AgentProfile {
  return ownProfile(graphText, nodeId, maps).canonical
}

/** Materialize a measured profile in its owning node. Other source bytes and graph semantics
 * remain unchanged. Load without seat/need overrides to execute this exact candidate. */
export function setGraphProfile(
  graphText: string,
  nodeId: string,
  profile: ReadonlyAgentProfile,
  maps: readonly GraphProfileMap[] = [],
): string {
  const parsed = ownProfile(graphText, nodeId, maps)
  const candidate = exactProfile(profile, nodeId)
  if (canonicalCandidateDigest(candidate) === canonicalCandidateDigest(parsed.canonical))
    return graphText
  if (parsed.document.has('digest'))
    throw new ValidationError('graph profile: a pinned graph digest requires its compilation owner')
  const range = parsed.profile.range
  if (!range) throw new ValidationError('graph profile: missing source range')
  const [start, end] = range
  const trailing = /\s*$/.exec(graphText.slice(start, end))![0].length
  const next =
    graphText.slice(0, start) + JSON.stringify(candidate) + graphText.slice(end - trailing)
  const readback = ownProfile(next, nodeId, maps)
  const masked = (source: typeof parsed) => {
    const nodes = source.owner.nodes as Array<{ profile: unknown }>
    nodes[source.index]!.profile = null
    return canonicalCandidateDigest(source.value)
  }
  if (
    masked(parsed) !== masked(readback) ||
    canonicalAgentProfileDigest(readback.canonical) !== canonicalAgentProfileDigest(candidate)
  )
    throw new ValidationError('graph profile: write changed more than the named profile')
  return next
}

/** A text slot owned by the selected node's authored inline profile. */
export type GraphProfileTextSlot =
  | { readonly kind: 'prompt'; readonly field: 'systemPrompt' | 'appendSystemPrompt' }
  | { readonly kind: 'instruction'; readonly index: number }
  | { readonly kind: 'skill'; readonly name: string }

/** Named authored text slots that a graph profile candidate may change. */
export type GraphProfileTextProjection = Readonly<Record<string, GraphProfileTextSlot>>
type GraphPath = Array<string | number>

function profileTextPath(
  location: ReturnType<typeof graphProfileLocation>,
  slot: GraphProfileTextSlot,
): GraphPath {
  const { document, profilePath } = location
  switch (slot.kind) {
    case 'prompt':
      return [...profilePath, 'prompt', slot.field]
    case 'instruction':
      return [...profilePath, 'prompt', 'instructions', slot.index]
    case 'skill': {
      const path = [...profilePath, 'resources', 'skills']
      const skills = document.getIn(path, true)
      const indices = !isSeq(skills)
        ? []
        : skills.items.flatMap((item, index) =>
            isMap(item) && item.get('kind') === 'inline' && item.get('name') === slot.name
              ? [index]
              : [],
          )
      if (indices.length !== 1)
        throw new ValidationError(
          `graph profile text: requires one named inline skill '${slot.name}'`,
        )
      return [...path, indices[0]!, 'content']
    }
  }
}

function checkedProfileText(value: unknown, component: string): string {
  if (typeof value !== 'string' || redact(value).report.findings.length)
    throw new ValidationError(`graph profile text: '${component}' needs portable literal text`)
  compileGraphParameters(value, {})
  return value
}

function profileTextSlots(
  location: ReturnType<typeof graphProfileLocation>,
  projection: GraphProfileTextProjection,
) {
  const { document, profilePath } = location
  const slots = Object.entries(projection).map(([name, slot]) => {
    const path = profileTextPath(location, slot)
    for (let length = profilePath.length + 1; length <= path.length; length++) {
      if (sharedYaml(document.getIn(path.slice(0, length), true)))
        throw new ValidationError(`graph profile text: '${name}' is shared YAML`)
    }
    const scalar = document.getIn(path, true)
    if (!isScalar(scalar) || !scalar.range)
      throw new ValidationError(`graph profile text: '${name}' has no authored text of its own`)
    return { name, path, scalar, text: checkedProfileText(scalar.value, name) }
  })
  if (!slots.length || new Set(slots.map(({ scalar }) => scalar)).size !== slots.length)
    throw new ValidationError('graph profile text: select distinct authored text slots')
  return slots
}

function maskedProfileText(value: unknown, paths: readonly GraphPath[]) {
  for (const path of paths) {
    const owner = path
      .slice(0, -1)
      .reduce<unknown>(
        (item, key) => (item as Record<string | number, unknown>)[key],
        value,
      ) as Record<string | number, unknown>
    owner[path.at(-1)!] = ''
  }
  return canonicalCandidateDigest(value)
}

/** Read and replace only admitted authored text. The normal graph loader resolves the
 * rest of each case's profile, so parameter bindings, secret refs and unrelated aliases
 * survive byte for byte. Selected slots themselves must be literal and unshared. */
export function bindGraphProfileText(
  graphText: string,
  nodeId: string,
  projection: GraphProfileTextProjection,
  maps: readonly GraphProfileMap[] = [],
): {
  readonly components: Readonly<Record<string, string>>
  materialize(changes: Readonly<Record<string, string>>): string
} {
  const selected = structuredClone(projection)
  const coordinates = structuredClone(maps)
  const location = graphProfileLocation(graphText, nodeId, coordinates)
  const slots = profileTextSlots(location, selected)
  const components = Object.freeze(Object.fromEntries(slots.map(({ name, text }) => [name, text])))
  const byName = new Map(slots.map((slot) => [slot.name, slot]))
  const mask = maskedProfileText(
    location.value,
    slots.map(({ path }) => path),
  )
  return {
    components,
    materialize(changes) {
      const replacements = Object.entries(changes).flatMap(([name, supplied]) => {
        const slot = byName.get(name)
        if (!slot) throw new ValidationError(`graph profile text: '${name}' was not selected`)
        const text = checkedProfileText(supplied, name)
        return text === slot.text ? [] : [{ scalar: slot.scalar, text }]
      })
      if (!replacements.length) return graphText
      if (location.document.has('digest'))
        throw new ValidationError(
          'graph profile text: a pinned graph digest requires its compilation owner',
        )
      const next = replaceGraphScalars(graphText, replacements)
      const readback = graphProfileLocation(next, nodeId, coordinates)
      const written = profileTextSlots(readback, selected)
      if (
        written.some(({ name, text }) => text !== (changes[name] ?? components[name])) ||
        maskedProfileText(
          readback.value,
          written.map(({ path }) => path),
        ) !== mask
      )
        throw new ValidationError(
          'graph profile text: the write changed more than the selected slots',
        )
      return next
    },
  }
}
