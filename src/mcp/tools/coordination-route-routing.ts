import type { AgentProfile } from '@tangle-network/agent-interface'
import type { Settled } from '../../runtime'
import { armDeadlineTimer } from '../../runtime/supervise/deadline'
import { errMessage } from '../../runtime/supervise/error-message'
import type { EventBus } from '../../runtime/supervise/event-bus'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type {
  CoordinationToolsOptions,
  ResolvedContinuity,
  SettledWorker,
  SpawnAdmission,
} from './coordination-contracts'
import type { CoordinationEvent } from './coordination-events'
import { createFlowAnalysis } from './coordination-flow-analysis'
import { resolveJsonPointer, textBytes, workerSettlement } from './coordination-map-routing'
import type { ContinuityMode } from './coordination-messages'
import type {
  RouteDrawRecord,
  RouteFlow,
  RouteFlowEvent,
  RouteGate,
  RouteMatch,
  RouteNodeBudget,
  RouteOnSettleEdge,
  RouteSpawnMarker,
  RouteWhen,
} from './coordination-route-contracts'
import { checkedGateDecision, routeDrawIndex, routeTestHolds } from './coordination-route-match'
import { admitRuntimeSpawn, type RuntimeSpawnOutcome } from './coordination-runtime-spawn'

/**
 * The flow scheduler of one manager: entry and route spawns are runtime spawns, like map items.
 * It has two call sites. `start` spawns every entry when the manager's coordination opens, before
 * the manager's first turn, so a manager that makes no tool call still has open work. `route` runs
 * on each settle beside the map expansion and fires at most one edge leaving the settled node; that
 * edge may start several nodes at once (a fork), or wait for several sources (a join). An edge into
 * a gate asks `decideGate` beside the settlement path, so work that does not depend on the answer goes
 * on, and the decision `{ choice, by, note? }` is routed as the gate's result.
 *
 * Every spawn is keyed, so a restarted manager replays the flow from its spawn journal by walking
 * it again from its entries: a key whose done settlement is on disk comes back committed, and its
 * result takes the live settle path at once through `settleCommitted` (routes, maps, gates); an
 * in-doubt key is re-admitted once under `<key>#2`, and a second in-doubt ends the flow as
 * `in-doubt:<node>`. The walk re-derives every key a prior process used, because each one counts
 * traversals and settles that the replay repeats in the same order.
 */
export function createRouteRouting(deps: RouteDeps) {
  const flow = deps.opts.routeFlow
  const routesFrom = new Map<string, RouteOnSettleEdge[]>()
  for (const edge of flow?.routes ?? []) {
    for (const from of edge.from) routesFrom.set(from, [...(routesFrom.get(from) ?? []), edge])
  }
  const state: FlowState = {
    ...deps,
    analyze: flow?.routes.some((edge) => edge.analyst !== undefined)
      ? createFlowAnalysis(deps.opts, deps.bus)
      : undefined,
    flow,
    flowNodes: new Set(flow?.nodes ?? []),
    terminals: new Set(flow?.terminals ?? []),
    gates: new Map((flow?.gates ?? []).map((gate) => [gate.id, gate])),
    // How many times the run reached each gate: the `visit` a decision is asked and journaled under.
    visits: new Map(),
    routesFrom,
    // The latest usable result of every flow node: what a match and a task's evidence read.
    latest: new Map(),
    // Usable results settled per flow node: what a `counter: 'settles'` match reads.
    settles: new Map(),
    // Fired traversals per edge: what the cap judges and what each route spawn's key counts.
    fired: new Map(),
    // Per join edge, the members that settled usably since it last fired.
    joined: new Map(),
    // Flow workers still running, by node: a route into one of them is refused as `target-live`.
    live: new Map(),
    // The latest settled worker of each flow node, live or replayed from the journal: the
    // predecessor a routes edge names when it spawns that node again.
    settledWorker: new Map(),
    deciding: new Set(),
    ended: false,
    started: undefined,
  }
  return {
    start: start.bind(null, state),
    route: route.bind(null, state),
    endInDoubt: endInDoubt.bind(null, state),
    isEnded: () => state.ended,
    isDeciding: () => state.deciding.size > 0,
    /** The next open gate to be decided and routed; it never settles when none is open. */
    nextDecision: () => Promise.race([new Promise<never>(() => undefined), ...state.deciding]),
  }
}

type RouteDeps = {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  readonly admitSpawn: (input: SpawnAdmission) => Promise<unknown>
  readonly resolveContinuity: (
    requested: ContinuityMode | undefined,
    profileName: string | undefined,
    key: string | undefined,
  ) => ResolvedContinuity
  /** The node a worker of this manager runs, by profile name. */
  readonly nodeOf: (workerId: string) => string | undefined
  /** Run a committed spawn's journaled settle through the live settle path. */
  readonly settleCommitted: (workerId: string, node: string) => Promise<void>
  /** End the manager: the flow spawns nothing more and the manager takes no further turn. */
  readonly stop: (reason: string) => void
}

/** The flow state one manager owns; every function below reads and writes it by reference. */
type FlowState = RouteDeps & {
  readonly analyze: ReturnType<typeof createFlowAnalysis> | undefined
  readonly flow: RouteFlow | undefined
  readonly flowNodes: Set<string>
  readonly terminals: Set<string>
  readonly gates: Map<string, RouteGate>
  readonly visits: Map<string, number>
  readonly routesFrom: Map<string, RouteOnSettleEdge[]>
  readonly latest: Map<string, unknown>
  readonly settles: Map<string, number>
  readonly fired: Map<string, number>
  readonly joined: Map<string, Set<string>>
  readonly live: Map<string, Set<string>>
  readonly settledWorker: Map<string, string>
  /** Gates asked and not yet routed: open work that no worker holds. */
  readonly deciding: Set<Promise<void>>
  ended: boolean
  started: Promise<void> | undefined
}

type RouteTargets = Extract<RouteOnSettleEdge['to'], { readonly nodes: unknown }>['nodes']
type CommittedStep = { readonly workerId: string; readonly node: string }

/** A node's usable result: the latest one a match reads, and one more settle on its counter. */
const recordResult = ({ latest, settles }: FlowState, node: string, result: unknown): void => {
  latest.set(node, result)
  settles.set(node, (settles.get(node) ?? 0) + 1)
}

const setLive = ({ live }: FlowState, node: string, workerId: string): void => {
  live.set(node, (live.get(node) ?? new Set()).add(workerId))
}

const publish = ({ bus }: FlowState, event: RouteFlowEvent): Promise<void> =>
  bus
    .publish(detachedFrozen<CoordinationEvent>({ type: 'route', route: event }), { queue: false })
    .then(() => undefined)

async function end(state: FlowState, event: RouteFlowEvent, reason: string): Promise<void> {
  state.ended = true
  await publish(state, event)
  state.stop(reason)
}

async function spawnNode(
  state: FlowState,
  marker: RouteSpawnMarker,
  target: { readonly profile: AgentProfile; readonly budget?: RouteNodeBudget },
  task: unknown,
  key: string,
  continuity: ResolvedContinuity,
  traversal: Pick<
    Extract<RouteFlowEvent, { kind: 'traversal' }>,
    'from' | 'continuity' | 'sourceWorker' | 'sourceWorkers' | 'draw'
  >,
  source: string,
): Promise<RuntimeSpawnOutcome> {
  const spawned: RuntimeSpawnOutcome =
    'error' in continuity
      ? { refused: `${continuity.error}: ${continuity.hint}` }
      : await admitRuntimeSpawn(state.admitSpawn, {
          profile: target.profile,
          // A node's own budget is its reservation, as a `spawn_worker` budget argument is.
          args: {
            label: marker.node,
            ...(target.budget === undefined ? {} : { budget: target.budget }),
          },
          task,
          key,
          continuity,
          successorOf: state.settledWorker.get(marker.node),
          resourcesFromPath: [],
          defaultLabel: marker.node,
          route: Object.freeze({ ...marker }),
        })
  if ('inDoubt' in spawned) {
    await endInDoubt(state, marker.node, source)
    return spawned
  }
  if ('workerId' in spawned && !spawned.committed) setLive(state, marker.node, spawned.workerId)
  await publish(state, {
    kind: 'traversal',
    edge: marker.edge,
    to: marker.node,
    ...traversal,
    outcome: 'workerId' in spawned ? 'delivered' : 'unpropagated',
    bytes: 'workerId' in spawned ? textBytes(task) : 0,
    ...('workerId' in spawned ? { workerId: spawned.workerId } : { reason: spawned.refused }),
  })
  if ('refused' in spawned)
    await end(
      state,
      {
        kind: 'stopped',
        edge: marker.edge,
        at: marker.node,
        workerId: source,
        reason: spawned.refused,
        ...('code' in spawned ? { code: spawned.code } : {}),
      },
      `flow spawn refused: ${spawned.refused}`,
    )
  return spawned
}

// A spawn whose key is in doubt twice: the flow cannot tell whether that step is still running,
// so it ends. A manager with no flow (a map of a root-driven graph) records the refusal only.
async function endInDoubt(state: FlowState, node: string, source: string): Promise<void> {
  if (state.flow === undefined || state.ended) return
  await end(
    state,
    { kind: 'stopped', at: node, workerId: source, reason: `in-doubt:${node}` },
    `flow in-doubt:${node}`,
  )
}

/** Settle the committed steps a spawn loop collected, stopping once the flow has ended. */
async function settleCommittedSteps(
  state: FlowState,
  committed: ReadonlyArray<CommittedStep>,
): Promise<void> {
  for (const step of committed) {
    if (state.ended) return
    await state.settleCommitted(step.workerId, step.node)
  }
}

// Every entry at once, each with its own task, under its own key. Committed entries settle once
// every entry is spawned, the order in which their live settles would arrive at the earliest.
function start(state: FlowState): Promise<void> {
  state.started ??= (async () => {
    const committed: CommittedStep[] = []
    for (const entry of state.flow?.entries ?? []) {
      const spawned = await spawnNode(
        state,
        { edge: entry.edge, node: entry.node },
        entry,
        entry.task,
        entry.key,
        { continuity: 'fresh' },
        { from: 'entry', continuity: 'fresh' },
        'entry',
      )
      if (state.ended) return
      if ('workerId' in spawned && spawned.committed) {
        committed.push({ workerId: spawned.workerId, node: entry.node })
      }
    }
    await settleCommittedSteps(state, committed)
  })()
  return state.started
}

function matches({ latest, settles }: FlowState, match: RouteMatch, from: string): boolean {
  const node = match.node ?? from
  if ('counter' in match)
    return routeTestHolds(match, { found: true, value: settles.get(node) ?? 0 })
  if (!latest.has(node)) return false
  return routeTestHolds(match, resolveJsonPointer(latest.get(node), match.pointer))
}

const holds = (state: FlowState, when: RouteWhen | undefined, from: string): boolean =>
  when === undefined ||
  ('all' in when
    ? when.all.every((match) => matches(state, match, from))
    : matches(state, when, from))

const targetName = (to: RouteOnSettleEdge['to']): string =>
  'nodes' in to
    ? to.nodes.map((target) => target.node).join('+')
    : 'gate' in to
      ? to.gate
      : 'stop' in to
        ? `stop:${to.stop}`
        : `finish:${to.finish}`

/** One fired edge's identity on every traversal row it publishes. */
const firedRow = (edge: RouteOnSettleEdge, sourceWorker: string) => ({
  kind: 'traversal' as const,
  edge: edge.edge,
  from: edge.from.join('+'),
  sourceWorker,
})

// A node's settle names its worker; a gate's decision names `gate:<id>#<visit>`.
async function fire(
  state: FlowState,
  edge: RouteOnSettleEdge,
  node: string,
  source: string,
  result: unknown,
  worker: SettledWorker | undefined,
): Promise<void> {
  const traversal = (state.fired.get(edge.edge) ?? 0) + 1
  state.fired.set(edge.edge, traversal)
  const row = firedRow(edge, source)
  if ('stop' in edge.to) {
    await publish(state, {
      ...row,
      to: `stop:${edge.to.stop}`,
      outcome: 'delivered',
      continuity: 'fresh',
      bytes: textBytes(result),
    })
    await end(
      state,
      { kind: 'stopped', edge: edge.edge, at: node, workerId: source, reason: edge.to.stop },
      `route ${edge.edge}: ${edge.to.stop}`,
    )
    return
  }
  if ('finish' in edge.to) {
    await publish(state, {
      ...row,
      to: `finish:${edge.to.finish}`,
      outcome: 'delivered',
      continuity: 'fresh',
      bytes: textBytes(result),
    })
    await publish(state, { kind: 'output', node, workerId: source, result, edge: edge.edge })
    return
  }
  // The members of a join ride its evidence beside the nodes the edge lists.
  const evidence: Record<string, unknown> = {}
  for (const id of [...(edge.from.length > 1 ? edge.from : []), ...edge.evidence]) {
    if (state.latest.has(id)) evidence[id] = state.latest.get(id)
  }
  if ('gate' in edge.to) {
    const reached = { [node]: result, ...evidence }
    await publish(state, {
      ...row,
      to: edge.to.gate,
      outcome: 'delivered',
      continuity: 'fresh',
      bytes: textBytes(reached),
    })
    openGate(state, edge.to.gate, reached)
    return
  }
  await fireNodes(state, edge, { node, source, result }, edge.to.nodes, traversal, evidence, worker)
}

/** Spawn the nodes a fired edge targets: one, or every branch of a fork. */
async function fireNodes(
  state: FlowState,
  edge: RouteOnSettleEdge,
  { node, source, result }: { node: string; source: string; result: unknown },
  targets: RouteTargets,
  traversal: number,
  evidence: Record<string, unknown>,
  worker: SettledWorker | undefined,
): Promise<void> {
  // Converging branches use a join: a second spawn of a running node would race the first.
  const busy = targets.find((target) => (state.live.get(target.node)?.size ?? 0) > 0)
  if (busy !== undefined) {
    await end(
      state,
      {
        kind: 'unrouted',
        reason: 'target-live',
        node,
        workerId: source,
        detail: `${edge.edge} fired into '${busy.node}', which still has a running worker`,
        result,
      },
      `flow: ${edge.edge} fired into live node '${busy.node}'`,
    )
    return
  }
  // A gate routes its answer beside the settlement path, so hold each target before the first await.
  const hold = `${edge.edge}#${traversal}`
  for (const target of targets) setLive(state, target.node, hold)
  // A join's task names every member in declared order, never the member that happened to
  // settle last: a resume replays members in another order and must derive the same task.
  const task =
    edge.from.length > 1
      ? { from: { nodes: edge.from }, evidence }
      : { from: { node, result }, evidence }
  // The seeded choice is made before anything is spent: a list that is not there ends the flow.
  const drawn = edge.draw === undefined ? undefined : drawFor(state, edge, node, traversal)
  if (drawn !== undefined && 'reason' in drawn) {
    await publish(state, {
      ...firedRow(edge, source),
      to: targetName(edge.to),
      outcome: 'unpropagated',
      continuity: edge.continuity,
      bytes: 0,
      reason: drawn.reason,
    })
    await end(
      state,
      { kind: 'stopped', edge: edge.edge, at: node, workerId: source, reason: drawn.reason },
      `flow: ${drawn.reason}`,
    )
    return
  }
  let targetTask: unknown = drawn === undefined ? task : { ...task, draw: drawn.task }
  if (edge.analyst !== undefined) {
    if (worker === undefined || state.analyze === undefined) {
      throw new Error(`analysis edge ${edge.edge} has no source worker or scheduler`)
    }
    const outcome = await state.analyze(edge.edge, edge.analyst, worker)
    if ('reason' in outcome) {
      await publish(state, {
        ...firedRow(edge, source),
        to: targetName(edge.to),
        outcome: 'unpropagated',
        continuity: edge.continuity,
        bytes: 0,
        reason: outcome.reason,
      })
      await end(
        state,
        {
          kind: 'stopped',
          edge: edge.edge,
          at: node,
          workerId: source,
          reason: outcome.reason,
          ...(outcome.code === undefined ? {} : { code: outcome.code }),
        },
        `flow: ${outcome.reason}`,
      )
      return
    }
    targetTask = { ...(targetTask as object), analysis: outcome.analysis }
  }
  const fork = targets.length > 1
  // Freeze the inputs before spawning any fork target. A gate decision has no worker.
  const sourceWorkers = edge.from.flatMap((id) => state.settledWorker.get(id) ?? [])
  const row = {
    ...firedRow(edge, source),
    ...(sourceWorkers.length === edge.from.length ? { sourceWorkers } : {}),
    ...(drawn === undefined ? {} : { draw: drawn.record }),
  }
  const committed: CommittedStep[] = []
  for (const target of targets) {
    // A resume edge re-attaches to the target's latest settled session; a target that never
    // settled starts fresh, as a delegates edge's declared resume does.
    const resolved =
      edge.continuity === 'resume'
        ? state.resolveContinuity('resume', target.node, undefined)
        : { continuity: 'fresh' as const }
    const continuity =
      'error' in resolved && resolved.error === 'resume-no-prior'
        ? { continuity: 'fresh' as const }
        : resolved
    const spawned = await spawnNode(
      state,
      { edge: edge.edge, node: target.node },
      target,
      targetTask,
      fork ? `route:${edge.edge}#${traversal}:${target.node}` : `route:${edge.edge}#${traversal}`,
      continuity,
      {
        ...row,
        continuity: 'continuity' in continuity ? continuity.continuity : edge.continuity,
      },
      source,
    )
    state.live.get(target.node)?.delete(hold)
    if (state.ended) return
    if ('workerId' in spawned && spawned.committed) {
      committed.push({ workerId: spawned.workerId, node: target.node })
    }
  }
  // A committed target settles after every target of a fork is spawned, as live settles would.
  await settleCommittedSteps(state, committed)
}

/** One traversal's seeded draw: the element for the task and the facts for the ledger, or why the
 *  list it draws from is not there. */
function drawFor(
  state: FlowState,
  edge: RouteOnSettleEdge,
  from: string,
  traversal: number,
):
  | {
      readonly task: RouteDrawRecord & { readonly item: unknown }
      readonly record: RouteDrawRecord
    }
  | { readonly reason: string } {
  const draw = edge.draw as NonNullable<RouteOnSettleEdge['draw']>
  const node = draw.node ?? from
  const selected = state.latest.has(node)
    ? resolveJsonPointer(state.latest.get(node), draw.pointer)
    : { found: false as const, reason: `node '${node}' has no usable result` }
  if (!selected.found) {
    return {
      reason: `draw-unresolved: pointer ${JSON.stringify(draw.pointer)} in '${node}': ${selected.reason}`,
    }
  }
  const items = selected.value
  if (!Array.isArray(items) || items.length === 0) {
    return {
      reason: `draw-unresolved: pointer ${JSON.stringify(draw.pointer)} in '${node}' is ${
        Array.isArray(items) ? 'an empty list' : 'not a list'
      }`,
    }
  }
  const record = {
    seed: draw.seed,
    firing: traversal,
    index: routeDrawIndex({ seed: draw.seed, edge: edge.edge, firing: traversal }, items.length),
    count: items.length,
  }
  return { record, task: { ...record, item: items[record.index] } }
}

async function routeSettle(
  state: FlowState,
  settled: Settled<unknown>,
  worker: SettledWorker,
): Promise<void> {
  if (state.ended) return
  const node = state.nodeOf(worker.id)
  if (node === undefined || !state.flowNodes.has(node)) return
  state.live.get(node)?.delete(worker.id)
  state.settledWorker.set(node, worker.id)
  const settlement = workerSettlement(settled, worker)
  if (worker.status === 'down' || settled.kind !== 'done') {
    const reason = `down: ${settlement.reason ?? 'down'}`
    await end(state, { kind: 'stopped', at: node, workerId: worker.id, reason }, `flow ${reason}`)
    return
  }
  const edges = state.routesFrom.get(node) ?? []
  if (settlement.outcome !== 'delivered') {
    // A terminal's unusable settle is simply not output. Anywhere else the flow cannot go on, so
    // it ends exactly as a down settle does: no edge, and the run is `all-children-down`.
    if (edges.length === 0) return
    const reason = `unusable: ${settlement.reason ?? 'no usable result'}`
    await end(state, { kind: 'stopped', at: node, workerId: worker.id, reason }, `flow ${reason}`)
    return
  }
  const result = settlement.result
  recordResult(state, node, result)
  if (state.terminals.has(node)) {
    await publish(state, { kind: 'output', node, workerId: worker.id, result })
    return
  }
  await select(state, node, worker.id, result, worker)
}

// Fire the first edge leaving `node` whose `when` holds over its latest result.
async function select(
  state: FlowState,
  node: string,
  source: string,
  result: unknown,
  worker?: SettledWorker,
): Promise<void> {
  const edges = state.routesFrom.get(node) ?? []
  for (const edge of edges) {
    if (!holds(state, edge.when, node)) continue
    if (edge.from.length > 1) {
      // A join is the only edge leaving its members: it fires once each has settled since it
      // last fired, and until then this settle simply waits.
      const settled = (state.joined.get(edge.edge) ?? new Set<string>()).add(node)
      state.joined.set(edge.edge, settled)
      if (settled.size < edge.from.length) return
      state.joined.delete(edge.edge)
    }
    if ((state.fired.get(edge.edge) ?? 0) >= edge.maxTraversals) {
      await publish(state, {
        kind: 'traversal',
        edge: edge.edge,
        from: edge.from.join('+'),
        to: targetName(edge.to),
        outcome: 'unpropagated',
        continuity: edge.continuity,
        bytes: 0,
        reason: `traversal-cap-exhausted (max ${edge.maxTraversals})`,
        sourceWorker: source,
      })
      continue
    }
    await fire(state, edge, node, source, result, worker)
    return
  }
  // A node left only by maps edges is routed by its maps; one with routes edges must match one.
  if (edges.length === 0) return
  await end(
    state,
    {
      kind: 'unrouted',
      reason: 'unrouted',
      node,
      workerId: source,
      detail: `no routes edge leaving '${node}' matched its result`,
      result,
    },
    `flow: no routes edge leaving '${node}' matched`,
  )
}

// A gate waits beside the settlement path: awaited there, it would hold every other branch of the
// flow until a person answered.
function openGate(state: FlowState, id: string, evidence: Record<string, unknown>): void {
  const visit = (state.visits.get(id) ?? 0) + 1
  state.visits.set(id, visit)
  const step = guarded(state, id, `gate:${id}#${visit}`, () => decide(state, id, visit, evidence))
  state.deciding.add(step)
  // A step whose journal write failed stays, so the manager's next wait fails with it.
  step.then(
    () => state.deciding.delete(step),
    () => undefined,
  )
}

// Ask for one gate visit while the process holds the run, then route the decision as the gate's
// result. The wait counts against the run's deadline: an undecided gate at the
// deadline ends the flow as a timed-out node does, and an aborted run records nothing.
async function decide(
  state: FlowState,
  id: string,
  visit: number,
  evidence: Record<string, unknown>,
): Promise<void> {
  const { opts } = state
  const gate = state.gates.get(id)
  if (gate === undefined || opts.decideGate === undefined) {
    throw new Error(`gate '${id}' has no decideGate to ask`)
  }
  const source = `gate:${id}#${visit}`
  const waiting = new AbortController()
  const asked = opts.decideGate(
    { gate: id, visit, question: gate.question, choices: gate.choices, evidence },
    waiting.signal,
  )
  const answer = await untilDeadline(opts, asked).finally(() => waiting.abort())
  if (state.ended || answer === 'aborted') return
  if (answer === 'deadline') {
    const reason = `deadline: gate '${id}' visit ${visit} was not decided`
    await end(state, { kind: 'stopped', at: id, workerId: source, reason }, `flow ${reason}`)
    return
  }
  const decision = checkedGateDecision(answer, gate.choices)
  if (typeof decision === 'string') {
    throw new Error(`decideGate answered gate '${id}' visit ${visit} with ${decision}`)
  }
  const said = {
    by: decision.by,
    ...(decision.note === undefined ? {} : { note: decision.note }),
  }
  await publish(state, {
    kind: 'traversal',
    edge: `gate:${id}`,
    from: id,
    to: decision.kind === 'choose' ? `choice:${decision.choice}` : `stop:${decision.reason}`,
    outcome: 'delivered',
    continuity: 'fresh',
    bytes: textBytes(decision),
    gate: {
      ...said,
      ...(decision.kind === 'choose'
        ? { choice: decision.choice, ...(decision.defaulted ? { defaulted: true as const } : {}) }
        : { stop: decision.reason }),
      ...(answer.replayed === true ? { replayed: true } : {}),
    },
  })
  if (decision.kind === 'stop') {
    await end(
      state,
      { kind: 'stopped', edge: `gate:${id}`, at: id, workerId: source, reason: decision.reason },
      `gate ${id}: ${decision.reason}`,
    )
    return
  }
  const result = { choice: decision.choice, ...said }
  recordResult(state, id, result)
  await select(state, id, source, result)
}

// A gate wait ends with the run: its abort signal, or its absolute deadline when it has one.
function untilDeadline<T>(
  opts: CoordinationToolsOptions,
  asked: Promise<T>,
): Promise<T | 'aborted' | 'deadline'> {
  const signal = opts.scope.signal
  if (signal.aborted) return Promise.resolve('aborted')
  const deadlineMs = opts.scope.budget.deadlineMs
  return new Promise((resolve, reject) => {
    let clearTimer: (() => void) | undefined
    const onAbort = (): void => settle(() => resolve('aborted'))
    const settle = (done: () => void): void => {
      clearTimer?.()
      signal.removeEventListener('abort', onAbort)
      done()
    }
    if (deadlineMs > 0) {
      const left = Math.max(0, deadlineMs - Date.now())
      clearTimer = armDeadlineTimer(left, () => settle(() => resolve('deadline')), true)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    asked.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    )
  })
}

// Route steps run on the settlement path, which they must never take down; a step that throws
// ends the flow loudly instead of leaving the manager waiting on a spawn that never happens.
const route = (
  state: FlowState,
  settled: Settled<unknown>,
  worker: SettledWorker,
): Promise<void> =>
  guarded(state, state.nodeOf(worker.id) ?? worker.id, worker.id, () =>
    routeSettle(state, settled, worker),
  )

async function guarded(
  state: FlowState,
  at: string,
  workerId: string,
  step: () => Promise<void>,
): Promise<void> {
  try {
    await step()
  } catch (error) {
    if (state.ended) return
    await end(
      state,
      {
        kind: 'stopped',
        at,
        workerId,
        reason: `route-step-failed: ${errMessage(error)}`,
      },
      `flow route step failed: ${errMessage(error)}`,
    )
  }
}
