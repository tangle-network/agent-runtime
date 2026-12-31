/**
 * `runGraph` interprets a topology on `supervise()`. Nodes are canonical `AgentProfile`s, edges
 * carry versioned {@link PromptHandle} directives, and `deliverable` and one conserved `budget`
 * are mandatory. It does not schedule: `runAgentRounds` is not the substrate. A spawn's
 * `profile.name` is the node id, so a driver cannot add capabilities the node did not define.
 * Every delegates, analyzes, maps, or routes hop is an edge-ledger row (`delivered`, `stripped`,
 * `empty`, `unpropagated`, `failed`) on the result and in the journal. Edge text lives in the
 * prompt registry. A delegates edge at its traversal cap refuses. `continuity: 'resume'`
 * re-attaches to the node's latest settled session; ledger hops say `fresh`, `resume`, or `steer`.
 * A `maps` edge spawns one authorized item per selected array element and then the join, on the
 * same pool, with no model turn. With `entry` set, Runtime owns the root and fires `routes` on
 * settle (`graph-flow.ts`). An `analyzes` edge names a registry lens or a graph node, never a
 * delegates target, and an id in both places is refused.
 *
 * @experimental
 */

import { resolve } from 'node:path'
import { type AgentProfile, canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { AgentCandidateOutputArtifactPort } from '../../candidate-execution/types'
import type { DerivationLedger } from '../../durable/derive'
import { ConfigError, ValidationError } from '../../errors'
import type { AnalystRegistry } from '../../mcp/tools/coordination-analysts'
import type { MakeWorkerAgent } from '../../mcp/tools/coordination-contracts'
import type { MapItemFailurePolicy } from '../../mcp/tools/coordination-map-contracts'
import type { ContinuityMode } from '../../mcp/tools/coordination-messages'
import type {
  GateDecision,
  GateDecisionRecord,
  GateRequest,
  RouteDraw,
  RouteDrawRecord,
  RouteGate,
  RouteGateQuestion,
  RouteWhen,
} from '../../mcp/tools/coordination-route-contracts'
import { composeRuntimeHooks, type RuntimeHooks } from '../../runtime-hooks'
import { harnessRunsAgent } from '../harness-role'
import type { ToolLoopChat } from '../tool-loop'
import type { DeliverableSpec } from './completion-gate'
import {
  type PortableContinuationPolicy,
  portableContinuationPolicySchema,
} from './continuation-data'
import { runtimeFlowBrain } from './flow-brain'
import { graphExecutionOptions } from './graph-backend'
import { closeGates, gateAsker, shelveGate, takeUpGate } from './graph-decisions'
import { bindGraphDeriveNodes, type GraphNodeDerive } from './graph-derive'
import {
  createFlowRun,
  flowRootProfile,
  GraphRouteError,
  journaledGateDecider,
  routeFlowOf,
  validateFlowGraph,
} from './graph-flow'
import { createGraphOverlay } from './graph-overlay'
import {
  graphRootProfile,
  type RootValidatedGraph,
  type ValidatedGraph,
  validateGraphTopology,
} from './graph-topology'
import type { PeerMailLimits } from './peer-mail'
import { kernelPromptRegistry, type PromptHandle, type PromptRegistry } from './prompt-registry'
import { createFileRunContext, createInMemoryRunContext, withRunContext } from './run-context'
import { detachedSnapshot } from './snapshot'
import {
  bindGraphCheckNodes,
  bindGraphCommand,
  type GraphCheckNode,
  type GraphCheckPlacement,
  type GraphCheckProcess,
  type GraphCommandCheck,
  type GraphFromStoredOptions,
} from './stored-graph-check'
import {
  profileGuidanceComposer,
  type SuperviseOptions,
  supervise,
  superviseWithTestBrain,
} from './supervise'
import type { Budget, NodeId, ResultBlobStore, SpawnJournal, SupervisedResult } from './types'

export type { MapItemFailurePolicy } from '../../mcp/tools/coordination-map-contracts'
export type {
  GateDecision,
  GateRequest,
  JsonScalar,
  RouteCounter,
  RouteDraw,
  RouteDrawRecord,
  RouteGate as GraphGate,
  RouteMatch,
  RouteWhen,
} from '../../mcp/tools/coordination-route-contracts'
export { routeDrawIndex } from '../../mcp/tools/coordination-route-match'
export { GraphRouteError } from './graph-flow'
export { defaultEdgeTraversalCap } from './graph-topology'

// ── The algebra ────────────────────────────────────────────────────────────────

/** A graph node: an id and a canonical `AgentProfile`. The profile is the ONLY way a node is
 *  described — its `prompt.systemPrompt` is the standing role (the 0.117 canonical resolution;
 *  never a legacy top-level-only reduction), its tools/mcp/resources are its capabilities. */
export interface GraphNode {
  readonly id: NodeId
  readonly profile: AgentProfile
  /** A check node: Runtime runs this command instead of an agent (flow graphs only). Its profile is
   *  `{ name: id }`; `graphFromStored` writes both. */
  readonly check?: GraphCheckNode
  /** This node's own reservation from the conserved pool, merged over the per-worker default each
   *  time Runtime spawns it: as an entry, a routes target, a maps item (under the edge's
   *  `itemBudget`) or a maps join. A delegates target's reservation is its driver's `spawn_worker`
   *  argument, so a budget there is refused, and a check node spends none. */
  readonly budget?: Partial<Budget>
  /** Memoize this node through `RunGraphOptions.derivations` (flow graphs only): a spawn whose
   *  key a run already published replays that result and spends nothing. */
  readonly derive?: GraphNodeDerive
}

export type GraphEdge =
  /** Work flows down. The delegation directive is DATA → versionable, sweepable, optimizable.
   *  Each spawn of `to` by `from` — and each mid-run steer from `from` to a live `to` worker —
   *  is one traversal. */
  | {
      readonly kind: 'delegates'
      readonly from: NodeId
      readonly to: NodeId
      readonly directive: PromptHandle
      /** Cyclic-graph backstop: traversals beyond this REFUSE (fail loud). Default
       *  {@link defaultEdgeTraversalCap}. */
      readonly maxTraversals?: number
      /** Default continuity for this edge's SPAWN traversals. `'resume'` makes every spawn after
       *  the node's first re-attach to its most recent SETTLED worker: a NEW live worker whose
       *  spawn context carries `resume: { ofWorker, sequence }` for the executor seam, spending
       *  from the same conserved pool — the node's first spawn is effectively `'fresh'`, and a
       *  spawn while a prior worker is still live refuses loudly (steer is the live channel).
       *  The driver's per-call `spawn_worker` `continuity` argument overrides either way. Omit =
       *  `'fresh'` (today's behavior, byte-identical). Caps count resumes exactly like fresh
       *  spawns. */
      readonly continuity?: ContinuityMode
    }
  /** Findings flow anywhere: an analyst over N nodes' settled traces, delivered to ONE node.
   *  With a LENS analyst the directive wraps the findings for the recipient; with a NODE analyst
   *  the directive is the analyst agent's task and the findings are its settle output.
   *  In a flow, a registered lens analyzes one source and starts the destination with its findings. */
  | {
      readonly kind: 'analyzes'
      /** The analyst REFERENCE, in one of two forms: a lens id resolved against
       *  `RunGraphOptions.analysts` (environment), or the id of a graph NODE with no delegates
       *  edge pointing at it — then each matching settle spawns that node's pinned profile as a
       *  tool-equipped analyst WORKER (same spawn machinery, conserved budget, trace join) whose
       *  task is this edge's directive plus the settled worker's trace evidence and whose settle
       *  output is the findings. An id that is both a node and a registry lens is refused. */
      readonly analyst: string
      readonly over: ReadonlyArray<NodeId>
      readonly to: NodeId
      readonly directive: PromptHandle
      /** Traversals beyond this are ledgered as exhausted (`unpropagated`). In a flow the cap
       *  also prevents invoking the lens or starting the destination. */
      readonly maxTraversals?: number
    }
  /**
   * Fan-out over a list that exists only at run time, then one join. When `from` settles `done`,
   * the array at `pointer` in its result is expanded: each element becomes the TASK of one item
   * run, at most `concurrency` at a time, and once every item settled the `join` node runs with
   * `{ map, source, items, results: [{ index, item, result }], failures: [{ index, item, outcome,
   * reason }] }`, results in item order. The runtime spawns the items and the join (`from`'s
   * driver spends no turn on them) through the same authorized spawn path a delegates spawn
   * takes: each item reserves its budget from the one conserved pool and is pinned to the edge's
   * profile, so an item's content can never choose what runs.
   *
   * An item is either the node `to` (its pinned profile plus this edge's directive) or the nested
   * `graph`, started per item exactly as `run_graph` starts a graph. Refusals are loud and
   * ledgered, and the driver is woken with them: a pointer that does not resolve to an array, more
   * elements than `maxItems`, or a `concurrency` the run's worker-slot bound can never honor.
   * `concurrency` otherwise THROTTLES (items wait for a free place); it never refuses an item.
   *
   * An edge rather than a node-level spec, because every kernel invariant a map must keep already
   * attaches to edge traversal: pinning admits only the edge's item and join nodes (the spawn
   * context carries a runtime-authored `map` marker), each item is admitted like a spawn and
   * reserves from the conserved pool, each item settles under its own deliverable check, and each
   * expansion, item and join is a ledger row with its journal twin. Topology stays static; only the
   * traversal count is dynamic, so validation and the one-node-one-profile rule are unchanged.
   */
  | {
      readonly kind: 'maps'
      /** The source node: a delegates target, or the join of another maps edge. Each of its `done`
       *  settles expands the map once. */
      readonly from: NodeId
      /** RFC 6901 JSON pointer into `from`'s settled result (`''` is the whole result). */
      readonly pointer: string
      /** The item node, run once per element with the element as its task. Exactly one of `to`
       *  and `graph`. Reachable only through this edge: never a delegates target. */
      readonly to?: NodeId
      /** A graph run per element as one subtask, through the `run_graph` path. */
      readonly graph?: GraphTopology
      /** Receives the ordered results once every item settled. Reachable only through this edge. */
      readonly join: NodeId
      /** The item directive, appended to the item node's instructions per traversal. */
      readonly directive: PromptHandle
      /** Lists longer than this are refused before any item runs. */
      readonly maxItems: number
      /** How many items run at once. */
      readonly concurrency: number
      readonly onItemFailure: MapItemFailurePolicy
      /** Each item's budget, merged over the per-worker default as `spawn_worker`'s `budget` is. */
      readonly itemBudget?: Partial<Budget>
    }
  /**
   * A route in a flow graph (one with `entry`): Runtime traverses it when `from` settles, so no
   * root decides the order, the branch, the repair loop or the stop. On each usable settle of
   * `from` its outgoing routes edges are tried in declaration order and the first whose `when`
   * holds fires; an edge without `when` is the default branch and comes last. A node target is
   * spawned with `{ from: { node, result }, evidence: { [id]: latest usable result } }` (a join's
   * target with `{ from: { nodes }, evidence }`, see below) and the directive appended to its pinned instructions; `{ stop }` ends the run with no winner and
   * `GraphResult.stopped`; `{ finish }` makes this settle part of the run's output.
   *
   * A fork lists two or more nodes in `to`: one traversal spawns each of them at once, each under
   * its own key `route:<edge id>#<traversal>:<node>`. A join lists two or more nodes in `from`: it
   * fires once every member has settled usably since it last fired, and the target's task is
   * `{ from: { nodes: <members in declared order> }, evidence }` with each member's latest result
   * in `evidence`, so it does not depend on which member settled last and a resumed run derives the
   * same task. A routes edge that spawns a node with a settled worker in this flow (a back edge)
   * names that node's latest settled worker as the spawn's `successorOf`. A join carries no `when`, and it is the only routes edge
   * leaving each of its members. A route into a node that still has a running worker throws
   * {@link GraphRouteError} with reason `target-live`: converging branches use a join.
   */
  | {
      readonly kind: 'routes'
      readonly from: NodeId | ReadonlyArray<NodeId>
      readonly to:
        | NodeId
        | ReadonlyArray<NodeId>
        | { readonly stop: string }
        | { readonly finish: string }
      readonly directive: PromptHandle
      /** Absent on the default edge and on every join. A match reads `from` unless it names a node
       *  in `evidence`. */
      readonly when?: RouteWhen
      /** Nodes whose latest usable result, and gates whose latest decision, ride the target's task. */
      readonly evidence?: ReadonlyArray<NodeId>
      /** Traversals beyond this are skipped (ledgered `unpropagated`) and matching continues with
       *  the next edge. Default {@link defaultEdgeTraversalCap}. Every routes cycle, each subcycle
       *  included, must cross an edge that sets it. */
      readonly maxTraversals?: number
      /** `'resume'` re-attaches each spawn of the target to its latest settled session. Omit =
       *  `'fresh'`. */
      readonly continuity?: ContinuityMode
      /** A seeded uniform choice among the elements of a settled list, made each time the edge
       *  fires and handed to its target as `task.draw = { seed, firing, index, count, item }`. The
       *  index is a pure function of the seed, the edge id and which firing of the edge it is
       *  ({@link routeDrawIndex}), and the row of the traversal carries it. A join names the
       *  `node` it draws from. */
      readonly draw?: RouteDraw
    }

/** A topology without the run's own budget and deliverable: the form a `maps` edge runs per item,
 *  as `run_graph` runs it. With `entry` it is a flow graph. Inside a maps item, the item value is
 *  the task of every entry whose task is the placeholder `{ item: true }`; a down settle inside the item ends
 *  that item only, and the maps edge's `onItemFailure` decides the join. */
export interface GraphTopology {
  readonly nodes: ReadonlyArray<GraphNode>
  readonly edges: ReadonlyArray<GraphEdge>
  readonly entry?: AgentGraph['entry']
  readonly perWorker?: Budget
  /** Refused here: a maps item's graph and a `run_graph` subtask have no `decideGate`. */
  readonly gates?: AgentGraph['gates']
}

export interface AgentGraph {
  /** Preserve fully bound literal data when serializing a hydrated graph. */
  readonly triggerBindings?: readonly []
  readonly nodes: ReadonlyArray<GraphNode>
  readonly edges: ReadonlyArray<GraphEdge>
  /** Termination is mandatory, not optional: the independent completion oracle. */
  readonly deliverable: DeliverableSpec<unknown> & {
    readonly checkRef?: string
    readonly command?: GraphCommandCheck
    readonly when?: RouteWhen
  }
  /** One conserved pool across the whole graph — cycles without conservation never terminate. */
  readonly budget: Budget
  /** Default child reservation drawn from the graph's conserved pool. */
  readonly perWorker?: Budget
  /** Setting it makes this a FLOW graph: Runtime spawns every entry at once, each with its task,
   *  and traverses `routes` edges itself. No node is a root and no caller brain runs; the run's
   *  output is `{ [node]: latest usable result }` over its terminal nodes and `finish` sources,
   *  judged by `deliverable`. A stored route check (`checkRef: 'route'`) may also name a
   *  non-terminal node: its condition reads that node's latest delivered output, while the output
   *  stays terminal-only. */
  readonly entry?: ReadonlyArray<{ readonly node: NodeId; readonly task: unknown }>
  /** Flow-graph vertices that are not agents: a routes edge into one asks a person, and one edge
   *  per choice leaves it, matching `{ pointer: '/choice', equals: <choice> }`. The answer comes
   *  from the run directory (`answerGate`), `RunGraphOptions.decideGate` or the gate's `default`,
   *  whichever is first; the flow's other branches keep running meanwhile. A `finish` leaving a gate
   *  outputs `{ [gate]: { choice, by, note?, defaulted? } }`. */
  readonly gates?: ReadonlyArray<RouteGate>
  /** Where nodes run: `cwd` (default) is the run's working directory; `fresh` is a new empty
   *  directory the run owns, which the host creates and passes as that working directory
   *  (`graphWorkspace`). */
  readonly workspace?: 'cwd' | 'fresh'
  /** The authored root's continuation; a flow has no root manager. */
  readonly continuation?: PortableContinuationPolicy
  /** Worker-to-worker mail for this graph's run, with its limits as data. Each limit is a named
   *  setting and `0` or absent leaves it unlimited. The graph owns the value: a caller's
   *  `RunGraphOptions.peerMail` beside it is refused. Mail needs a harness-driven root, so a flow
   *  graph (whose root is Runtime's) is refused. */
  readonly peerMail?: { readonly limits?: Partial<PeerMailLimits> }
}

// ── The edge ledger ────────────────────────────────────────────────────────────

/** `failed` is a maps item or join that ran and settled without a usable result (down, or
 *  rejected by its deliverable check); a traversal that never reached a worker is `unpropagated`. */
export type EdgeDeliveryOutcome = 'delivered' | 'stripped' | 'empty' | 'unpropagated' | 'failed'

/** How one ledgered hop CONTINUED: a spawn traversal stamps its effective spawn mode
 *  (`'fresh'` | `'resume'`), and every mid-run delivery into an already-live recipient — a
 *  driver steer leg and every analyzes delivery (routed steer or driver-destined finding) —
 *  stamps `'steer'`. Zero ambiguity: every row carries exactly one of the three. */
export type TraversalContinuity = ContinuityMode | 'steer'

/** One recorded edge traversal — the in-memory row; the journal twin is the `edge` SpawnEvent. */
export interface EdgeTraversal {
  /** Stable edge id: `delegates:<from>-><to>`, `analyzes:<analyst>:<over…>-><to>`,
   *  `maps:<from>-><to | graph>-><join>`, `routes:<from>#<ordinal>-><to | stop:<reason> |
   *  finish:<reason>>`, or `routes:entry-><node>` for an entry. */
  readonly edge: string
  readonly kind: 'delegates' | 'analyzes' | 'maps' | 'routes'
  readonly from: string
  readonly to: string
  /** The resolved directive reference (`<surface>/v<n>`). */
  readonly directive: string
  /** 1-based per-edge ordinal. */
  readonly traversal: number
  readonly outcome: EdgeDeliveryOutcome
  /** How this hop continued — see {@link TraversalContinuity}. */
  readonly continuity: TraversalContinuity
  /** Bytes of directive + payload that actually crossed the edge. */
  readonly bytes: number
  readonly reason?: string
  /** Settled attempts that fired this route, in the order declared by the graph. */
  readonly sourceWorkers?: readonly string[]
  /** The concrete worker node id, once known. A maps expansion names the source worker. */
  readonly workerId?: string
  /** Present on maps rows: the expansion of the source's list, one item by its index, or the
   *  join. */
  readonly map?: { readonly phase: 'expand' | 'item' | 'join'; readonly index?: number }
  /** Present on a gate's decision row (`gate:<id>`, `traversal` = visit): who decided, and what. */
  readonly gate?: GateDecisionRecord
  /** On a row into a gate, what it asks; on a `gate:<id>` row, what was decided or is not used. */
  readonly question?: RouteGateQuestion
  /** Beside `gate`: the decision's number, and the worker whose result was routed last before. */
  readonly followed?: { readonly nth: number; readonly after: string }
  /** Present on a routes row whose edge draws: the seed, which firing of the edge drew, the index
   *  drawn and the list's length. */
  readonly draw?: RouteDrawRecord
}

/** A delegates edge exhausted its traversal cap and the run produced no winner: the cap, not the
 *  task, ended it. Carries the full evidence so failing loud loses nothing. */
export class GraphEdgeCapError extends Error {
  readonly exhaustedEdges: ReadonlyArray<string>
  readonly ledger: ReadonlyArray<EdgeTraversal>
  readonly result: SupervisedResult<unknown>
  constructor(
    exhaustedEdges: ReadonlyArray<string>,
    ledger: ReadonlyArray<EdgeTraversal>,
    result: SupervisedResult<unknown>,
  ) {
    super(
      `runGraph: edge traversal cap exhausted on ${exhaustedEdges.join(', ')} and the run ` +
        'delivered no winner — the cap (the cyclic-graph backstop), not the task, ended this run. ' +
        'Raise maxTraversals on the edge or fix the cycle; the full edge ledger and the ' +
        'supervised result ride on this error.',
    )
    this.name = 'GraphEdgeCapError'
    this.exhaustedEdges = exhaustedEdges
    this.ledger = ledger
    this.result = result
  }
}

// ── Options / result ───────────────────────────────────────────────────────────

/**
 * Every `SuperviseOptions` key, partitioned by what `runGraph` does with it.
 *
 * `runGraph` starts one `supervise()` run, so every option that run honors is a graph option too
 * unless the graph itself owns the value. This used to be an opt-in list written by hand, and the
 * hand lost: 25 of 49 keys never reached `supervise()` from a graph, including `childSettleGraceMs`
 * (a root-driver failure tore down children that had ALREADY computed the deliverable) and
 * `driverRetry` (agent-runtime#963). Each absence was discovered by losing a run.
 *
 * The four lists below must cover `keyof SuperviseOptions` exactly. `everySuperviseOptionIsClassified`
 * below fails to COMPILE, naming the offender, when a key belongs to none of them — so the next
 * option added to `supervise()` cannot go missing here silently. It has to be classified, and
 * classifying it as forwarded is one word.
 */

/** The graph derives these from the `AgentGraph` itself; a caller value would be overwritten. */
const GRAPH_OWNED_SUPERVISE_OPTIONS = [
  'rootDriverFromBackend',
  'resolveSpawnProfile',
  'budget',
  'deliverable',
  'makeWorkerAgent',
  'analyzeOnSettle',
  'mapOnSettle',
  // A flow graph's entries and routes edges; its runtime-owned root runs them.
  'routeFlow',
  // A flow graph's check nodes, bound from `checkPlacement` or the run's working directory.
  'checkNodes',
  // A flow graph's derive nodes, bound to `RunGraphOptions.derivations`.
  'deriveNodes',
  'continuityByProfile',
  // A graph pins every node and its delegation edges; a node never gains spawn rights it lacks.
  'inheritSpawnRights',
  // The graph's own directive `registry`, which its maps items and `run_graph` subtasks resolve against.
  'promptRegistry',
] as const

/** Caller-facing on `RunGraphOptions`, but the graph wraps or defaults the value before it goes in:
 *  `hooks` composes with the graph's own spawn-binding hook, `authorizeMessage` is wrapped so a
 *  narrowed instruction ledgers `stripped`, `authorizeSpawn` runs AFTER the graph has pinned the
 *  node (so a product sees the canonical profile, never the driver's stub), `makeLeafAgent` is the
 *  caller's leaf override slotted under the graph's pinning, `analysts` supplies lens bindings,
 *  and `journal`/`blobs`/`runId` get graph defaults. */
const GRAPH_TRANSFORMED_SUPERVISE_OPTIONS = [
  'onCoordinationEvent',
  'hooks',
  'authorizeMessage',
  'authorizeSpawn',
  'makeLeafAgent',
  'analysts',
  'journal',
  'blobs',
  'runId',
  // Replays a journaled decision before asking the caller.
  'decideGate',
] as const

/** Not reachable from a graph, with the reason. `registry` is a NAME COLLISION, not a policy:
 *  `RunGraphOptions.registry` is the directive `PromptRegistry` and `SuperviseOptions.registry` is
 *  the `SuperviseRegistry` name→value table. Two different types under one name; the graph's wins.
 *  Giving the supervise one a graph channel means renaming a public option, so it is recorded here
 *  rather than silently dropped. */
const GRAPH_REFUSED_SUPERVISE_OPTIONS = ['registry'] as const

/**
 * Forwarded to the root `supervise()` VERBATIM. Everything not owned, transformed, or refused
 * above belongs here — the default is "a graph honors it", not "someone remembered to add it".
 */
const GRAPH_FORWARDED_SUPERVISE_OPTIONS = [
  'parking',
  'backend',
  // Forwarded: composes guidance into the root and into profiles a manager authors. The graph also
  // composes each PINNED node profile, because pinning replaces the composed `{ name }` stub.
  'profileGuidance',
  // Forwarded, not graph-owned: a graph pins WHICH nodes run, never who answers a question one of
  // them raises. Without it a graph run's `ask_parent` would always report `no-parent` even when
  // the caller wired an inbox.
  'escalateQuestion',
  'rootHandle',
  'signal',
  'execution',
  'resolveDeliverable',
  'coordination',
  'peerMail',
  'peerAudit',
  'traceTools',
  'driverBackend',
  'profileSecurity',
  'authorizeSpawn',
  'router',
  'driveHarness',
  'selectSeat',
  'useProfilePrimarySeat',
  'driverRetry',
  'onDriverAttempt',
  'continuation',
  'childSettleGraceMs',
  'teardownConfirmMs',
  'retainedResume',
  'retainedAtSettlement',
  'retainRestorePoint',
  'resolveDriveHarness',
  'driveHarnessMaterialization',
  'resolveSupervisorTools',
  'servesToolNames',
  'extraTools',
  'executeExtraTool',
  'recoverExecutor',
  'perWorker',
  'reservationPolicy',
  'deadlineCheckIn',
  'budgetStopHoldMs',
  'judgeWorker',
  'workerSlots',
  'environmentPlaces',
  'watchWorkers',
  'stallAfterMs',
  'wake',
  'runDir',
  'resume',
  'segment',
  'runContext',
  'steerDir',
  'stopRule',
  'onProgressStop',
  'maxDepth',
  'maxTurns',
  'compaction',
  'now',
  'allowedModels',
  'finalizer',
  'otel',
  // Forwarded: every node of the graph runs inside the root's run, so its limits are the graph's.
  'runtimeLimits',
  // Forwarded: the registry a manager's `run_graph` resolves stored graphs against. A node of this
  // graph cannot start another graph (pinning refuses it), so it matters to no node here.
  'graphRegistry',
] as const

type ClassifiedSuperviseOption =
  | (typeof GRAPH_OWNED_SUPERVISE_OPTIONS)[number]
  | (typeof GRAPH_TRANSFORMED_SUPERVISE_OPTIONS)[number]
  | (typeof GRAPH_REFUSED_SUPERVISE_OPTIONS)[number]
  | (typeof GRAPH_FORWARDED_SUPERVISE_OPTIONS)[number]

/**
 * Every key `RunGraphOptions` accepts, as data: the forwarded and transformed `SuperviseOptions`
 * keys, the name-colliding `registry`, and the graph's own `brain`. `GRAPH_OWNED_SUPERVISE_OPTIONS`
 * is deliberately absent — a caller value for one of those is overwritten by the graph, so it is
 * refused by name rather than discarded.
 *
 * The assignment below fails to COMPILE, naming the key, when `RunGraphOptions` declares something
 * this list does not carry.
 */
const runGraphOptionKeys = [
  ...GRAPH_FORWARDED_SUPERVISE_OPTIONS,
  ...GRAPH_TRANSFORMED_SUPERVISE_OPTIONS,
  ...GRAPH_REFUSED_SUPERVISE_OPTIONS,
  'brain',
  'checkPlacement',
  'checkProcess',
  'checkArtifacts',
  'trigger',
  'derivations',
] as const

type UnlistedRunGraphOption = Exclude<keyof RunGraphOptions, (typeof runGraphOptionKeys)[number]>
const everyRunGraphOptionIsListed: UnlistedRunGraphOption extends never
  ? true
  : UnlistedRunGraphOption = true
void everyRunGraphOptionIsListed

const runGraphOptionKeySet: ReadonlySet<string> = new Set<string>(runGraphOptionKeys)
const graphOwnedOptionKeySet: ReadonlySet<string> = new Set<string>(GRAPH_OWNED_SUPERVISE_OPTIONS)

/**
 * Refuse an option key the graph would not read, naming it and saying which kind it is.
 *
 * A graph-owned key is the sharper case: it type-checks against a widened `SuperviseOptions`
 * value, the graph derives its own value and overwrites the caller's, the run succeeds, and the
 * capability the caller asked for is not there. The rename of the leaf seam from `makeWorkerAgent`
 * to `makeLeafAgent` is the shape of the failure — the old name stayed a valid `SuperviseOptions`
 * key AND a graph-owned one, so a caller that kept passing it got a run with no leaf override and
 * no complaint.
 */
function assertRunGraphOptionKeys(opts: RunGraphOptions): void {
  const graphOwned: string[] = []
  const unknown: string[] = []
  for (const key of Object.keys(opts)) {
    if (runGraphOptionKeySet.has(key)) continue
    if (graphOwnedOptionKeySet.has(key)) graphOwned.push(key)
    else unknown.push(key)
  }
  if (graphOwned.length > 0) {
    throw new ConfigError(
      `runGraph: ${graphOwned.sort().join(', ')} — the graph derives this from the AgentGraph ` +
        'itself, so a caller value is overwritten and the capability it asks for would silently ' +
        'be absent',
    )
  }
  if (unknown.length > 0) {
    throw new ConfigError(
      `runGraph: unknown option ${unknown.sort().join(', ')} — no reader consults that name, so ` +
        'the value would be discarded and the capability it asks for would silently be absent',
    )
  }
}

/** A `SuperviseOptions` key in none of the four lists makes this assignment fail, and the compiler
 *  error names the key. Classify it — `GRAPH_FORWARDED_SUPERVISE_OPTIONS` is usually the answer. */
type UnclassifiedSuperviseOption = Exclude<keyof SuperviseOptions, ClassifiedSuperviseOption>
const everySuperviseOptionIsClassified: UnclassifiedSuperviseOption extends never
  ? true
  : UnclassifiedSuperviseOption = true
void everySuperviseOptionIsClassified

/** `backend` and `driverBackend` keep graph-specific documentation below.
 *
 * Do not inherit and redeclare them through an indexed access type.
 * TypeScript 7 correctly treats `SuperviseOptions['backend']` as including `undefined`, which makes
 * that redeclaration wider than the exact optional property inherited from `SuperviseOptions`.
 */
type GraphInheritedSuperviseOption = Exclude<
  (typeof GRAPH_FORWARDED_SUPERVISE_OPTIONS)[number],
  'backend' | 'driverBackend'
>

/** Copy every forwarded option the caller actually set. Absent stays absent: `supervise()` and the
 *  graph must not disagree about what "unset" means. */
function forwardedSuperviseOptions(
  opts: RunGraphOptions,
): Pick<SuperviseOptions, (typeof GRAPH_FORWARDED_SUPERVISE_OPTIONS)[number]> {
  const forwarded: Record<string, unknown> = {}
  for (const key of GRAPH_FORWARDED_SUPERVISE_OPTIONS) {
    const value = (opts as Record<string, unknown>)[key]
    if (value !== undefined) forwarded[key] = value
  }
  return forwarded as Pick<SuperviseOptions, (typeof GRAPH_FORWARDED_SUPERVISE_OPTIONS)[number]>
}

/**
 * Options for one `runGraph` run.
 *
 * Extends every forwarded `SuperviseOptions` key, so a graph honors what a `supervise()` run
 * honors WITHOUT anyone restating it here. Only the graph-specific members and the ones whose
 * graph semantics differ are declared below; everything else inherits its type AND its
 * documentation from `SuperviseOptions`, which is the one owner of both.
 */
export interface RunGraphOptions extends Pick<SuperviseOptions, GraphInheritedSuperviseOption> {
  /** The backend drives managed flow nodes and supplies the default worker executor.
   *  A custom `makeLeafAgent` overrides leaf execution only. The backend still receives
   *  the graph JSON contract for managed nodes, including workers with coordination tools
   *  or execution seats. Supply at least one of `backend` and `makeLeafAgent`. */
  readonly backend?: Exclude<SuperviseOptions['backend'], undefined>
  /** WHERE the ROOT node's harness brain runs — forwarded to `supervise()` verbatim (see
   *  `SuperviseOptions.driverBackend`). Needed when the root node's profile declares an external
   *  harness (`codex`, `claude-code`, `opencode`): that root is driven by the harness, not by the
   *  router brain, and automatic execution supports a local `bridge`. Unlike `supervise()`, this
   *  does NOT default to `backend`: a graph's `backend` places WORKER nodes, so the root driver
   *  is selected only by this field. Omit = no harness driver, which is correct for a root whose
   *  `profile.harness` is omitted or `cli-base` (that root runs on the router brain). */
  readonly driverBackend?: Exclude<SuperviseOptions['driverBackend'], undefined>
  /** Leaf-execution override (offline tests / advanced). `runGraph` still owns node pinning,
   *  directive delivery, and the edge ledger AROUND this seam — only the leaf `act` is yours.
   *  Slots INSIDE the kernel's authorized path (`SuperviseOptions.makeLeafAgent`), so a node that
   *  declares the spawn tool still becomes a nested supervisor even under an offline leaf. */
  readonly makeLeafAgent?: MakeWorkerAgent
  /** The ROOT driver's inference seam — a caller-owned `ToolLoopChat` that makes every root
   *  model call. Use it when the root's decisions must be caller-owned orchestration (a
   *  deterministic conversation driver, a persona loop with its own LLM calls) rather than a
   *  router-derived model call. The graph machinery around the seam is unchanged: node pinning,
   *  directive delivery, the edge ledger, and the journal twin all run the same shipped path,
   *  and the root profile keeps prompt control (`prompt-control-execution` materialization —
   *  `systemPrompt`/`instructions` still apply). What moves to the caller with the brain:
   *  model selection and provider-identity validation (`expectedModel` cannot be enforced on a
   *  call the runtime did not place) and per-turn usage reporting (a brain that reports no
   *  usage meters nothing into the pool). Omit = the router brain derived from the root
   *  profile — the unchanged default. Mutually exclusive with `driverBackend`, and refused
   *  when the root profile declares an external harness (that root is driven BY the harness). */
  readonly brain?: ToolLoopChat
  /** Caller-side runtime hooks (telemetry, policy, product extensions). Composed AFTER the
   *  graph's own spawn-binding hook on the SAME event stream — the graph never swallows the
   *  seam supervise() exposes. */
  readonly hooks?: RuntimeHooks
  /** Commit each product coordination record before graph routing and flow observation. */
  readonly onCoordinationEvent?: NonNullable<SuperviseOptions['onCoordinationEvent']>
  /** The analyst lens registry `analyzes` edges resolve against. ENVIRONMENT — needed only for
   *  lens analysts; an analyzes edge naming a graph NODE as its analyst needs no registry. */
  readonly analysts?: AnalystRegistry
  /** Answers a flow gate while the process holds the run; the wait counts against its deadline.
   *  ENVIRONMENT, like `analysts`. With `runDir`, any process may answer first through
   *  `answerGate`; a gate with a `default` answers itself when that is due. Called for one gate at a
   *  time, so two open gates never prompt together; `signal` aborts once this answer is no longer
   *  wanted. A callback that only tells a person returns undefined, which leaves the answer to the
   *  other channels. */
  readonly decideGate?: (
    request: GateRequest,
    signal: AbortSignal,
  ) => Promise<GateDecision | undefined>
  /** Directive registry. Default: the seeded kernel registry (`kernelPromptRegistry()`).
   *
   *  NOT `SuperviseOptions.registry`, which is the `SuperviseRegistry` name→value table for
   *  code-valued options. The two share a name and nothing else, and this one wins here — see
   *  `GRAPH_REFUSED_SUPERVISE_OPTIONS`. */
  readonly registry?: PromptRegistry
  /** The run journal the edge ledger and every spawn/settle ride. Default: in-memory. */
  readonly journal?: SpawnJournal
  readonly blobs?: ResultBlobStore
  readonly runId?: string
  /** Product authority over every steer/answer instruction (the filter seam). `runGraph` observes
   *  what it CHANGES: a narrowed instruction ledgers its steer traversal as `stripped`. */
  readonly authorizeMessage?: SuperviseOptions['authorizeMessage']
  /** Where check nodes run: a fresh Sandbox box per check, created by `client` on the check account,
   *  from each node's `environment`. Absent = locally, in the run's working directory (a loopback
   *  Bridge `cwd` or a `cli-in-place` workspace). */
  readonly checkPlacement?: GraphCheckPlacement
  /** Trusted process executor for a workspace already isolated by the evaluator. */
  readonly checkProcess?: GraphCheckProcess
  /** Trusted readable artifact store for declared check outputs, retained before box cleanup. */
  readonly checkArtifacts?: AgentCandidateOutputArtifactPort
  /** Structured event data for GRAPH_INPUT; bound to the run's task identity, never a shell slot. */
  readonly trigger?: GraphFromStoredOptions['trigger']
  /** The derivation ledger the graph's `derive` nodes memoize through, shared across runs. Required
   *  when a node declares `derive`. */
  readonly derivations?: DerivationLedger
}

export interface GraphResult<Out = unknown> {
  readonly result: SupervisedResult<Out>
  /** Every edge traversal, in occurrence order — the observable-edge contract. */
  readonly ledger: ReadonlyArray<EdgeTraversal>
  /** Edge ids whose traversal cap was hit — analyzes exhaustion included (observable here, never
   *  a refusal). A DELEGATES cap paired with a `no-winner` result THROWS
   *  ({@link GraphEdgeCapError}) instead of returning: only delegates caps refuse spawns, so only
   *  they can have ended the run. A LIFECYCLE no-winner (`aborted` / `budget-exhausted`) returns
   *  normally even with an exhausted delegates cap — the abort or the pool, not the cap, ended
   *  that run, and the exhaustion stays observable here. */
  readonly exhaustedEdges: ReadonlyArray<string>
  readonly runId: string
  /** Why a flow graph ended early: a `stop` edge fired (`edge` names it), or a flow node settled
   *  down (no `edge`; `reason` is `down: <worker reason>`) or, where a route was needed, without a
   *  usable result (no `edge`; `reason` is `unusable: <why>`). Live flow workers are aborted. */
  readonly stopped?: {
    readonly code?: string
    readonly edge?: string
    readonly at: NodeId
    readonly workerId: string
    readonly reason: string
  }
}

/** `RunGraphOptions` with the brain REQUIRED — the shape the `/testing` entry's
 *  `runGraphWithTestBrain` keeps accepting now that `brain` is a production option. */
export interface RunGraphTestOptions extends RunGraphOptions {
  readonly brain: ToolLoopChat
}

// ── Validation ─────────────────────────────────────────────────────────────────

/** Validate the graph and resolve every directive BEFORE any compute is spent — an invalid
 *  topology or an unknown directive is a configuration fault, never a mid-run surprise. */
function validateGraph(
  graph: AgentGraph,
  registry: PromptRegistry,
  analysts: AnalystRegistry | undefined,
): ValidatedGraph {
  if (typeof graph.deliverable?.check !== 'function') {
    throw new ValidationError('runGraph: graph.deliverable is mandatory (termination oracle)')
  }
  if (typeof graph.budget !== 'object' || graph.budget === null) {
    throw new ValidationError('runGraph: graph.budget is mandatory (the conserved pool)')
  }
  if (graph.entry !== undefined) return validateFlowGraph(graph, registry, analysts)
  if (graph.gates !== undefined)
    throw new ValidationError('runGraph: graph.gates needs graph.entry')
  return validateGraphTopology(graph.nodes, graph.edges, registry, analysts)
}

// ── The runner ─────────────────────────────────────────────────────────────────

/**
 * Execute an {@link AgentGraph}. A flow graph (`entry` set) runs from its entries and routes edges
 * under a runtime-owned root that places no model call. Otherwise the root node becomes the
 * supervisor (`supervise()` — the execution core), each worker node is spawnable BY NODE ID
 * (`spawn_worker` with `profile: { name: '<node id>' }`; the node's canonical profile is pinned by
 * the graph), each
 * delegates directive is appended to the worker profile's `prompt.instructions` per traversal,
 * and each analyzes edge becomes an analyst-on-settle route with a real DESTINATION. Every
 * traversal is ledgered and journaled.
 */
export function runGraph(graph: AgentGraph, opts: RunGraphOptions): Promise<GraphResult> {
  const { brain, ...runtimeOptions } = graphExecutionOptions(opts)
  return superviseAgentGraph(graph, runtimeOptions, brain)
}

/** Alias for graph tests written before `RunGraphOptions.brain` was production. The production
 *  entry accepts the same shape; this wrapper only keeps the `/testing` import path working. */
export function runGraphWithTestBrain(
  graph: AgentGraph,
  opts: RunGraphTestOptions,
): Promise<GraphResult> {
  const { brain, ...runtimeOptions } = opts
  return superviseAgentGraph(graph, runtimeOptions, brain)
}

/**
 * The graph supervise run, as its own entry: the engine's `run-graph` preset node executes exactly
 * this, so the preset and `runGraph` are the same code path by construction (agent-runtime#982).
 */
/**
 * Every refusal a graph earns before any compute, in one place: the authoring contract. `runGraph`
 * calls it FIRST so a malformed graph throws synchronously, exactly as it did before the engine
 * preset (agent-runtime#982) moved execution behind a promise.
 */
export function assertRunGraphAuthoring(
  graph: AgentGraph,
  opts: RunGraphOptions,
  brain?: ToolLoopChat,
): ReturnType<typeof validateGraph> {
  assertRunGraphOptionKeys(opts)
  if (graph.entry !== undefined && graph.deliverable.requireSubmission)
    throw new ValidationError('a graph with an entry has no manager to submit its result')
  if (graph.perWorker !== undefined && opts.perWorker !== undefined)
    throw new ValidationError('runGraph: graph.perWorker and opts.perWorker have two budget owners')
  if (graph.peerMail !== undefined) {
    if (opts.peerMail !== undefined)
      throw new ValidationError('runGraph: graph.peerMail and opts.peerMail have two owners')
    if (graph.entry !== undefined)
      throw new ValidationError(
        'runGraph: graph.peerMail with graph.entry — mail is served by a harness-driven root, ' +
          "and a flow graph's root is Runtime's own; give the team a root node and delegates edges",
      )
  }
  if (graph.continuation !== undefined) {
    portableContinuationPolicySchema.parse(graph.continuation)
    if (opts.continuation !== undefined)
      throw new ValidationError(
        'runGraph: graph.continuation and opts.continuation have two policy owners',
      )
    if (graph.entry !== undefined)
      throw new ValidationError('runGraph: graph.continuation with graph.entry has no root manager')
  }
  const registry = opts.registry ?? kernelPromptRegistry()
  const validated = validateGraph(graph, registry, opts.analysts)
  const requireLeaves = (): void => {
    if (!opts.backend && !opts.makeLeafAgent) {
      throw new ValidationError(
        'runGraph: provide opts.backend (where nodes run) or opts.makeLeafAgent',
      )
    }
  }
  if (validated.flow !== undefined) {
    // A flow's root is Runtime's own: nothing a caller sets for a root manager has a reader.
    const rootOptions = [
      ...(brain ? ['brain'] : []),
      ...(['driverBackend', 'finalizer', 'maxTurns', 'compaction'] as const).filter(
        (key) => opts[key] !== undefined,
      ),
    ]
    if (rootOptions.length > 0) {
      throw new ValidationError(
        `runGraph: ${rootOptions.join(', ')} with graph.entry — a flow graph has no root ` +
          'manager: Runtime spawns its entries and traverses its routes edges, and the graph ' +
          "owns the run's output",
      )
    }
    assertGatesAnswerable(graph, opts)
    requireLeaves()
    return validated
  }
  const { root } = validated as RootValidatedGraph
  if (graph.continuation !== undefined && !harnessRunsAgent(root.profile.harness))
    throw new ValidationError('runGraph: graph.continuation requires an external-harness root')
  // A caller brain and a harness driver are two answers to WHO makes the root's calls: refuse the
  // contradiction before any compute, and refuse a harness-driven root outright — the harness IS
  // that root's brain, so a supplied one would be silently ignored downstream.
  if (brain && opts.driverBackend) {
    throw new ValidationError(
      'runGraph: brain and driverBackend are mutually exclusive — a caller brain makes the root model calls, a driverBackend places a harness that makes its own',
    )
  }
  if (brain && harnessRunsAgent(root.profile.harness)) {
    throw new ValidationError(
      `runGraph: root node '${root.id}' declares harness '${root.profile.harness}', so the harness drives it — a caller brain applies only to a router-brained root (profile.harness omitted or 'cli-base')`,
    )
  }
  requireLeaves()
  return validated
}

/** Refuse a gate nobody could answer, and a default the run's own deadline would always beat. */
function assertGatesAnswerable(graph: AgentGraph, opts: RunGraphOptions): void {
  for (const { id, default: fallback } of graph.gates ?? []) {
    if (fallback === undefined && opts.decideGate === undefined && opts.runDir === undefined)
      throw new ValidationError(
        'runGraph: graph.gates needs opts.decideGate, opts.runDir (any process answers through ' +
          `answerGate) or a default on gate '${id}' — nobody could answer it`,
      )
    const deadlineMs = graph.budget.deadlineMs ?? 0
    if (fallback !== undefined && deadlineMs > 0 && fallback.afterMs >= deadlineMs)
      throw new ValidationError(
        `runGraph: gate '${id}' takes its default after ${fallback.afterMs} ms, past the run's ` +
          `whole ${deadlineMs} ms deadline`,
      )
  }
}

export function superviseAgentGraph(
  graph: AgentGraph,
  opts: RunGraphOptions,
  brain?: ToolLoopChat,
): Promise<GraphResult> {
  const { continuation, ...topology } = graph
  graph = {
    ...topology,
    ...(continuation === undefined
      ? {}
      : { continuation: portableContinuationPolicySchema.parse(continuation) }),
  }
  if (graph.deliverable.command !== undefined) {
    const bound = bindGraphCommand(graph, opts)
    return superviseAgentGraph(bound.graph, bound.options, brain)
  }
  const registry = opts.registry ?? kernelPromptRegistry()
  if (opts.runContext?.acquire !== undefined) {
    return withRunContext(opts.runContext, opts.signal, (runContext, signal) =>
      superviseAgentGraph(
        graph,
        {
          ...opts,
          runContext,
          ...(signal === undefined ? {} : { signal }),
        },
        brain,
      ),
    )
  }
  const validated = assertRunGraphAuthoring(graph, opts, brain)
  const trigger =
    opts.trigger === undefined ? undefined : detachedSnapshot(opts.trigger, 'runGraph trigger')
  const context =
    opts.runContext ??
    (opts.runDir === undefined
      ? createInMemoryRunContext()
      : createFileRunContext(resolve(opts.runDir)))
  const journal = opts.journal ?? context.journal
  const blobs = opts.blobs ?? context.blobs
  const runId =
    opts.runId ??
    opts.runContext?.runId ??
    `graph-${canonicalCandidateDigest(graph.nodes.map((n) => n.id)).slice('sha256:'.length, 'sha256:'.length + 12)}`
  const now = opts.now ?? Date.now
  const checkNodes = bindGraphCheckNodes(graph, { ...opts, journal, runId, trigger })
  const deriveNodes = bindGraphDeriveNodes(graph, { ...opts, runId, trigger })

  // The graph layer: node pinning, analyst routes, continuity defaults and the edge ledger. A
  // `run_graph` subtask builds the same overlay around its nested manager.
  // `profileGuidance` composes the profile a manager authors, but a graph then swaps that
  // `{ name }` stub for the pinned node profile. Compose the pinned profile too, so every node
  // that runs carries its harness and model guidance. Composition is idempotent.
  const guidance = profileGuidanceComposer(opts.profileGuidance)
  const overlay = createGraphOverlay(validated, {
    registry,
    journal,
    runId,
    now,
    ...(guidance ? { guidance } : {}),
    ...(opts.authorizeSpawn ? { authorizeSpawn: opts.authorizeSpawn } : {}),
  })
  // A flow graph: Runtime schedules its nodes, and its root manager is Runtime's own.
  const flow = validated.flow === undefined ? undefined : createFlowRun(overlay.nodeOfWorker)
  // Always present: the kernel refuses steer/answer whenever spawn authorization is on (the
  // graph's pinning IS spawn authorization), so a graph with no caller filter passes instructions
  // through unchanged rather than losing its steer channel. Only a caller filter can strip.
  const callerAuthorizeMessage = opts.authorizeMessage
  const authorizeMessage = overlay.observeMessages<
    Parameters<NonNullable<SuperviseOptions['authorizeMessage']>>[0]
  >((input) =>
    callerAuthorizeMessage ? callerAuthorizeMessage(input) : { instruction: input.instruction },
  )

  // ── Spawn-hook: bind ledger rows to concrete worker ids, then journal them ──
  const graphHooks: RuntimeHooks = {
    onEvent: (event) => {
      if (event.target !== 'agent.spawn' || event.phase !== 'after') return
      const payload = event.payload as { childId?: unknown; assignmentId?: unknown } | undefined
      if (typeof payload?.childId !== 'string' || typeof payload.assignmentId !== 'string') return
      return overlay.bindSpawn(event.parentId, payload.assignmentId, payload.childId)
    },
  }
  const hooks = composeRuntimeHooks(graphHooks, opts.hooks)
  const rootProfile =
    flow === undefined
      ? graphRootProfile(validated as RootValidatedGraph, registry)
      : flowRootProfile
  const rootBrain = flow === undefined ? brain : runtimeFlowBrain()
  const description =
    flow === undefined
      ? (graph.deliverable.describe ??
        `Deliver the graph's deliverable by driving your worker nodes (root: '${(validated as RootValidatedGraph).root.id}').`)
      : (graph.deliverable.describe ?? 'Runtime runs this flow graph from its entries.')
  const task = trigger === undefined ? description : { task: description, trigger }

  const closeOpenGates = async (): Promise<void> => {
    if (graph.gates !== undefined && opts.runDir !== undefined) await closeGates(opts.runDir, runId)
  }

  // Every configuration fault above throws SYNCHRONOUSLY (matching `supervise()`'s own
  // contract); only the run itself is asynchronous.
  const onCoordinationEvent: NonNullable<SuperviseOptions['onCoordinationEvent']> = async (
    context,
    id,
    record,
  ) => {
    await opts.onCoordinationEvent?.(context, id, record)
    // Nested routes belong to their own graph. The product observes every depth.
    if (record.event.type === 'route' && context.depth !== 0) return
    overlay.onCoordinationEvent(record.event)
    flow?.observe(record.event)
    if (record.event.type !== 'route') return
    const { route } = record.event
    // A row that names a question and holds no decision: the run reached it, or did not come back
    // to one an earlier process asked, and then nobody is waiting for it.
    if (route.kind === 'traversal' && route.question !== undefined && route.gate === undefined) {
      const visit = { runId, gate: route.to, visit: route.question.visit }
      if (opts.runDir !== undefined)
        await (route.outcome === 'delivered' ? takeUpGate : shelveGate)(opts.runDir, visit)
    }
    // A stopped flow follows no answer, however long its agents take to wind down.
    if (route.kind === 'stopped' || route.kind === 'unrouted') await closeOpenGates()
  }

  const start = async (): Promise<GraphResult> => {
    const superviseOptions = {
      // The backend also drives seat-bearing flow nodes, which use the managed driver lifecycle.
      // A flow's root keeps Runtime's deterministic brain; deriving its child driver adds no root
      // inference. Rooted graphs keep driverBackend explicit rather than inheriting backend.
      ...forwardedSuperviseOptions(opts),
      rootDriverFromBackend: flow !== undefined,
      // Graph-owned values come after the spread: the graph, not the caller, decides these.
      budget: graph.budget,
      ...(graph.perWorker === undefined ? {} : { perWorker: graph.perWorker }),
      ...(graph.continuation === undefined ? {} : { continuation: graph.continuation }),
      ...(graph.peerMail === undefined ? {} : { peerMail: graph.peerMail }),
      deliverable: flow?.routeCheck(graph.deliverable) ?? graph.deliverable,
      authorizeSpawn: overlay.authorizeSpawn,
      resolveSpawnProfile: overlay.resolveSpawnProfile,
      inheritSpawnRights: false,
      promptRegistry: registry,
      ...(opts.makeLeafAgent ? { makeLeafAgent: opts.makeLeafAgent } : {}),
      journal,
      blobs,
      runId,
      hooks,
      onCoordinationEvent,
      // Lens routes resolve against the registry; agent routes carry their own analyst profile,
      // so a graph whose only analysts are nodes needs no registry at all.
      ...(overlay.routes.length > 0 ? { analyzeOnSettle: overlay.routes } : {}),
      ...(opts.analysts ? { analysts: opts.analysts } : {}),
      ...(overlay.maps.length > 0 ? { mapOnSettle: overlay.maps } : {}),
      ...(Object.keys(overlay.continuityByProfile).length > 0
        ? { continuityByProfile: overlay.continuityByProfile }
        : {}),
      // Check nodes of the flow itself, and of the graphs its maps edges run per item.
      ...(checkNodes && { checkNodes }),
      ...(checkNodes?.recoverExecutor && { recoverExecutor: checkNodes.recoverExecutor }),
      ...(deriveNodes && { deriveNodes }),
      // A flow root's wake batches nothing for a decision, so it ends its turn on the first event.
      ...(flow === undefined
        ? {}
        : {
            routeFlow: routeFlowOf(validated),
            ...(graph.gates && {
              decideGate: journaledGateDecider(
                gateAsker({
                  gates: graph.gates,
                  decideGate: opts.decideGate,
                  runDir: opts.runDir,
                  runId,
                  now,
                }),
                journal,
                runId,
                now,
              ),
            }),
            finalizer: flow.finalizer,
            wake: { debounceMs: 0, ...opts.wake },
          }),
      authorizeMessage,
    } satisfies SuperviseOptions
    // The flow root reaches supervise through the same brain seam a caller brain takes.
    const supervised =
      rootBrain === undefined
        ? await supervise(rootProfile, task, superviseOptions)
        : await superviseWithTestBrain(rootProfile, task, { ...superviseOptions, brain: rootBrain })
    // A run that throws, a parked one included, resumes under the same id, so its questions stay open.
    await closeOpenGates()

    const { ledger, exhaustedEdges, exhaustedDelegates } = await overlay.settle()
    const concluded = flow?.conclude(supervised)
    if (concluded?.kind === 'unrouted') {
      throw new GraphRouteError(concluded.unrouted, ledger, supervised)
    }
    const result = concluded?.result ?? supervised
    const stopped = concluded?.stopped
    // A LIFECYCLE ending (caller abort, exhausted budget, deadline) is its own complete explanation: the
    // cap did not end that run even when it was exhausted along the way, and blaming it would
    // misattribute the ending (and turn a caller-initiated abort into a throw). The exhaustion
    // stays observable in `exhaustedEdges` either way.
    const lifecycleEnded =
      result.kind === 'no-winner' &&
      (result.reason === 'aborted' ||
        result.reason === 'cancelled' ||
        result.reason === 'budget-exhausted' ||
        result.reason === 'deadline')
    if (result.kind !== 'winner' && !lifecycleEnded && exhaustedDelegates.length > 0) {
      // Fail LOUD: the backstop, not the task, ended this run. The evidence rides on the error.
      // Only DELEGATES caps refuse spawns, so only they can be the cause named here.
      throw new GraphEdgeCapError(exhaustedDelegates, ledger, result)
    }
    return { result, ledger, exhaustedEdges, runId, ...(stopped ? { stopped } : {}) }
  }

  return start()
}
