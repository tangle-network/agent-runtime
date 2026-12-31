import type {
  ExecutionBindingReceipt,
  NodeId,
  ProfileMaterializationReceipt,
  SpawnEvent,
  SpawnJournal,
} from './types'

/** One worker Runtime started for a node of a check's graph. */
interface GraphExecutionFact {
  /** The graph node the worker ran. */
  readonly node: string
  readonly worker: NodeId
  /** The edge source that started it, `entry` for an entry node. A map's item or join has it once
   *  it settles, when Runtime records its edge. */
  readonly from?: string
  /** The settled workers whose results it was handed, where the edge recorded them. */
  readonly sources?: readonly NodeId[]
  readonly status: 'running' | 'done' | 'down' | 'cancelled'
  /** Where it ran, oldest first: more than one after a seat change. Never empty; an executor that
   *  reported nothing is an `unknown` receipt. */
  readonly materializations: readonly ProfileMaterializationReceipt[]
  /** One receipt per execution attempt that reported or ended, oldest first. */
  readonly attempts: readonly ExecutionBindingReceipt[]
}

/** The `run` member of a check's `GRAPH_INPUT`. */
export interface GraphRunFacts {
  /** The orchestration run. Never a native execution's id; those are in the receipts. */
  readonly id: string
  readonly executions: readonly GraphExecutionFact[]
}

/** The node a spawn runs while no edge row names it: its label, less a map item's `#<index>`. */
function spawnedNode({ label, assignmentId }: Extract<SpawnEvent, { kind: 'spawned' }>): string {
  const index = /^key:map:.*:(\d+)(?:#2)?$/.exec(assignmentId ?? '')?.[1]
  return index === undefined ? label : label.slice(0, -`#${index}`.length)
}

/**
 * Every worker Runtime started before this check, in spawn order, read from the run's journal.
 * Worker output has no path into it. `tree` and `parent` name the check's own scope, so a check of a
 * maps item graph sees that item's workers, and no graph sees the workers inside another.
 */
export async function graphRunFacts(
  journal: Pick<SpawnJournal, 'loadTree'>,
  runId: string,
  check: { readonly rootId: NodeId; readonly parentId: NodeId; readonly nodeId: NodeId },
): Promise<GraphRunFacts> {
  const events = (await journal.loadTree(check.rootId)) ?? []
  // Every graph's edge rows are in the run's root tree, whichever tree its workers are in.
  const rows = check.rootId === runId ? events : ((await journal.loadTree(runId)) ?? [])
  const origins = new Map<NodeId, Extract<SpawnEvent, { kind: 'edge' }>['edge']>()
  // A worker's first row is the edge that started it; later ones are edges it left by.
  for (const row of rows)
    if (row.kind === 'edge' && !origins.has(row.id)) origins.set(row.id, row.edge)

  type Mutable = { -readonly [Key in keyof GraphExecutionFact]: GraphExecutionFact[Key] } & {
    materializations: ProfileMaterializationReceipt[]
    attempts: ExecutionBindingReceipt[]
  }
  const workers = new Map<NodeId, { fact: Mutable; runtime: string; seq: number }>()
  const own = events.find((event) => event.kind === 'spawned' && event.id === check.nodeId)
  for (const event of events) {
    if (event.kind !== 'spawned') continue
    if (event.parent !== check.parentId || event.id === check.nodeId) continue
    // A parallel branch may start a worker while this check reads; what it sees must not depend on that.
    if (own !== undefined && event.seq > own.seq) continue
    const origin = origins.get(event.id)
    workers.set(event.id, {
      runtime: event.runtime,
      seq: event.seq,
      fact: {
        node: origin?.to ?? spawnedNode(event),
        worker: event.id,
        ...(origin === undefined ? {} : { from: origin.from }),
        ...(origin?.sourceWorkers === undefined ? {} : { sources: origin.sourceWorkers }),
        status: 'running',
        materializations: [],
        attempts: [],
      },
    })
  }
  for (const event of events) {
    const fact = workers.get(event.id)?.fact
    if (fact === undefined) continue
    if (event.kind === 'materialized' || event.kind === 'seat-materialized')
      fact.materializations.push(event.receipt)
    else if (event.kind === 'execution-bound') fact.attempts.push(event.binding)
    else if (event.kind === 'settled') fact.status = event.status
    else if (event.kind === 'cancelled') fact.status = 'cancelled'
  }
  return {
    id: runId,
    executions: [...workers.values()]
      .sort((a, b) => a.seq - b.seq)
      .map(({ fact, runtime }) => {
        if (fact.materializations.length === 0)
          fact.materializations.push({
            status: 'unknown',
            runtime,
            reason:
              fact.status === 'running' ? 'executor-receipt-pending' : 'executor-did-not-report',
          })
        return fact
      }),
  }
}
