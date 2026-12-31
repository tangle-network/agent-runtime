import { keyConflictReason } from '../../mcp/tools/coordination-budget'
import type { NodeId, SpawnEvent } from './types'

/** The order in which earlier processes acted on what one journal tree holds. */
export interface RecordedOrder {
  /** Every settled worker, in the order its result was acted on. */
  readonly workers: ReadonlyArray<NodeId>
  /** Every gate decision, by its number `nth` in the order the flow followed them. `after` names the
   *  worker whose result was the last one routed before it. Runtime 17 followed a decision at the
   *  gate itself, before any other result, and wrote neither. */
  readonly decisions: ReadonlyArray<{
    readonly gate: string
    readonly visit: number
    readonly nth: number
    readonly after?: NodeId
  }>
  /** Every question a gate was asked. Runtime 17 left only its decisions, without a digest. */
  readonly questions: ReadonlyArray<{
    readonly gate: string
    readonly visit: number
    readonly digest?: string
  }>
}

type EdgeEvent = Extract<SpawnEvent, { kind: 'edge' }>

/**
 * Read the order a resume must repeat. Results are acted on in cursor order (`seq`), one at a time.
 * Runtime 17 replayed committed results in graph order instead, so a journal it resumed holds steps
 * built in that order: there the edge rows of the latest walk say what came first. A walk that ended
 * on a key conflict had the order wrong, and does not count.
 */
export function recordedOrder(events: ReadonlyArray<SpawnEvent>): RecordedOrder {
  const labels = new Map<NodeId, string>()
  const settledAt = new Map<NodeId, number>()
  const decisions: Array<RecordedOrder['decisions'][number]> = []
  const questions: Array<RecordedOrder['questions'][number]> = []
  const asked = (gate: string, question: { visit: number; digest?: string }): void => {
    if (!questions.some((known) => known.gate === gate && known.visit === question.visit))
      questions.push({ gate, ...question })
  }
  // One per process that walked the flow: its edge rows count from 0.
  const walks: Array<{ readonly routed: Set<NodeId>; refused: boolean }> = []
  for (const event of events) {
    if (event.kind === 'spawned') labels.set(event.id, event.label)
    else if (event.kind === 'settled' || event.kind === 'cancelled')
      settledAt.set(event.id, event.seq)
    // The run's own graph journals without `graph`.
    if (event.kind !== 'edge' || event.graph !== undefined) continue
    if (event.seq === 0 || walks.length === 0) walks.push({ routed: new Set(), refused: false })
    const walk = walks.at(-1) as (typeof walks)[number]
    if (event.gate !== undefined) {
      const { traversal: visit, followed } = event
      const gate = event.edge.from
      asked(gate, event.question ?? { visit })
      if (!decisions.some((known) => known.gate === gate && known.visit === visit))
        decisions.push({ gate, visit, ...(followed ?? { nth: decisions.length + 1 }) })
      continue
    }
    if (event.question !== undefined) asked(event.edge.to, event.question)
    if (event.reason?.startsWith(keyConflictReason) === true) walk.refused = true
    const routed = routedWorker(event, labels)
    if (routed !== undefined) walk.routed.add(routed)
  }
  let workers: NodeId[] = []
  for (const { routed, refused } of walks)
    if (!refused) workers = [...routed, ...workers.filter((id) => !routed.has(id))]
  workers = workers.filter((id) => settledAt.has(id))
  // A result that wrote no row of its own, as a join's member does, keeps its cursor place.
  const placed = new Set(workers)
  for (const [id, seq] of [...settledAt].sort((a, b) => a[1] - b[1])) {
    if (placed.has(id)) continue
    const next = workers.findIndex((other) => (settledAt.get(other) as number) > seq)
    workers.splice(next === -1 ? workers.length : next, 0, id)
  }
  return { workers, decisions: decisions.sort((a, b) => a.nth - b.nth), questions }
}

/** The worker whose result produced this row. A join's row names every member and not which settled
 *  last, and a step a gate started names none. */
function routedWorker(event: EdgeEvent, labels: ReadonlyMap<NodeId, string>): NodeId | undefined {
  const { from, to, sourceWorkers } = event.edge
  if (event.map !== undefined) return event.id
  if (sourceWorkers !== undefined) return sourceWorkers.length === 1 ? sourceWorkers[0] : undefined
  return from !== to && labels.get(event.id) === from ? event.id : undefined
}
