import type { AgentProfile } from '@tangle-network/agent-interface'
import type { ContinuityMode } from './coordination-messages'

/** A JSON scalar: what `equals` and `in` compare. */
export type JsonScalar = string | number | boolean | null

/** A count Runtime keeps per flow node. `settles` is the number of usable results the node has
 *  settled in this flow so far, the settle being routed included. A replayed flow re-walks the
 *  same settles in the same order, so the count is the same on a resume. */
export type RouteCounter = 'settles'

/** The budget fields a node or a maps edge may set; each merges over the per-worker default. */
export type RouteNodeBudget = Readonly<Record<string, unknown>>

/**
 * One condition over a flow node (default: the edge's source): a selection and exactly one test.
 *
 * The selection is the RFC 6901 `pointer` into the node's latest usable result, or the `counter`
 * Runtime keeps for the node. A node that has not settled matches nothing by pointer and counts 0.
 *
 * `equals` and `in` compare JSON scalars and need the pointer to resolve; `exists` tests whether it
 * resolves. `gt`, `gte`, `lt` and `lte` compare numbers: they hold only when the selected value is
 * a finite number, so a missing field or a string never passes a threshold.
 */
export type RouteMatch = { readonly node?: string } & (
  | { readonly pointer: string }
  | { readonly counter: RouteCounter }
) &
  (
    | { readonly equals: JsonScalar }
    | { readonly in: ReadonlyArray<JsonScalar> }
    | { readonly exists: boolean }
    | { readonly gt: number }
    | { readonly gte: number }
    | { readonly lt: number }
    | { readonly lte: number }
  )

/**
 * A seeded uniform choice a routes edge makes when it fires: one element of the array at `pointer`
 * in the latest usable result of `node` (default: the edge's source). The element's index is a pure
 * function of `seed`, the edge id and which firing of the edge it is, so a replay draws the same
 * element. The target's task carries `draw: { seed, firing, index, count, item }`; the traversal's
 * ledger row and journal event carry `draw: { seed, firing, index, count }`.
 */
export interface RouteDraw {
  readonly node?: string
  readonly pointer: string
  readonly seed: number
}

/** A route condition: one match, or every match of `all`. */
export type RouteWhen = RouteMatch | { readonly all: ReadonlyArray<RouteMatch> }

/** Where a fired route goes: the nodes to spawn (one, or every node of a fork at once), a gate
 *  that asks the caller, the end of the run, or a terminal result. */
export type RouteTarget =
  | {
      readonly nodes: ReadonlyArray<{
        readonly node: string
        readonly profile: AgentProfile
        /** The node's own budget, merged over the per-worker default at its spawn. */
        readonly budget?: RouteNodeBudget
      }>
    }
  | { readonly gate: string }
  | { readonly stop: string }
  | { readonly finish: string }

/** A vertex that is not an agent: reaching it asks the caller for one of `choices`. The edges
 *  leaving it match `{ pointer: '/choice', equals: <choice> }`, one edge per choice. */
export interface RouteGate {
  readonly id: string
  readonly question: string
  readonly choices: ReadonlyArray<string>
  /** The choice the run takes when nobody has answered `afterMs` after the gate was first reached.
   *  Omit = the gate waits until the run's own deadline. */
  readonly default?: { readonly choice: string; readonly afterMs: number }
}

/** What a gate asks its caller. `visit` is the 1-based count of times this run reached the gate;
 *  `evidence` is the evidence of the edge that reached it, with that edge's source. */
export interface GateRequest {
  readonly gate: string
  readonly visit: number
  readonly question: string
  readonly choices: ReadonlyArray<string>
  readonly evidence: Readonly<Record<string, unknown>>
  /** Identity of this question: what led to it and everything above. An answer is followed only by
   *  the question it was given to. */
  readonly digest?: string
  /** The choice an unanswered gate takes, and the ISO instant it takes it. */
  readonly default?: { readonly choice: string; readonly at: string }
}

/** Which question of a gate a ledger row is about. */
export interface RouteGateQuestion {
  readonly visit: number
  /** {@link GateRequest.digest}. Absent for a decision that Runtime 17 journaled. */
  readonly digest?: string
}

/** The answer to one gate visit: route on a choice, or end the run. `by` names who decided and
 *  rides the decision's ledger row. `note` is that person's feedback: it is journaled with the
 *  decision, and a choice hands it to the next node as `/note`. */
export type GateDecision =
  | {
      readonly kind: 'choose'
      readonly choice: string
      readonly by: string
      readonly note?: string
      /** Nobody answered in time: Runtime took the gate's default. */
      readonly defaulted?: true
    }
  | { readonly kind: 'stop'; readonly reason: string; readonly by: string; readonly note?: string }

/** The coordination layer's gate decider: the caller's decision, marked `replayed` when it came
 *  from the run journal instead of the caller, so its ledger row is not journaled twice. It settles
 *  once `signal` aborts: with undefined, or with an answer that was recorded just in time. */
export type DecideGate = (
  request: GateRequest,
  /** Aborted once the flow no longer waits for this answer. */
  signal?: AbortSignal,
) => Promise<(GateDecision & { readonly replayed?: boolean }) | undefined>

/** A decision's facts on its ledger row and journal twin. */
export type GateDecisionRecord = {
  readonly by: string
  readonly note?: string
  readonly defaulted?: true
} & ({ readonly choice: string } | { readonly stop: string })

/** A draw's facts on its ledger row and journal twin: everything `routeDrawIndex` needs beside the
 *  edge id, so one row verifies its own draw. */
export interface RouteDrawRecord {
  readonly seed: number
  /** Which firing of the edge drew, 1-based. A fork's rows share one firing and one draw. */
  readonly firing: number
  readonly index: number
  readonly count: number
}

/** One routes edge in coordination form. The edges leaving one node are tried in declaration
 *  order on each usable settle; the first whose `when` holds fires. A join (several `from` nodes)
 *  is the only edge leaving each of its members, carries no `when`, and fires once every member
 *  has settled usably since it last fired. */
export interface RouteOnSettleEdge {
  /** Stable edge identity carried on every `route` event and in every route spawn's key. */
  readonly edge: string
  /** The source by profile name, or every member of a join. */
  readonly from: ReadonlyArray<string>
  readonly to: RouteTarget
  /** A registry lens over the single from worker, run before the destination starts. */
  readonly analyst?: string
  /** Absent on the default edge, which is the last edge leaving its source. */
  readonly when?: RouteWhen
  /** Nodes whose latest usable result rides the target's task, and the only nodes other than
   *  `from` a match may read. A join's members ride it too. */
  readonly evidence: ReadonlyArray<string>
  /** Fired traversals beyond this are skipped and recorded `unpropagated`. */
  readonly maxTraversals: number
  /** How a node target continues: `'resume'` re-attaches to the target's latest settled session
   *  when it has one. */
  readonly continuity: ContinuityMode
  /** A seeded choice made on each traversal and handed to every node the edge starts. */
  readonly draw?: RouteDraw
}

/** One entry: a node Runtime spawns, with its task, when the manager's coordination opens. */
export interface RouteEntry {
  /** The ledger identity of this entry, `routes:entry-><node>`. */
  readonly edge: string
  /** The spawn key: `route:entry:<node>`, or `route:entry:<node>#<k>` for the k-th repeat. */
  readonly key: string
  readonly node: string
  readonly profile: AgentProfile
  readonly task: unknown
  /** The node's own budget, merged over the per-worker default at its spawn. */
  readonly budget?: RouteNodeBudget
}

/**
 * A flow: the coordination form of an AgentGraph with `entry`. Runtime spawns every entry when the
 * manager's coordination opens and routes every settle of a flow node, so the manager itself makes
 * no decision. Every spawn goes through the admission a `spawn_worker` call takes, carrying the
 * runtime-authored {@link RouteSpawnMarker}, so the pool, the pre-flight and node pinning judge it.
 *
 * Plain data, like a map route. Every spawn is keyed, so a restarted manager replays the flow from
 * its spawn journal: it walks the flow again from its entries, a key whose done settlement is on
 * disk returns that result without running, and the decider replays a journaled gate decision
 * instead of asking the caller again.
 */
export interface RouteFlow {
  readonly entries: ReadonlyArray<RouteEntry>
  readonly routes: ReadonlyArray<RouteOnSettleEdge>
  /** Gates a routes edge can reach. A flow with gates needs `CoordinationToolsOptions.decideGate`. */
  readonly gates?: ReadonlyArray<RouteGate>
  /** Nodes whose settles this flow routes, by profile name: entries, route targets, map joins. */
  readonly nodes: ReadonlyArray<string>
  /** Flow nodes with no outgoing routes edge and no outgoing maps edge: their usable settles are
   *  the run's output. */
  readonly terminals: ReadonlyArray<string>
}

/** The runtime marker on an entry or route spawn. */
export interface RouteSpawnMarker {
  /** The entry or routes edge that started this spawn. */
  readonly edge: string
  /** The node it starts. */
  readonly node: string
}

/**
 * One flow step, published as a record-only `route` event (the settle that caused it already woke
 * the manager):
 *
 * - `traversal`: an entry or a routes edge fired, or was skipped at its cap, or its spawn was
 *   refused, or a gate was decided (`gate` set; its edge is `gate:<id>`);
 * - `output`: a terminal node or a `finish` edge made this settle part of the run's output;
 * - `stopped`: a `stop` edge fired, a gate decided `stop`, or a flow node settled down or without a
 *   usable result where a route was needed, or a gate was undecided at the deadline, and the flow
 *   spawns nothing more;
 * - `unrouted`: a flow node's usable settle matched no edge (`unrouted`), or a fired edge named a
 *   node that still has a running worker (`target-live`); converging branches use a join.
 * - `analysis-attempt`: exact source trace admitted for a lens; its result is the correlated finding.
 */
export type RouteFlowEvent =
  | {
      readonly kind: 'analysis-attempt'
      readonly edge: string
      readonly assignmentId: string
      readonly traceRef: string
    }
  | {
      readonly kind: 'traversal'
      readonly edge: string
      readonly from: string
      readonly to: string
      readonly outcome: 'delivered' | 'unpropagated'
      readonly continuity: ContinuityMode
      /** Bytes of the task that crossed, or of the result a stop or finish took. */
      readonly bytes: number
      readonly reason?: string
      /** The spawned worker, when a node target started. */
      readonly workerId?: string
      /** The settled worker whose result fired the edge. Absent on an entry. */
      readonly sourceWorker?: string
      /** Concrete input attempts in declared order, including every member of a join. */
      readonly sourceWorkers?: readonly string[]
      /** A gate decision: who decided and what. `replayed` decisions are already journaled. */
      readonly gate?: GateDecisionRecord & { readonly replayed?: boolean }
      /** On a row into a gate, what it asks; on a decision's row, what was decided. */
      readonly question?: RouteGateQuestion
      /** Beside `gate`: the decision's number, and the worker whose result was routed last before. */
      readonly followed?: { readonly nth: number; readonly after: string }
      /** The seeded choice this traversal made: the edge's seed, the index drawn and the list's
       *  length. */
      readonly draw?: RouteDrawRecord
    }
  | {
      readonly kind: 'output'
      readonly node: string
      readonly workerId: string
      readonly result: unknown
      /** The finish edge, or absent for a terminal node. */
      readonly edge?: string
    }
  | {
      readonly kind: 'stopped'
      readonly code?: string
      readonly at: string
      readonly workerId: string
      readonly reason: string
      /** The stop edge or `gate:<id>`, or absent when a down or unusable settle or the deadline
       *  ended the flow. */
      readonly edge?: string
    }
  | {
      readonly kind: 'unrouted'
      readonly reason: 'unrouted' | 'target-live'
      readonly node: string
      readonly workerId: string
      readonly detail: string
      readonly result?: unknown
    }
