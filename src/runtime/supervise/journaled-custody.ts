import type { SpawnForest } from '../../durable/spawn-journal/spawn-forest'
import type { HeldEnvironment, NodeId } from './types'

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
