import { recordValue } from '../record-value'
import { type RuntimeFailureCause, runtimeFailureCauseSchema } from '../runtime/failure-cause'
import type { SeatSegment } from '../runtime/supervise/seat-chain'
import { nestedDriverTreeRoot } from '../runtime/supervise/tree-key'
import type {
  BudgetOverspend,
  BudgetViolation,
  ExecutionBindingReceipt,
  ProfileMaterializationReceipt,
  ProviderModelExecutionEvidence,
  RetainedExecutionState,
  RetainedPendingCause,
  Spend,
  SpendChannel,
  SpendGap,
  WorkerTraceEvidence,
} from '../runtime/supervise/types'
import { addSpend, cloneSpend, cloneTokenUsage, usdReported, zeroSpend } from '../runtime/util'
import type { RuntimeDecisionKind, RuntimeHookTarget } from '../runtime-hooks'
import { type ObserverRecord, verifyObserverRecords } from './observer-journal'

/**
 * One settled projection status, shared by runs and nodes. `down` is the journal's own word for a
 * failure (a settlement is journaled as `kind: 'down'`, cancellation included), so a consumer can
 * join run rows to node rows on `status` and read one failure population instead of two.
 */
export type PursuitStatus = 'running' | 'done' | 'down'

/**
 * Where a node's dollar figure came from. `reported` = a provider billed all of it; `estimated` =
 * a model catalog priced all of it; `partial` = a provider billed part and a catalog priced the
 * rest; `unknown` = some or all of it has no price yet, so `usd` is a floor and never the cost.
 */
export type PursuitCostProvenance = 'reported' | 'estimated' | 'partial' | 'unknown'

/**
 * One node's token usage by class. Cache and reasoning classes are absent when the provider did
 * not report them — absence is not zero. `tokensKnown` is `false` when work happened whose token
 * count no provider reported, or may still happen because the node or a node below it has not
 * settled. `input`/`output` are then a floor.
 */
export interface PursuitNodeUsage {
  readonly input: number
  readonly output: number
  readonly freshInput?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  /** False when the observed prompt subtotal does not have a complete cache classification. */
  readonly cacheBreakdownKnown?: false
  readonly reasoning?: number
  readonly tokensKnown: boolean
}

/**
 * One node's PLATFORM consumption — box wall time, the resource a subscription seat really pays.
 *
 * Kept apart from `PursuitNodeCost` because the two answer different questions and fail
 * independently: a seat run reports a truthful `$0` and real minutes, a caller-account run
 * reports real dollars and may report no minutes at all. Collapsing them into one "spend known"
 * figure hides which one is missing.
 *
 * Absent on a node that ran no box. `boxMinutes` absent WITH the block present says a box ran and
 * nothing measured it — a missing measurement is never a zero.
 */
export interface PursuitNodePlatform {
  readonly boxMinutes?: number
  /** `false` when a box ran whose time could not be closed, so `boxMinutes` is a floor. */
  readonly boxMinutesKnown: boolean
  /** `observed` = the platform billed the minutes; `estimated` = Runtime derived them from the box
   *  lifetime it watched; `uncaptured` = a box ran and nothing measured it. */
  readonly provenance: 'observed' | 'estimated' | 'uncaptured'
}

/** One node's dollar cost with the provenance that decides whether it may be compared or summed. */
export interface PursuitNodeCost {
  readonly usd: number
  readonly usdKnown: boolean
  /** The part of `usd` a model catalog priced because no provider receipt covered it. */
  readonly usdEstimated?: number
  readonly provenance: PursuitCostProvenance
}

/**
 * One node's clock. `wallMs` is `settledAt - startedAt` and is deliberately distinct from the
 * executor-reported `spent.ms` sums, which under-report and overlap across parallel children.
 * `firstTokenAt` stays absent unless a provider reports that instant; it is never inferred from
 * `firstOutputAt`, which is when the node first reported usage for a turn.
 */
export interface PursuitNodeTiming {
  readonly startedAt: number
  readonly firstOutputAt?: number
  readonly firstTokenAt?: number
  readonly settledAt?: number
  readonly wallMs?: number
}

/** Where and how a node's execution was placed, read off its execution-binding receipt. */
type PursuitNodePlacement = Readonly<Record<string, string | number | boolean | null>>

/**
 * One run's spend counted once, and each node's own share of it. `inclusive` and the entries of
 * `exclusiveByNode` are the two views a client needs to show a tree without double counting.
 * On a run's row they cover that one attempt; `pursuitRunTotals` covers all of them. A figure that
 * is only a floor says `tokensKnown: false` or `usdKnown: false`, as every figure does before its
 * run or node settles.
 */
export interface PursuitRunTotals {
  /** Everything counted once: the root's own turns and the team of each node it spawned. */
  readonly inclusive: Spend
  /**
   * Each node's own share, at any depth: a driver's own turns without its team, a worker's reported
   * spend. Keyed by node id, plus the run root when the root itself metered inference. The entries
   * sum to `inclusive`.
   */
  readonly exclusiveByNode: Readonly<Record<string, Spend>>
}

/**
 * One attempt at one concrete Runtime run: the stretch of `agent.run` lifecycle from a `before`
 * to the `after` or `error` that settles it. A run whose first attempt threw and whose corrected
 * attempt settled is two rows, so `error` names only the attempt that failed.
 *
 * A `before` observed while an attempt is still open does not open another: it is a process
 * that resumed the run after the previous process died without a terminal record, and the row
 * counts it in `resumeCount`. The alternative, a row per process start, would leave the killed
 * process's row `running` for the rest of history.
 */
export interface PursuitRunProjection {
  readonly runId: string
  /** Zero-based position of this attempt among the run's attempts, in journal order. */
  readonly attemptIndex: number
  /** How many times a process resumed this attempt after a predecessor died mid-run. */
  readonly resumeCount: number
  readonly status: PursuitStatus
  readonly settledAt?: number
  readonly error?: string
  /** Runtime-classified root failure; absent in legacy observer history. */
  readonly failure?: RuntimeFailureCause
  /** Subscription execution of the root manager, ordered across seat changes. */
  readonly segments?: ReadonlyArray<SeatSegment>
  readonly resumeAt?: string
  /** Why a seat wait holds although a seat was granted, and what ends it. */
  readonly gateDetail?: string
  readonly firstSequence: number
  readonly lastSequence: number
  readonly firstObservedAt: number
  readonly lastObservedAt: number
  readonly eventCount: number
  readonly decisionCount: number
  readonly targets: Readonly<Record<string, number>>
  readonly decisions: Readonly<Record<string, number>>
  readonly totals: PursuitRunTotals
  /** The nodes, at any depth, whose own accounting is incomplete. Absent when there are none. */
  readonly spendGaps?: ReadonlyArray<SpendGap>
}

/**
 * What a run used over all its attempts, or `undefined` when the projection has no such run. Pass
 * the root's `runId`. A failed run that was retried, or a settled one that was reopened, has one
 * row per attempt, and each row holds only the work that attempt started. The other rows are nested
 * drivers' trees. They restate parts of the root's rows, so do not add them.
 */
export function pursuitRunTotals(
  pursuit: Pick<PursuitProjection, 'runs'>,
  runId: string,
): Pick<PursuitRunProjection, 'totals' | 'spendGaps'> | undefined {
  const attempts = pursuit.runs.filter((run) => run.runId === runId)
  const inclusive = sumSpend(attempts.map((run) => run.totals.inclusive))
  if (inclusive === undefined) return undefined
  const exclusiveByNode: Record<string, Spend> = {}
  for (const { totals } of attempts) {
    for (const [id, share] of Object.entries(totals.exclusiveByNode)) {
      const earlier = exclusiveByNode[id]
      exclusiveByNode[id] = earlier ? addSpend(earlier, share) : share
    }
  }
  const spendGaps = attempts.flatMap((run) => run.spendGaps ?? [])
  return {
    totals: { inclusive, exclusiveByNode },
    ...(spendGaps.length > 0 ? { spendGaps } : {}),
  }
}

export interface PursuitNodeProjection {
  readonly id: string
  readonly parentId?: string
  /** Node ids are scoped to this concrete Runtime tree; `(runId,id)` is identity. */
  readonly runId: string
  readonly label?: string
  /** The runner that executed this node — the executor's own name, not a harness guess. */
  readonly runtime?: string
  readonly depth?: number
  readonly assignmentId?: string
  /** The settled sibling this node replaced, as its manager's spawn named it. Absent on a node
   *  that replaced nothing. */
  readonly successorOf?: string
  readonly identity?: unknown
  readonly budget?: unknown
  readonly status: PursuitStatus
  readonly settledAt?: number
  /** The child work this node reported at settlement. Absent until a terminal record lands. */
  readonly spent?: Spend
  /** The turns this node drove itself, re-homed from its nested tree. A driver below it holds its
   *  own, so these add up over `nodes`. A floor until the node settles. Absent when it drove no
   *  turns. */
  readonly ownInference?: Spend
  /** What this node and everything below it used. Absent until a spend record lands; the run's
   *  `spendGaps` then names the node. */
  readonly usage?: PursuitNodeUsage
  /** What this node and everything below it cost, absent as `usage` is. */
  readonly cost?: PursuitNodeCost
  /** What the node consumed on the PLATFORM. Absent on a node that ran no box. */
  readonly platform?: PursuitNodePlatform
  readonly timing?: PursuitNodeTiming
  /** The kernel-minted attempt this node's execution binding is keyed on. */
  readonly attemptId?: string
  /** The runner-native execution the node bound to: a request, session, run, process, or tree. */
  readonly execution?: { readonly kind: string; readonly id: string }
  /** The model the materialization receipt names, when the runner reported one. */
  readonly model?: string
  /** The concrete backend the profile materialized onto. */
  readonly backend?: string
  readonly placement?: PursuitNodePlacement
  /** Model-call identifiers this node's own turns reported, in order, deduplicated. */
  readonly modelCalls?: ReadonlyArray<string>
  readonly materialization?: ProfileMaterializationReceipt
  readonly executionBindings?: ReadonlyArray<ExecutionBindingReceipt>
  /** What the provider itself reported serving, and why it is unknown when it is. */
  readonly providerModel?: ProviderModelExecutionEvidence
  /** Content-addressed pointer to this node's persisted tool trace, or why there is none. */
  readonly trace?: WorkerTraceEvidence
  readonly outRef?: string
  readonly score?: number
  readonly valid?: boolean
  readonly reason?: string
  readonly failure?: RuntimeFailureCause
  /** Subscription execution of this logical child, ordered across seat changes. */
  readonly segments?: ReadonlyArray<SeatSegment>
  readonly resumeAt?: string
  /** Why a seat wait holds although a seat was granted, and what ends it. */
  readonly gateDetail?: string
  readonly infra?: boolean
  /** Recorded by Runtime on the `agent.child` payload: `'pending'` at a retained child's
   *  settlement, `'released'` when root settlement destroyed its environment without recovery,
   *  `'release-unconfirmed'` when a final settlement closed its slot without confirming that.
   *  The status stays `down` — the split is a sibling fact, not a fourth status. A second
   *  `agent.child` for one node is already how a live-recovered child flips down→done, so the
   *  fold overwrites in observed order; that event's `settledAt` is the original settlement, so
   *  `settledAt` and `timing` do not move. */
  readonly retainedExecution?: RetainedExecutionState
  /** Why a retained child has no accepted result; see `RetainedPendingCause`. */
  readonly retainedPendingCause?: RetainedPendingCause
  /** When a final settlement closed a retained node's slot; absent while it is `'pending'`. */
  readonly releasedAt?: number
  /** Each channel on which the settled spend exceeded the node's reservation. The status is the
   *  node's own outcome: a `done` node that overspent still delivered its output. */
  readonly budgetViolation?: BudgetViolation
  readonly firstSequence: number
  readonly lastSequence: number
  readonly firstObservedAt: number
  readonly lastObservedAt: number
  readonly eventCount: number
  /** The turns this node itself sent to a provider. An attempt refused before dispatch is not one.
   *  History written before `accountingOnly` was observed counts a retained lead's turn twice. */
  readonly turnCount: number
}

export interface PursuitProjection {
  readonly pursuitId: string
  /** Number of records in this concrete execution journal. */
  readonly sequence: number
  /** Digest-chain tip for this concrete execution journal. */
  readonly chainTip: string
  readonly firstObservedAt: number
  readonly lastObservedAt: number
  readonly runs: readonly PursuitRunProjection[]
  readonly nodes: readonly PursuitNodeProjection[]
  readonly eventCount: number
  readonly decisionCount: number
}

type MutableRun = {
  -readonly [K in keyof Omit<
    PursuitRunProjection,
    'totals' | 'spendGaps' | 'segments' | 'targets' | 'decisions'
  >]: PursuitRunProjection[K]
} & {
  /** Whether this attempt has seen its own `before`; an attempt a journal opens without one
   *  treats the first `before` it meets as its start, not as a resume. */
  started: boolean
  segments?: SeatSegment[]
  targets: Record<string, number>
  decisions: Record<string, number>
  /** Inference the run root drove itself, attributable to no spawned node. */
  ownInference?: Spend
}

type MutableNode = {
  id: string
  parentId?: string
  runId: string
  /** The attempt whose process spawned this node; totals and gaps are folded per attempt. */
  attemptIndex: number
  label?: string
  runtime?: string
  depth?: number
  assignmentId?: string
  successorOf?: string
  identity?: unknown
  budget?: unknown
  status: PursuitStatus
  startedAt?: number
  settledAt?: number
  spent?: Spend
  ownInference?: Spend
  /** The turns of this driver's tree that its settlement still had to hand to its parent. */
  metered?: Spend
  reasoningTokens?: number
  firstOutputAt?: number
  firstTokenAt?: number
  attemptId?: string
  execution?: { kind: string; id: string }
  model?: string
  backend?: string
  placement?: PursuitNodePlacement
  modelCalls: string[]
  materialization?: ProfileMaterializationReceipt
  executionBindings?: ReadonlyArray<ExecutionBindingReceipt>
  providerModel?: ProviderModelExecutionEvidence
  trace?: WorkerTraceEvidence
  outRef?: string
  score?: number
  valid?: boolean
  reason?: string
  failure?: RuntimeFailureCause
  segments?: SeatSegment[]
  resumeAt?: string
  gateDetail?: string
  infra?: boolean
  retainedExecution?: RetainedExecutionState
  retainedPendingCause?: RetainedPendingCause
  releasedAt?: number
  budgetViolation?: BudgetViolation
  firstSequence: number
  lastSequence: number
  firstObservedAt: number
  lastObservedAt: number
  eventCount: number
  turnCount: number
}

/**
 * Fold one append-only execution journal into a deterministic operator projection.
 *
 * This is intentionally a READ model, not another state machine: it does not own
 * execution, cannot steer agents, and can be rebuilt from the journal at any time.
 * Projection verifies the complete hash chain first, so an operator view can never
 * silently render a mutated or reordered observer history as trustworthy state.
 *
 * Topology comes only from Runtime's canonical `agent.spawn` facts. Terminal node
 * state comes only from `agent.child`; concrete run state comes only from the root
 * `agent.run` lifecycle emitted by `supervisePursuit`, one row per attempt. Node identity is
 * scoped to the concrete Runtime run so independent trees may both contain `root:s0` without
 * aliasing, and a node belongs to the attempt that spawned it.
 *
 * Usage, cost and timing are reported at the class the runtime measured them at. A missing
 * class stays ABSENT and the run names the node in `spendGaps`; nothing here converts an
 * unmeasured channel into a zero, because a fabricated zero is indistinguishable from free work.
 */
export function projectPursuit(records: readonly ObserverRecord[]): PursuitProjection {
  if (records.length === 0) {
    throw new TypeError('projectPursuit: at least one observer record is required')
  }
  const pursuitId = records[0]!.pursuitId
  const verified = verifyObserverRecords(records, pursuitId)
  const attempts = new Map<string, MutableRun[]>()
  const nodes = new Map<string, MutableNode>()
  /** The driver node that owns each nested run, by the nested run's id. */
  const drivers = new Map<string, MutableNode>()
  let eventCount = 0
  let decisionCount = 0

  for (const record of verified) {
    const observed = record.event ?? record.decision
    if (!observed) throw new Error(`projectPursuit: record ${record.sequence} has no observation`)
    const run = currentAttempt(attempts, observed.runId, record)
    run.lastSequence = record.sequence
    run.lastObservedAt = record.observedAt

    if (record.event) {
      eventCount += 1
      run.eventCount += 1
      increment(run.targets, record.event.target)
      projectRunActivity(run, record)
      projectSpawnNode(nodes, drivers, record, run.attemptIndex)
      projectNodeActivity(nodes, record)
      projectSeat(run, nodes, record)
      projectTurn(run, nodes, drivers, record)
    } else if (record.decision) {
      decisionCount += 1
      run.decisionCount += 1
      increment(run.decisions, record.decision.kind)
    }
  }

  const accounts = accountNodes(attempts, nodes)

  const first = verified[0]!
  const last = verified.at(-1)!
  return Object.freeze({
    pursuitId,
    sequence: last.sequence,
    chainTip: last.digest,
    firstObservedAt: first.observedAt,
    lastObservedAt: last.observedAt,
    runs: Object.freeze(
      [...attempts.values()]
        .flat()
        .sort((a, b) => a.firstSequence - b.firstSequence || a.runId.localeCompare(b.runId))
        .map((run) => freezeRun(run, drivers.get(run.runId)?.status ?? run.status, accounts)),
    ),
    nodes: Object.freeze(
      [...nodes.values()]
        .sort(
          (a, b) =>
            a.firstSequence - b.firstSequence ||
            a.runId.localeCompare(b.runId) ||
            a.id.localeCompare(b.id),
        )
        .map((node) => freezeNode(node, accounts.of(node))),
    ),
    eventCount,
    decisionCount,
  })
}

function projectSeat(
  run: MutableRun,
  nodes: Map<string, MutableNode>,
  record: ObserverRecord,
): void {
  const event = record.event
  if (event?.target !== 'agent.seat') return
  const payload = recordValue(event.payload)
  const phase = stringField(payload, 'phase')
  const node = nodes.get(nodeKey(event.runId, stringField(payload, 'nodeId') ?? ''))
  const owner = node ?? run
  if (phase === 'paused') {
    const resumeAt = stringField(payload, 'resumeAt')
    if (resumeAt) owner.resumeAt = resumeAt
    const gateDetail = stringField(payload, 'detail')
    if (gateDetail) owner.gateDetail = gateDetail
    else delete owner.gateDetail
    return
  }
  if (phase === 'resumed') {
    delete owner.resumeAt
    delete owner.gateDetail
    return
  }
  const raw = recordValue(payload?.segment)
  const seat = stringField(raw, 'seat')
  const harness = stringField(raw, 'harness')
  const provider = stringField(raw, 'provider')
  const model = stringField(raw, 'model')
  const startedAt = stringField(raw, 'startedAt')
  if (!seat || !harness || !provider || !model || !startedAt) return
  if (owner.segments === undefined) owner.segments = []
  const segments = owner.segments
  if (phase === 'started') {
    if (!segments.some((segment) => segment.startedAt === startedAt && segment.seat === seat)) {
      segments.push({ seat, harness, provider, model, startedAt })
    }
  } else if (phase === 'ended') {
    const endedAt = stringField(raw, 'endedAt')
    const reason = stringField(raw, 'reason') as SeatSegment['reason']
    if (!endedAt || !reason) return
    const index = segments.findIndex(
      (segment) => segment.startedAt === startedAt && segment.seat === seat,
    )
    if (index >= 0) segments[index] = { seat, harness, provider, model, startedAt, endedAt, reason }
  }
}

/**
 * The attempt a record belongs to. An `agent.run` `before` opens a new attempt when the run has
 * none or its latest attempt already settled; on an open attempt it is a resume. Every other
 * record joins the latest attempt, and a journal that never emitted `before` gets attempt 0.
 */
function currentAttempt(
  attempts: Map<string, MutableRun[]>,
  runId: string,
  record: ObserverRecord,
): MutableRun {
  const list = attempts.get(runId) ?? []
  if (list.length === 0) attempts.set(runId, list)
  const latest = list.at(-1)
  const isStart = record.event?.target === 'agent.run' && record.event.phase === 'before'
  if (latest !== undefined && (!isStart || latest.status === 'running')) {
    if (isStart) {
      if (latest.started) latest.resumeCount += 1
      latest.started = true
    }
    return latest
  }
  const created: MutableRun = {
    runId,
    attemptIndex: list.length,
    resumeCount: 0,
    started: isStart,
    status: 'running',
    firstSequence: record.sequence,
    lastSequence: record.sequence,
    firstObservedAt: record.observedAt,
    lastObservedAt: record.observedAt,
    eventCount: 0,
    decisionCount: 0,
    targets: {},
    decisions: {},
  }
  list.push(created)
  return created
}

function projectRunActivity(run: MutableRun, record: ObserverRecord): void {
  const event = record.event
  if (event?.target !== 'agent.run') return
  const payload = recordValue(event.payload)
  const status = stringField(payload, 'status')
  const done = event.phase === 'after' || status === 'done'
  if (!done && event.phase !== 'error' && status !== 'failed') return
  // The `agent.run` hook payload spells a failure `failed`; the projection spells every
  // settled failure `down`, the journal's word, so run and node rows join on one vocabulary.
  run.status = done ? 'done' : 'down'
  run.settledAt = record.observedAt
  if (payload && Object.hasOwn(payload, 'failure'))
    run.failure = runtimeFailureCauseSchema.parse(payload.failure)
  const error = stringField(payload, 'error')
  if (error && (!done || run.failure !== undefined)) run.error = error
}

function nodeKey(runId: string, nodeId: string): string {
  return `${runId}\u0000${nodeId}`
}

function projectSpawnNode(
  nodes: Map<string, MutableNode>,
  drivers: Map<string, MutableNode>,
  record: ObserverRecord,
  attemptIndex: number,
): void {
  const event = record.event
  if (event?.target !== 'agent.spawn') return
  const payload = recordValue(event.payload)
  const childId = stringField(payload, 'childId')
  if (!childId) return
  const key = nodeKey(event.runId, childId)
  const existing = nodes.get(key)
  if (existing) {
    existing.lastSequence = record.sequence
    existing.lastObservedAt = record.observedAt
    existing.eventCount += 1
    return
  }
  const label = stringField(payload, 'label')
  const runtime = stringField(payload, 'runtime')
  const depth = numberField(payload, 'depth')
  const assignmentId = stringField(payload, 'assignmentId')
  const successorOf = stringField(payload, 'successorOf')
  const attemptId = stringField(payload, 'attemptId')
  const startedAt = numberField(payload, 'startedAt')
  const node: MutableNode = {
    id: childId,
    ...(event.parentId ? { parentId: event.parentId } : {}),
    runId: event.runId,
    attemptIndex,
    ...(label ? { label } : {}),
    ...(runtime ? { runtime } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(assignmentId ? { assignmentId } : {}),
    ...(successorOf ? { successorOf } : {}),
    ...(attemptId ? { attemptId } : {}),
    // A spawn that predates the `startedAt` fact falls back to when the record was observed:
    // the spawn event is emitted synchronously with the spawn, so the two agree to the ms.
    startedAt: startedAt ?? record.observedAt,
    ...(payload && Object.hasOwn(payload, 'identity') ? { identity: payload.identity } : {}),
    ...(payload && Object.hasOwn(payload, 'budget') ? { budget: payload.budget } : {}),
    status: 'running',
    modelCalls: [],
    firstSequence: record.sequence,
    lastSequence: record.sequence,
    firstObservedAt: record.observedAt,
    lastObservedAt: record.observedAt,
    eventCount: 1,
    turnCount: 0,
  }
  nodes.set(key, node)
  drivers.set(nestedDriverTreeRoot(event.runId, childId), node)
}

function projectNodeActivity(nodes: Map<string, MutableNode>, record: ObserverRecord): void {
  const event = record.event
  if (event === undefined) return
  if (event.target === 'agent.spawn') return
  const payload = recordValue(event.payload)
  const nodeId =
    stringField(payload, 'childId') ??
    stringField(payload, 'nodeId') ??
    stringField(payload, 'workerId')
  if (!nodeId) return
  const node = nodes.get(nodeKey(event.runId, nodeId))
  if (!node) return
  node.lastSequence = record.sequence
  node.lastObservedAt = record.observedAt
  node.eventCount += 1

  if (event.target !== 'agent.child') return
  const status = stringField(payload, 'status')
  if (status !== 'done' && status !== 'down') return
  node.status = status
  node.settledAt = numberField(payload, 'settledAt') ?? record.observedAt
  const startedAt = numberField(payload, 'startedAt')
  if (startedAt !== undefined) node.startedAt = startedAt
  if (payload && Object.hasOwn(payload, 'spent')) node.spent = spendField(payload, 'spent')
  const metered = spendField(payload, 'metered')
  if (metered) node.metered = node.metered ? addSpend(node.metered, metered) : metered
  const runtime = stringField(payload, 'runtime')
  if (runtime) node.runtime = runtime
  const outRef = stringField(payload, 'outRef')
  if (outRef) node.outRef = outRef
  const score = numberField(payload, 'score')
  if (score !== undefined) node.score = score
  const valid = booleanField(payload, 'valid')
  if (valid !== undefined) node.valid = valid
  const reason = stringField(payload, 'reason')
  if (reason) node.reason = reason
  if (status === 'done') node.failure = undefined
  else if (payload && Object.hasOwn(payload, 'failure')) {
    node.failure = runtimeFailureCauseSchema.parse(payload.failure)
  }
  const infra = booleanField(payload, 'infra')
  if (infra !== undefined) node.infra = infra
  const retained = stringField(payload, 'retainedExecution')
  if (retained === 'pending' || retained === 'released' || retained === 'release-unconfirmed') {
    node.retainedExecution = retained
  }
  const cause = stringField(payload, 'retainedPendingCause')
  if (
    cause === 'unobservable' ||
    cause === 'provider-contract' ||
    cause === 'request-rejected' ||
    cause === 'transport' ||
    cause === 'nested-recovery'
  )
    node.retainedPendingCause = cause
  const releasedAt = numberField(payload, 'releasedAt')
  if (releasedAt !== undefined) node.releasedAt = releasedAt
  const budgetViolation = budgetViolationField(payload)
  if (budgetViolation) node.budgetViolation = budgetViolation
  attachSettlementEvidence(node, payload)
}

/**
 * Read the receipts a settlement carries. Each is taken as reported: an `unknown` receipt keeps
 * its `status` and `reason` so a client can show WHY a model or backend is missing instead of
 * showing nothing, and a receipt that never landed leaves every derived field absent.
 */
function attachSettlementEvidence(
  node: MutableNode,
  payload: Record<string, unknown> | undefined,
): void {
  const providerModel = payload?.providerModel as ProviderModelExecutionEvidence | undefined
  if (providerModel && typeof providerModel === 'object') node.providerModel = providerModel
  const trace = payload?.trace as WorkerTraceEvidence | undefined
  if (trace && typeof trace === 'object') node.trace = trace
  const bindings = payload?.executionBindings
  if (Array.isArray(bindings) && bindings.length > 0) {
    node.executionBindings = bindings as ReadonlyArray<ExecutionBindingReceipt>
    const known = bindings.find(
      (binding): binding is Extract<ExecutionBindingReceipt, { status: 'known' }> =>
        recordValue(binding)?.status === 'known',
    )
    if (known) {
      node.placement = known.descriptor
      node.attemptId ??= known.attemptId
    }
  }
  const receipt = payload?.materialization as ProfileMaterializationReceipt | undefined
  if (!receipt || typeof receipt !== 'object') return
  node.materialization = receipt
  if (receipt.status !== 'known') return
  node.backend = receipt.backend
  if (receipt.model.status === 'known') node.model = receipt.model.id
  node.execution = { kind: receipt.execution.kind, id: receipt.execution.id }
}

/**
 * Fold one metered turn onto whoever drove it. `agent.turn` names its subject in `parentId` — the
 * node making the call — not in the payload, because the caller IS the subject. A turn the run
 * root drove belongs to no spawned node of that run and lands on the run instead, so the run's
 * totals stay complete without inventing a node for the root. When the run is a nested driver's own
 * tree, the turn is also that driver's activity; {@link accountNodes} carries its spend up.
 */
function projectTurn(
  run: MutableRun,
  nodes: Map<string, MutableNode>,
  drivers: ReadonlyMap<string, MutableNode>,
  record: ObserverRecord,
): void {
  const event = record.event
  if (event?.target !== 'agent.turn') return
  const payload = recordValue(event.payload)
  const spend = spendField(payload, 'spend')
  const subject = event.parentId
  if (subject === undefined) return
  const spawned = nodes.get(nodeKey(event.runId, subject))
  const meter = spawned ?? run
  if (spend) meter.ownInference = meter.ownInference ? addSpend(meter.ownInference, spend) : spend
  const node = spawned ?? drivers.get(event.runId)
  if (!node) return
  node.lastSequence = record.sequence
  node.lastObservedAt = record.observedAt
  // No provider saw this attempt, so it is neither a turn nor output.
  if (payload?.telemetry === 'known-zero-before-dispatch') return
  // A manager's own receipts settle in a second record of the same turn.
  if (payload?.accountingOnly !== true) node.turnCount += 1
  if (spend) node.firstOutputAt ??= record.observedAt
  const reasoning = numberField(payload, 'reasoningTokens')
  if (reasoning !== undefined) node.reasoningTokens = (node.reasoningTokens ?? 0) + reasoning
  const firstTokenAt = numberField(payload, 'firstTokenAt')
  if (firstTokenAt !== undefined) node.firstTokenAt ??= firstTokenAt
  const model = stringField(payload, 'model')
  if (model) node.model ??= model
  const callId = stringField(payload, 'callId')
  if (callId && !node.modelCalls.includes(callId)) node.modelCalls.push(callId)
}

/**
 * What one node used. `team` is every turn and piece of work in the tree it owns, its own included.
 * `share` is the node's own part, so the shares of a tree add up to its root's `team`. Each says
 * `tokensKnown: false` or `usdKnown: false` while it is a floor. Absent means nothing was recorded.
 */
interface NodeAccount {
  readonly below: readonly MutableNode[]
  readonly own?: Spend
  readonly team?: Spend
  readonly share?: Spend
  /** The turns metered in that tree. A settlement's `spent` holds the work without them. */
  readonly inference?: Spend
  readonly reasoning?: number
}

interface RunAccounts {
  readonly of: (node: MutableNode) => NodeAccount
  /** The nodes of a run whose parent is not another node of that run. */
  readonly top: (runId: string) => readonly MutableNode[]
}

type SpendFlag = 'tokensKnown' | 'usdKnown'

/**
 * The one owner of node accounting, for a driver at any depth.
 *
 * A driver's history holds its team's use twice: record by record under its nested run's id, and
 * summed in its own settlement. Neither is always whole. The settlement is absent while the driver
 * runs, and older ones leave out a worker that was still pending; a killed process can lose a
 * worker's last record. Both are lower bounds of the same work, so the larger one is the figure.
 * It is complete only when the driver settled and nothing in its tree is open or unmeasured.
 */
function accountNodes(
  attempts: ReadonlyMap<string, readonly MutableRun[]>,
  nodes: ReadonlyMap<string, MutableNode>,
): RunAccounts {
  const lists = new Map<string, MutableNode[]>()
  for (const node of nodes.values()) {
    const parent = nodeKey(node.runId, node.parentId ?? '')
    const key = nodes.has(parent) ? parent : node.runId
    const list = lists.get(key)
    if (list) list.push(node)
    else lists.set(key, [node])
  }
  const top = (runId: string): readonly MutableNode[] => lists.get(runId) ?? []
  const accounts = new Map<MutableNode, NodeAccount>()
  const of = (node: MutableNode): NodeAccount => {
    const known = accounts.get(node)
    if (known) return known
    const nestedRun = nestedDriverTreeRoot(node.runId, node.id)
    const below = [...top(nestedRun), ...(lists.get(nodeKey(node.runId, node.id)) ?? [])]
    // A malformed history can name a node its own ancestor: it then reads as recorded nothing.
    accounts.set(node, { below: [] })
    const parts = below.map(of)
    const inferenceBelow = sumSpend(parts.map((part) => part.inference))
    const nestedTurns = (attempts.get(nestedRun) ?? []).map((run) => run.ownInference)
    // `metered` is the part of the tree's turns that its parent had not received yet. It counts
    // only in history that kept no turns, where it is all of them.
    const turns =
      sumSpend([node.ownInference, ...nestedTurns]) ?? withoutSpend(node.metered, inferenceBelow)
    const inference = sumSpend([turns, inferenceBelow])
    const work = sumSpend(parts.map((part) => part.team))
    const recorded = sumSpend([turns, work])
    const settled = node.spent && sumSpend([node.spent, inference])
    const team = settled && !exceeds(recorded, settled) ? settled : recorded
    let share = team
    if (work) {
      share = turns ?? (settled && zeroSpend())
      if (exceeds(settled, recorded)) share = withoutSpend(settled, work)
    }

    const turnsKnown = (flag: SpendFlag) => !turns || isKnown(turns, flag)
    const settledKnown = (flag: SpendFlag) => !!node.spent && isKnown(node.spent, flag)
    const workKnown = (flag: SpendFlag) =>
      parts.every((part) => part.team !== undefined && isKnown(part.team, flag))
    // A settlement marked for a worker below says nothing against its driver's own turns, unless
    // the driver itself was given up while it might still run.
    const shareKnown = (flag: SpendFlag) =>
      settledKnown(flag) || (!!node.spent && !node.retainedExecution && !workKnown(flag))
    const teamKnown = (flag: SpendFlag) => settledKnown(flag) && workKnown(flag)
    const account: NodeAccount = {
      below,
      own: turns && asFloor(turns, () => node.status !== 'running'),
      team: team && asFloor(team, (flag) => turnsKnown(flag) && teamKnown(flag)),
      share: share && asFloor(share, (flag) => turnsKnown(flag) && shareKnown(flag)),
      inference,
      reasoning: parts.reduce(
        (sum, { reasoning }) => (reasoning === undefined ? sum : (sum ?? 0) + reasoning),
        node.reasoningTokens,
      ),
    }
    accounts.set(node, account)
    return account
  }
  return { of, top }
}

function sumSpend(spends: readonly (Spend | undefined)[]): Spend | undefined {
  const present = spends.filter((spend) => spend !== undefined)
  return present.length > 0 ? present.reduce(addSpend) : undefined
}

function withoutSpend(spend: Spend | undefined, part: Spend | undefined): Spend | undefined {
  return spend && part ? subtractSpend(spend, part) : spend
}

function isKnown(spend: Spend, flag: SpendFlag): boolean {
  if (flag === 'usdKnown') return usdReported(spend)
  return spend.tokensKnown !== false && spend.tokens.tokensKnown !== false
}

/** The spend, with each channel that is not complete marked as a floor. */
function asFloor(spend: Spend, complete: (flag: SpendFlag) => boolean): Spend {
  return {
    ...spend,
    ...(complete('tokensKnown') ? {} : { tokensKnown: false }),
    ...(complete('usdKnown') ? {} : { usdKnown: false }),
  }
}

/** Whether `a` records more use than `b`, by tokens and then by dollars beyond rounding. */
function exceeds(a: Spend | undefined, b: Spend | undefined): boolean {
  if (a === undefined || b === undefined) return a !== undefined
  const tokens = a.tokens.input + a.tokens.output - b.tokens.input - b.tokens.output
  return tokens === 0 ? a.usd - b.usd > 1e-9 : tokens > 0
}

/** The nodes of one attempt and everything their teams hold, each once. */
function attemptNodes(run: MutableRun, accounts: RunAccounts): MutableNode[] {
  const all: MutableNode[] = []
  const visit = (node: MutableNode): void => {
    all.push(node)
    for (const child of accounts.of(node).below) visit(child)
  }
  for (const node of accounts.top(run.runId)) {
    if (node.attemptIndex === run.attemptIndex) visit(node)
  }
  return all
}

/** The run counted once, and the share of every node in it at any depth. */
function runTotals(
  run: MutableRun,
  running: boolean,
  nodes: readonly MutableNode[],
  accounts: RunAccounts,
): PursuitRunTotals {
  const own = run.ownInference && asFloor(run.ownInference, () => !running)
  const exclusiveByNode: Record<string, Spend> = own ? { [run.runId]: own } : {}
  for (const node of nodes) {
    const { share } = accounts.of(node)
    if (share) exclusiveByNode[node.id] = share
  }
  const teams = accounts
    .top(run.runId)
    .filter((node) => node.attemptIndex === run.attemptIndex)
    .map((node) => accounts.of(node).team)
  const total = sumSpend([own, ...teams]) ?? zeroSpend()
  const complete = !running && !teams.includes(undefined)
  return Object.freeze({
    inclusive: Object.freeze(asFloor(total, () => complete)),
    exclusiveByNode: Object.freeze(exclusiveByNode),
  })
}

/**
 * Remove a child's reported total from its parent's. Per channel, never below zero: a parent whose
 * executor reported less than its children did is a reporting gap, and a negative exclusive share
 * would be a fabricated number rather than a measurement.
 */
function subtractSpend(a: Spend, b: Spend): Spend {
  const tokens = { ...a.tokens }
  tokens.input = Math.max(0, tokens.input - b.tokens.input)
  tokens.output = Math.max(0, tokens.output - b.tokens.output)
  if (a.tokens.cacheRead !== undefined)
    tokens.cacheRead = Math.max(0, a.tokens.cacheRead - (b.tokens.cacheRead ?? 0))
  if (a.tokens.cacheWrite !== undefined)
    tokens.cacheWrite = Math.max(0, a.tokens.cacheWrite - (b.tokens.cacheWrite ?? 0))
  if (a.tokens.freshInput !== undefined)
    tokens.freshInput = Math.max(0, a.tokens.freshInput - (b.tokens.freshInput ?? 0))
  return {
    iterations: Math.max(0, a.iterations - b.iterations),
    tokens,
    ...(a.tokensKnown === false || b.tokensKnown === false ? { tokensKnown: false } : {}),
    usd: Math.max(0, a.usd - b.usd),
    ...(usdReported(a) && usdReported(b) ? {} : { usdKnown: false }),
    ...(a.usdEstimated !== undefined
      ? { usdEstimated: Math.max(0, a.usdEstimated - (b.usdEstimated ?? 0)) }
      : {}),
    ms: Math.max(0, a.ms - b.ms),
  }
}

/** The root of one run and its nodes, at any depth, whose own accounting is incomplete, in the
 *  vocabulary the supervisor already uses: `never-settled` = no terminal record, so every channel
 *  is unaccounted; `unreported` = a record landed with a channel the provider did not report, so it
 *  is a floor. The root has no row in `nodes`: its id is the run's, its turns are its records. */
function runSpendGaps(
  run: MutableRun,
  nodes: readonly MutableNode[],
  accounts: RunAccounts,
): SpendGap[] {
  const gaps: SpendGap[] = []
  const turns = run.ownInference
  const unmeasured: SpendChannel[] = []
  if (turns && !isKnown(turns, 'tokensKnown')) unmeasured.push('tokens')
  if (turns && !isKnown(turns, 'usdKnown')) unmeasured.push('usd')
  if (unmeasured.length > 0) gaps.push({ id: run.runId, kind: 'unreported', channels: unmeasured })
  for (const node of nodes) {
    const { share } = accounts.of(node)
    const running = node.status === 'running'
    const channels: SpendChannel[] = []
    if (running || !share || !isKnown(share, 'tokensKnown')) channels.push('tokens')
    if (running || !share || !isKnown(share, 'usdKnown')) channels.push('usd')
    if (channels.length === 0) continue
    gaps.push({
      id: node.id,
      ...(node.label !== undefined ? { label: node.label } : {}),
      kind: running ? 'never-settled' : 'unreported',
      channels,
    })
  }
  return gaps
}

function usageOf(total: Spend, reasoning: number | undefined): PursuitNodeUsage {
  return {
    ...cloneTokenUsage(total.tokens),
    ...(reasoning !== undefined ? { reasoning } : {}),
    tokensKnown: isKnown(total, 'tokensKnown'),
  }
}

function costOf(total: Spend): PursuitNodeCost {
  const usdKnown = isKnown(total, 'usdKnown')
  const estimated = total.usdEstimated
  const provenance: PursuitCostProvenance = usdKnown
    ? estimated === undefined || estimated === 0
      ? 'reported'
      : 'partial'
    : estimated === undefined
      ? 'unknown'
      : estimated >= total.usd
        ? 'estimated'
        : 'partial'
  return {
    usd: total.usd,
    usdKnown,
    ...(estimated !== undefined ? { usdEstimated: estimated } : {}),
    provenance,
  }
}

/** The platform block, or nothing at all when the node's spend names no box channel. */
function platformOf(total: Spend): PursuitNodePlatform | undefined {
  if (total.boxMinutesProvenance === undefined) return undefined
  return {
    ...(total.boxMinutes !== undefined ? { boxMinutes: total.boxMinutes } : {}),
    boxMinutesKnown: total.boxMinutesKnown === true,
    provenance: total.boxMinutesProvenance,
  }
}

function timingOf(node: MutableNode): PursuitNodeTiming | undefined {
  if (node.startedAt === undefined) return undefined
  return {
    startedAt: node.startedAt,
    ...(node.firstOutputAt !== undefined ? { firstOutputAt: node.firstOutputAt } : {}),
    ...(node.firstTokenAt !== undefined ? { firstTokenAt: node.firstTokenAt } : {}),
    ...(node.settledAt !== undefined ? { settledAt: node.settledAt } : {}),
    ...(node.settledAt !== undefined
      ? { wallMs: Math.max(0, node.settledAt - node.startedAt) }
      : {}),
  }
}

/** `status` is the owner's: a nested run has no lifecycle record, it ends with its driver. */
function freezeRun(
  run: MutableRun,
  status: PursuitStatus,
  accounts: RunAccounts,
): PursuitRunProjection {
  const nodes = attemptNodes(run, accounts)
  const gaps = runSpendGaps(run, nodes, accounts)
  const { ownInference: _ownInference, started: _started, segments, ...rest } = run
  return Object.freeze({
    ...rest,
    ...(segments?.length
      ? { segments: Object.freeze(segments.map((segment) => Object.freeze(segment))) }
      : {}),
    targets: Object.freeze({ ...run.targets }),
    decisions: Object.freeze({ ...run.decisions }),
    totals: runTotals(run, status === 'running', nodes, accounts),
    ...(gaps.length > 0 ? { spendGaps: Object.freeze(gaps) } : {}),
  })
}

function freezeNode(node: MutableNode, account: NodeAccount): PursuitNodeProjection {
  const {
    modelCalls,
    segments,
    reasoningTokens: _reasoningTokens,
    startedAt: _startedAt,
    attemptIndex: _attemptIndex,
    metered: _metered,
    ownInference: _ownInference,
    ...rest
  } = node
  const { own, team: total, reasoning } = account
  const timing = timingOf(node)
  return Object.freeze({
    ...rest,
    ...(segments?.length
      ? { segments: Object.freeze(segments.map((segment) => Object.freeze(segment))) }
      : {}),
    ...(modelCalls.length > 0 ? { modelCalls: Object.freeze([...modelCalls]) } : {}),
    ...(own ? { ownInference: own } : {}),
    ...(total !== undefined ? { usage: usageOf(total, reasoning), cost: costOf(total) } : {}),
    ...(total !== undefined && platformOf(total) !== undefined
      ? { platform: platformOf(total) }
      : {}),
    ...(timing !== undefined ? { timing } : {}),
  })
}

function increment(
  target: Record<string, number>,
  key: RuntimeHookTarget | RuntimeDecisionKind,
): void {
  target[key] = (target[key] ?? 0) + 1
}

/** Read a journaled `Spend` without trusting the wire: a record missing the conserved channels is
 *  not a zero-cost turn, it is an unparseable one, and it must not enter a total. */
function spendField(value: Record<string, unknown> | undefined, key: string): Spend | undefined {
  const field = recordValue(value?.[key])
  if (!field) return undefined
  const tokens = recordValue(field.tokens)
  if (typeof field.usd !== 'number' || !Number.isFinite(field.usd)) return undefined
  if (!tokens || typeof tokens.input !== 'number' || typeof tokens.output !== 'number') {
    return undefined
  }
  return cloneSpend(field as unknown as Spend)
}

/** Read a journaled overspend without trusting the wire: one malformed channel drops the record,
 *  so an unparseable entry is never reported as an overspend of some size. */
function budgetViolationField(
  value: Record<string, unknown> | undefined,
): BudgetViolation | undefined {
  const overspent = recordValue(value?.budgetViolation)?.overspent
  if (!Array.isArray(overspent) || overspent.length === 0) return undefined
  const entries: BudgetOverspend[] = []
  for (const raw of overspent) {
    const entry = recordValue(raw)
    const channel = stringField(entry, 'channel')
    const reserved = numberField(entry, 'reserved')
    const spent = numberField(entry, 'spent')
    if (channel === undefined || reserved === undefined || spent === undefined) return undefined
    entries.push({
      channel: channel as BudgetOverspend['channel'],
      reserved,
      spent,
      ...(entry?.highestPrice === true ? { highestPrice: true } : {}),
    })
  }
  return { overspent: entries }
}

function stringField(value: Record<string, unknown> | undefined, key: string): string | undefined {
  const field = value?.[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

function numberField(value: Record<string, unknown> | undefined, key: string): number | undefined {
  const field = value?.[key]
  return typeof field === 'number' && Number.isFinite(field) ? field : undefined
}

function booleanField(
  value: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const field = value?.[key]
  return typeof field === 'boolean' ? field : undefined
}
