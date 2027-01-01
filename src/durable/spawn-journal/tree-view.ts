import { settlementFailureCause } from '../../runtime/failure-cause'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import type { NodeId, NodeSnapshot, SpawnEvent, TreeView } from '../../runtime/supervise/types'
import { addSpend, cloneSpend, zeroSpend } from '../../runtime/util'
import { assertNewSpawn, insideCursorNamespace } from './event-index'
import {
  budgetViolationOf,
  copyProviderModelEvidence,
  traceEvidenceFor,
} from './settlement-evidence'

/**
 * Materialize a recorded `TreeView` from a journaled event list for inspection. Folds
 * `spawned`/`settled`/`cancelled` into a per-node snapshot in `seq` order, then adds each
 * `metered` event's driver-inference spend onto its node in a separate additive pass so the view
 * matches the recorded cursor. It does not recover live executors or driver state after restart.
 */
export function materializeTreeView(events: SpawnEvent[]): TreeView {
  const nodes = new Map<NodeId, MutableSnapshot>()
  let root: NodeId | undefined
  // `spawned` (ordinal namespace) and `settled`/`cancelled` (cursor namespace) carry
  // overlapping `seq` values, so create every node before any update — process spawns in
  // ordinal order, then settlements/cancellations in cursor order. A settle/cancel for an
  // un-spawned node is a corrupted log (fail loud via requireNode).
  const spawns = events
    .filter((ev): ev is Extract<SpawnEvent, { kind: 'spawned' }> => ev.kind === 'spawned')
    .sort((a, b) => a.seq - b.seq)
  const settlements = events.filter((ev) => insideCursorNamespace(ev)).sort((a, b) => a.seq - b.seq)
  for (const ev of spawns) {
    assertNewSpawn(ev.id, nodes.has(ev.id))
    if (ev.parent === undefined && root === undefined) root = ev.id
    nodes.set(ev.id, {
      id: ev.id,
      parent: ev.parent,
      label: ev.label,
      status: 'pending',
      runtime: ev.runtime,
      budget: ev.budget,
      ...(ev.ownedTreeRoot === undefined ? {} : { ownedTreeRoot: ev.ownedTreeRoot }),
      ...(ev.assignmentId === undefined ? {} : { assignmentId: ev.assignmentId }),
      ...(ev.identity ? { identity: ev.identity } : {}),
      ...(ev.modelSubstitution ? { modelSubstitution: ev.modelSubstitution } : {}),
      ...(Number.isFinite(Date.parse(ev.at)) ? { spawnedAt: Date.parse(ev.at) } : {}),
      spent: zeroSpend(),
    })
  }
  for (const ev of settlements) {
    const node = requireNode(nodes, ev.id)
    const down = ev.kind === 'cancelled' || ev.status === 'down'
    node.status = ev.kind === 'cancelled' ? 'cancelled' : down ? 'failed' : 'done'
    if (ev.spent !== undefined) node.spent = cloneSpend(ev.spent)
    node.providerModel = copyProviderModelEvidence(ev.providerModel)
    node.outRef = ev.outRef
    node.failure = down
      ? (ev.failure ??
        settlementFailureCause({
          reason:
            ev.reason ?? (ev.kind === 'settled' ? ev.verdict?.notes : undefined) ?? 'child down',
          infra: ev.infra,
          retainedPendingCause: ev.retainedPendingCause,
        }))
      : undefined
    node.trace =
      ev.kind === 'cancelled'
        ? (ev.trace ?? { status: 'unavailable', reason: 'execution-did-not-start' })
        : traceEvidenceFor(ev)
    node.budgetViolation = budgetViolationOf(ev).budgetViolation
    if (ev.retainedExecution !== undefined) node.retainedExecution = ev.retainedExecution
    if (ev.retainedPendingCause !== undefined) node.retainedPendingCause = ev.retainedPendingCause
    const settledAt = Date.parse(ev.at)
    if (Number.isFinite(settledAt)) node.settledAt = settledAt
  }
  // Materialization is node evidence, not a settlement. Fold it after node creation and before
  // freezing the view; exactly one receipt per node is enforced by the journal corruption guard.
  for (const ev of events) {
    if (ev.kind !== 'materialized' && ev.kind !== 'seat-materialized') continue
    const node = requireNode(nodes, ev.id)
    node.materialization = ev.receipt
    node.runtime = ev.receipt.runtime
  }
  for (const ev of events) {
    if (ev.kind !== 'execution-bound') continue
    const node = requireNode(nodes, ev.id)
    node.executionBindings ??= []
    node.executionBindings.push(ev.binding)
  }
  // An open node's reconciled floor is its child-work base until a terminal record replaces it: a
  // retained-pending child stays `pending` here, and a view that showed zero for a node the ledger
  // charges would be a second ledger. The latest record wins; a settled node ignores it. The
  // admission clock rides alongside: `admission-queued` names the gate (and, for a seat, when it
  // reopens), `admission-granted` clears it and carries the node's own deadline. A later
  // `reconciled` writes accounting only, so it must not drop a still-waiting node's gate.
  for (const ev of events) {
    // The root has no admission rows, so its next seat is what ends its wait.
    if (ev.kind === 'seat-segment' && ev.phase === 'started') {
      const node = nodes.get(ev.id)
      if (node?.gate !== 'seat') continue
      delete node.gate
      delete node.resumeAt
      delete node.gateDetail
      continue
    }
    if (
      ev.kind !== 'reconciled' &&
      ev.kind !== 'admission-queued' &&
      ev.kind !== 'admission-granted' &&
      ev.kind !== 'seat-paused'
    )
      continue
    const node = requireNode(nodes, ev.id)
    // A settled node keeps no admission clock. The live tree drops `gate`/`resumeAt` with
    // `isLiveNodeStatus`; a fold that kept them would tell a manager to cancel a worker that
    // already ended (a worker cancelled or failed while seat-paused).
    if (!isLiveNodeStatus(node.status)) continue
    if (ev.kind === 'admission-queued' || ev.kind === 'seat-paused') {
      node.gate = ev.kind === 'seat-paused' ? 'seat' : ev.gate
      if (ev.resumeAt === undefined) delete node.resumeAt
      else node.resumeAt = ev.resumeAt
      if (ev.detail === undefined) delete node.gateDetail
      else node.gateDetail = ev.detail
    } else if (ev.kind === 'admission-granted') {
      delete node.gate
      delete node.resumeAt
      delete node.gateDetail
      const deadlineAt = ev.deadlineAt === undefined ? undefined : Date.parse(ev.deadlineAt)
      if (deadlineAt !== undefined && Number.isFinite(deadlineAt)) node.deadlineAt = deadlineAt
      else delete node.deadlineAt
    }
    if (node.status === 'pending' || node.status === 'queued' || node.status === 'acquiring') {
      node.status =
        ev.kind === 'reconciled'
          ? 'pending'
          : ev.kind === 'admission-queued'
            ? 'queued'
            : ev.kind === 'admission-granted'
              ? 'acquiring'
              : node.status
      if (ev.kind === 'reconciled') {
        node.spent = cloneSpend(ev.spent)
        node.failure = ev.failure
      }
    }
  }
  // Driver inference: a separate pass so it accumulates ONTO the settled child-work base (no
  // dependence on metered-vs-settled seq order) without touching node status.
  for (const ev of events) {
    if (ev.kind !== 'metered') continue
    const node = requireNode(nodes, ev.id)
    node.spent = addSpend(node.spent, ev.spend)
  }
  const snapshots = [...nodes.values()].map(freezeSnapshot)
  return {
    root: root ?? snapshots[0]?.id ?? '',
    nodes: snapshots,
    inFlight: snapshots.filter((n) => ['queued', 'running', 'acquiring'].includes(n.status)).length,
  }
}

/** The journal fold mutates the canonical snapshot shape; only bindings need a mutable list. */
type MutableSnapshot = {
  -readonly [Key in keyof NodeSnapshot]: NodeSnapshot[Key]
} & {
  executionBindings?: NonNullable<NodeSnapshot['executionBindings']>[number][]
}

function requireNode(nodes: Map<NodeId, MutableSnapshot>, id: NodeId): MutableSnapshot {
  const node = nodes.get(id)
  if (!node) {
    throw new Error(`spawn journal corrupted: settle/cancel for node '${id}' with no prior spawn`)
  }
  return node
}

function freezeSnapshot(node: MutableSnapshot): NodeSnapshot {
  return {
    id: node.id,
    parent: node.parent,
    label: node.label,
    status: node.status,
    ...(node.gate === undefined ? {} : { gate: node.gate }),
    ...(node.resumeAt === undefined ? {} : { resumeAt: node.resumeAt }),
    ...(node.gateDetail === undefined ? {} : { gateDetail: node.gateDetail }),
    ...(node.deadlineAt === undefined ? {} : { deadlineAt: node.deadlineAt }),
    ...(node.failure === undefined ? {} : { failure: node.failure }),
    runtime: node.runtime,
    budget: node.budget,
    ownedTreeRoot: node.ownedTreeRoot,
    assignmentId: node.assignmentId,
    identity: node.identity,
    modelSubstitution: node.modelSubstitution,
    materialization: node.materialization,
    executionBindings:
      node.executionBindings === undefined ? undefined : Object.freeze([...node.executionBindings]),
    spent: node.spent,
    providerModel: node.providerModel,
    outRef: node.outRef,
    trace: node.trace,
    ...(node.budgetViolation === undefined ? {} : { budgetViolation: node.budgetViolation }),
    ...(node.retainedExecution === undefined ? {} : { retainedExecution: node.retainedExecution }),
    ...(node.retainedPendingCause === undefined
      ? {}
      : { retainedPendingCause: node.retainedPendingCause }),
    settledAt: node.settledAt,
    spawnedAt: node.spawnedAt,
  }
}
