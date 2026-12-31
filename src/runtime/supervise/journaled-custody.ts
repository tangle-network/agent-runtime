import type { SpawnForest } from '../../durable/spawn-journal/spawn-forest'
import type { HeldEnvironment, NodeId, UnconfirmedTeardown } from './types'

/** What a journal proves about the machines its nodes were admitted to. */
export interface JournaledCustody {
  /** Whether later proof of a teardown covers every admission of this node to this machine. */
  readonly discharged: (id: NodeId, ref: HeldEnvironment) => boolean
  /** The machines of each node that no later proof covers. Their files may never have been
   *  captured, so each is marked as evidence, which no sweeper deletes. */
  readonly held: ReadonlyMap<NodeId, ReadonlyArray<HeldEnvironment>>
  /** Nodes that asked for a machine and died before the journal could name it. */
  readonly unknown: ReadonlySet<NodeId>
}

export function journaledCustody(forest: SpawnForest): JournaledCustody {
  const nestedOwners = new Set(
    forest.nodes.filter((node) => node.ownedTreeRoot !== undefined).map((node) => node.id),
  )
  type Position = { tree: string; index: number; at: number }
  type Custody = { ref: HeldEnvironment; admissions: Map<string, Position> }
  const destroyed = new Map<string, Position[]>()
  const confirmed = new Map<string, Position[]>()
  const refs = new Map<string, Map<string, Custody>>()
  const pending = new Map<string, { id: string; position: Position }>()
  const keyOf = (provider: string, environmentId: string) =>
    JSON.stringify([provider, environmentId])
  const later = (proof: Position, admission: Position) =>
    proof.tree === admission.tree
      ? proof.index > admission.index
      : Number.isFinite(proof.at) && Number.isFinite(admission.at) && proof.at > admission.at
  for (const [index, { treeRoot, event }] of forest.events.entries()) {
    const position = { tree: treeRoot, index, at: Date.parse(event.at) }
    const invocation = JSON.stringify([treeRoot, event.id])
    if (event.kind === 'environment-teardown' && event.destroyed) {
      const key = keyOf(event.provider, event.environmentId)
      destroyed.set(key, [...(destroyed.get(key) ?? []), position])
    }
    if (event.kind === 'teardown-confirmed')
      confirmed.set(event.id, [...(confirmed.get(event.id) ?? []), position])
    if (
      event.kind === 'execution-input' ||
      event.kind === 'execution-result' ||
      event.kind === 'execution-abandoned'
    )
      pending.delete(invocation)
    if (event.kind !== 'execution-admitted') continue
    const admission = event.admission
    const environment =
      admission.phase === 'environment'
        ? admission
        : admission.phase === 'dispatched'
          ? admission.controlRef
          : undefined
    if (environment === undefined) {
      pending.set(invocation, { id: event.id, position })
      continue
    }
    pending.delete(invocation)
    const held = refs.get(event.id) ?? new Map<string, Custody>()
    const key = keyOf(environment.provider, environment.environmentId)
    const custody = held.get(key) ?? {
      ref: {
        provider: environment.provider,
        environmentId: environment.environmentId,
        keptFor: 'evidence' as const,
      },
      admissions: new Map<string, Position>(),
    }
    custody.admissions.set(treeRoot, position)
    held.set(key, custody)
    refs.set(event.id, held)
  }
  const covered = (id: string, key: string, custody: Custody) =>
    [...custody.admissions.values()].every((admission) =>
      [
        ...(destroyed.get(key) ?? []),
        ...(nestedOwners.has(id) ? [] : (confirmed.get(id) ?? [])),
      ].some((proof) => later(proof, admission)),
    )
  const unknown = new Set(
    [...pending.values()]
      .filter(
        ({ id, position }) => !(confirmed.get(id) ?? []).some((proof) => later(proof, position)),
      )
      .map(({ id }) => id),
  )
  const held = new Map<NodeId, ReadonlyArray<HeldEnvironment>>()
  for (const [id, owned] of refs) {
    const open = [...owned]
      .filter(([key, custody]) => !covered(id, key, custody))
      .map(([, custody]) => custody.ref)
    if (open.length > 0) held.set(id, open)
  }
  return {
    discharged: (id, ref) => {
      const key = keyOf(ref.provider, ref.environmentId)
      const custody = refs.get(id)?.get(key)
      return custody !== undefined && covered(id, key, custody)
    },
    held,
    unknown,
  }
}

/** A stop that no record of the run proves. */
export interface UnprovenStop {
  /** What the result of a later process names. */
  readonly row: UnconfirmedTeardown
  /** The environment whose close left the agent unproven, and the tree that records it. A Bridge
   *  agent has none. */
  readonly environment?: {
    readonly provider: string
    readonly id: string
    readonly treeRoot: NodeId
  }
  /** When the first record said so. */
  readonly since: number
}

/**
 * The stops that earlier processes of a run could not prove. Their nodes have ended, so nothing in
 * a later process would name them, and a lookup of their environments finds nothing.
 */
export function unprovenStops(forest: SpawnForest): UnprovenStop[] {
  const nodes = new Map(forest.nodes.map((node) => [node.id, node]))
  const stops = new Map<string, UnprovenStop>()
  const keyOf = ({ provider, environmentId }: HeldEnvironment) =>
    JSON.stringify([provider, environmentId])
  // Such an environment has a record of its own, which a later close with proof ends. A row that
  // names it, of its worker or of a manager above, only repeats it.
  const closed = new Set(
    forest.events.flatMap(({ event }) =>
      event.kind === 'environment-teardown' && event.stopUnproven === true ? [keyOf(event)] : [],
    ),
  )
  // A nested node's closes are in the tree of its manager, its confirmation in the root's. Only the
  // clock orders two trees. Inside one the records do: a later process may have an earlier clock.
  const latest = new Map<NodeId, number>()
  const events = forest.events
    .map(({ event, treeRoot }) => {
      const at = Math.max(latest.get(treeRoot) ?? 0, Date.parse(event.at))
      latest.set(treeRoot, at)
      return { event, treeRoot, at }
    })
    .sort((a, b) => a.at - b.at)
  for (const { event, treeRoot, at } of events) {
    if (event.kind === 'teardown-confirmed')
      for (const [key, stop] of stops) if (stop.row.id === event.id) stops.delete(key)
    if (event.kind === 'teardown-pending' || event.kind === 'teardown-unconfirmed') {
      if (event.stopUnproven !== true) continue
      if (event.environments?.some((ref) => closed.has(keyOf(ref)))) continue
      const { id, label, runtime, status, detail } = event
      const row = { id, label, runtime, status, stopUnproven: true }
      stops.set(id, { row: detail === undefined ? row : { ...row, detail }, since: at })
    }
    if (event.kind !== 'environment-teardown') continue
    const { id, provider, environmentId, detail } = event
    const key = keyOf(event)
    if (event.destroyed) stops.delete(key)
    const node = nodes.get(id)
    if (event.stopUnproven !== true || node === undefined) continue
    const { label, runtime, status } = node
    const environments = [{ provider, environmentId }]
    const row = { id, label, runtime, status, environments, stopUnproven: true }
    stops.set(key, {
      row: detail === undefined ? row : { ...row, detail },
      environment: { provider, id: environmentId, treeRoot },
      since: stops.get(key)?.since ?? at,
    })
  }
  return [...stops.values()]
}
