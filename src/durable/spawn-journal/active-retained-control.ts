import type { AgentExactRunControlRef } from '@tangle-network/agent-interface'
import { isTerminalNodeStatus } from '../../runtime/supervise/node-status'
import type {
  NodeId,
  ProfileMaterializationReceipt,
  RootSegment,
  SpawnEvent,
  SpawnJournal,
} from '../../runtime/supervise/types'
import { loadSpawnForest, type SpawnForestNode } from './spawn-forest'

/** The node's admitted dispatch and its own authorization evidence. A caller resolves profileRef
 * with the run's result blob store and applies its model policy before sending an exact control. */
export interface ActiveRetainedNodeControl {
  readonly treeRoot: NodeId
  readonly nodeId: NodeId
  readonly controlRef: AgentExactRunControlRef
  /** Only with `betweenTurns`: this execution's turn has a recorded result and nothing has replaced
   *  it. The node waits out a pause or waits for its next turn, and its session can still take a
   *  model for that turn. */
  readonly turnEnded?: true
  readonly profileRef?: string
  readonly materialization?: ProfileMaterializationReceipt
  readonly seat?: Extract<SpawnEvent, { kind: 'seat-segment' }>
  readonly modelSelection?: Extract<SpawnEvent, { kind: 'execution-input' }>['modelSelection']
  readonly rootSegment?: RootSegment
}

/** Read the dispatch currently owned by a node, following only recorded supervision ownership.
 * A node between two turns has no dispatch, so the answer is null. `betweenTurns` asks for its last
 * one instead, marked `turnEnded`.
 * Reconnect using the returned reference and pin that same reference on a mutation or retry.
 * This journal observation cannot attest provider liveness or the model served. @stable */
export async function readActiveRetainedNodeControl(options: {
  readonly journal: SpawnJournal
  readonly runId: NodeId
  readonly nodeId: NodeId
  readonly betweenTurns?: boolean
}): Promise<ActiveRetainedNodeControl | null> {
  const { journal, runId, nodeId } = options
  const forest = await loadSpawnForest(journal, runId)
  const matches = forest.nodes.filter((node) => node.id === nodeId)
  const node = matches[0]
  const closed = (candidate: SpawnForestNode) => {
    if (!isTerminalNodeStatus(candidate.status)) return false
    const events = forest.trees.find((entry) => entry.root === candidate.treeRoot)?.events
    const last = events
      ?.filter(
        (event) =>
          event.id === candidate.id &&
          (event.kind === 'settled' || event.kind === 'cancelled' || event.kind === 'reopened'),
      )
      .at(-1)
    return last?.kind !== 'reopened'
  }
  if (matches.length !== 1 || !node || closed(node)) return null
  const owners = new Map(forest.nodes.map((entry) => [entry.id, entry]))
  const seen = new Set([node.id])
  for (let parent = node.parent; parent !== undefined; ) {
    const owner = owners.get(parent)
    if (!owner || seen.has(parent) || closed(owner)) return null
    seen.add(parent)
    parent = owner.parent
  }
  const tree = forest.trees.find((entry) => entry.root === (node.ownedTreeRoot ?? node.treeRoot))
  if (!tree) return null
  const spawn = forest.trees
    .find((entry) => entry.root === node.treeRoot)
    ?.events.find((event) => event.kind === 'spawned' && event.id === nodeId)
  let controlRef: AgentExactRunControlRef | undefined
  let seat: ActiveRetainedNodeControl['seat']
  let rootSegment: RootSegment | undefined
  let modelSelection: ActiveRetainedNodeControl['modelSelection']
  let turnEnded = false
  for (const event of tree.events) {
    if (event.id !== nodeId) {
      if (
        seen.has(event.id) &&
        (event.kind === 'reopened' || event.kind === 'settled' || event.kind === 'cancelled')
      )
        controlRef = undefined
      continue
    }
    switch (event.kind) {
      case 'execution-admitted':
        controlRef = event.admission.phase === 'dispatched' ? event.admission.controlRef : undefined
        turnEnded = false
        break
      case 'execution-input':
        modelSelection = event.modelSelection
        controlRef = undefined
        break
      case 'execution-result':
        if (options.betweenTurns) turnEnded = true
        else controlRef = undefined
        break
      case 'execution-abandoned':
      case 'settled':
      case 'cancelled':
      case 'reopened':
        controlRef = undefined
        break
      case 'seat-segment':
        seat = event.phase === 'started' ? event : undefined
        controlRef = undefined
        break
      case 'root-segment':
        rootSegment = event.to
        controlRef = undefined
        break
      case 'environment-terminal':
      case 'environment-teardown':
        if (
          controlRef?.environmentId === event.environmentId &&
          controlRef.provider === event.provider
        )
          controlRef = undefined
        break
    }
  }
  if (!controlRef) return null
  const materialization = tree.view.nodes.find((entry) => entry.id === nodeId)?.materialization
  return {
    nodeId,
    treeRoot: tree.root,
    controlRef,
    ...(turnEnded && { turnEnded: true as const }),
    ...(spawn?.kind === 'spawned' && spawn.profileRef && { profileRef: spawn.profileRef }),
    ...(seat && { seat }),
    ...(modelSelection && { modelSelection }),
    ...(rootSegment && { rootSegment }),
    ...(materialization && { materialization }),
  }
}
