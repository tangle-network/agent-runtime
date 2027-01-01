import type { DefaultVerdict } from '@tangle-network/agent-eval'
import type { CreateAgentEnvironmentInput } from '@tangle-network/agent-interface/environment-provider'
import type { RuntimeFailureCause } from '../../failure-cause'
import type { HarnessTranscriptEvidence } from '../../harness-transcript'
import type { GoodWhen, WorkJudgement } from '../judgement'
import type { MachineWait } from '../progress'
import type { RetainedPendingCause } from '../retained-executor'
import type { Budget, BudgetViolation, Spend } from './accounting'
import type {
  ExecutionBindingReceipt,
  NodeExecutionIdentity,
  ProfileMaterializationReceipt,
} from './execution-identity'
import type { SpawnModelSubstitution } from './executor-construction'
import type { Runtime, WorkerTraceEvidence } from './executor-port'
import type { ProviderModelExecutionEvidence } from './supervisor-result'

/** `'queued'` is an admitted child that holds its budget slice and waits for a worker slot
 *  (`workerSlots`); it runs nothing until the allocator grants one. `'acquiring'` is first-class
 *  (M1): a node spends real time + reaps an orphan box during sandbox acquire BEFORE it is
 *  `running`, so abort must be defined over it. */
export type NodeStatus =
  | 'pending'
  | 'queued'
  | 'acquiring'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled'

/** Deterministic node id — `${parent}:s${seq}` from the cursor order, never wall-clock. */
export type NodeId = string

export interface SpawnOpts {
  readonly budget: Budget
  readonly label: string
  /** Manager-scoped semantic assignment identity. Unlike `key`, this names every spawn, including
   * unkeyed siblings, so product traces can join authorization, node, and backend execution. */
  readonly assignmentId?: string
  /** The machine this spawn asked for. Journaled, so a recovery asks for the same one. */
  readonly resources?: CreateAgentEnvironmentInput['resources']
  /** Teardown grace handed to the executor when this node is reaped. */
  readonly shutdown?: number | 'brutalKill' | 'infinity'
  /**
   * Semantic identity of this assignment ACROSS process lifetimes; a keyed spawn is idempotent per
   * key. A key that settled `done` (here or in a journaled prior process) returns that committed
   * result (`prior.state: 'completed'`) without paying again. A key that settled `down` spawns
   * fresh (`prior.state: 'retried'`); a resume derives that `down` for an interrupted `inline`
   * attempt, which cannot outlive its process. A key whose un-settled attempt may still run
   * elsewhere (`sandbox`/`cli`/`router`) is refused (`'in-doubt'`) until it is recovered. A
   * resume's recovered LIVE child goes to the key's first spawn (`prior.state: 'recovered'`); any
   * other spawn of a LIVE key is refused (`'duplicate-key'`). Unkeyed spawns always run.
   */
  readonly key?: string
  /** The sibling node this spawn revises or replaces, so a run's record names which worker took over
   *  whose work. The caller asserts the relation; the coordination `spawn_worker` tool admits any
   *  worker of the same manager, live or settled. Journaled on `spawned` and on the `agent.spawn` hook. */
  readonly successorOf?: NodeId
  /** What the manager said would show this child's work is good. Journaled on `spawned`; the run's
   *  `judgeWorker` answers it when the child finishes. */
  readonly goodWhen?: GoodWhen
  /**
   * With `key`: when the key's committed result ended over its budget and its environment is still
   * held, continue that session in a NEW node (`prior.state: 'continued'`) instead of returning the
   * result. The coordination tool sets it when the manager re-spawns the key with a `budget`.
   */
  readonly continueHeld?: boolean
  /**
   * Keep this child's computer once it finished with a result, stopped and with its files, so that
   * a later spawn can call the child back (`returnTo`). It stays until this scope ends, for at most
   * `returned-worker-seconds`. A child that failed, was cancelled, or has no budget left in its
   * scope keeps none, and neither does one whose provider cannot stop a computer and start it again.
   */
  readonly returnable?: boolean
  /**
   * Go on in the environment and session of this finished child, with this spawn's task as its next
   * instruction. A NEW node with its own budget and result (`prior.state: 'continued'`). It needs
   * the same profile. Throws when that child keeps no computer (any more), and with a `key`, whose
   * work is done once.
   */
  readonly returnTo?: NodeId
}

/** Fail-closed spawn rejections: an exhausted pool, a dollar request against a root that budgets
 *  no dollars, an exceeded recursion ceiling, a full tree-wide worker allocation, a `key` already
 *  claimed LIVE in this scope, a key whose prior remote execution has no terminal receipt, or a
 *  run that has already reached its join barrier.
 *
 * `usd-unbudgeted` is separate from `budget-exhausted`: an exhausted pool may admit a smaller
 * request, while an unbudgeted dollar channel refuses every amount until the ROOT names `maxUsd`.
 *
 * `scope-settled` is separate from `scope-aborted` for the same reason: nothing cancelled this
 * run, its driver simply finished. A caller that outlived the request it was serving (a background
 * tool invocation still holding the driver's verbs) gets a refusal it can record, instead of a
 * child nobody joins. */
export type SpawnRejection =
  | 'budget-exhausted'
  | 'usd-unbudgeted'
  | 'depth-exceeded'
  | 'duplicate-key'
  | 'in-doubt'
  | 'invalid-identity'
  | 'key-conflict'
  | 'scope-aborted'
  | 'scope-settled'

/**
 * What a KEYED spawn resolved to when the key had a prior attempt; absent on a fresh or unkeyed
 * spawn. `'completed'` spawned NOTHING: the handle is the prior settled node and `settled` its
 * committed result. `'retried'` spawned fresh after a `down`. A start with no terminal receipt is
 * refused as `'in-doubt'`, keeps its charged reservation, and needs exact recovery first.
 */
export type SpawnPrior<Out = unknown> =
  | { readonly state: 'completed'; readonly settled: Settled<Out> & { kind: 'done' } }
  /** A NEW node continues the prior node's held environment and session (`SpawnOpts.continueHeld`,
   *  `SpawnOpts.returnTo`). */
  | { readonly state: 'continued'; readonly priorId: NodeId; readonly environmentId: string }
  | { readonly state: 'retried'; readonly priorId: NodeId; readonly reason: string }
  /** Nothing new ran: the handle is the live child this scope's resume recovered (`priorId`). */
  | { readonly state: 'recovered'; readonly priorId: NodeId }

/**
 * A live child handle. `abort()` is defined over the ACQUIRE lifecycle: it chains into
 * the `acquireSandbox` signal and reaps a find-by-name orphan box, so a node aborted
 * mid-acquire never leaks (M1).
 */
export interface Handle<Out> {
  readonly id: NodeId
  readonly label: string
  readonly status: NodeStatus
  /** Manager-scoped assignment identity supplied at admission. */
  readonly assignmentId?: string
  /** Durable identity of the authorized profile/task/candidate represented by this handle. */
  readonly identity?: NodeExecutionIdentity
  /** Stable execution plan once Runtime has committed it. */
  readonly materialization?: ProfileMaterializationReceipt
  /** Immutable per-attempt backend bindings committed so far, oldest first. */
  readonly executionBindings?: ReadonlyArray<ExecutionBindingReceipt>
  /** Present when authorization ran this child on another model than its parent authored. */
  readonly modelSubstitution?: SpawnModelSubstitution
  abort(reason?: string): void
  /** Phantom: binds the handle to the child's output type so `spawn<C>` returns a
   *  `Handle<C>` distinct from a `Handle<other>`. Type-only — never present at runtime. */
  readonly __out?: Out
}

/**
 * A settled child, delivered by `scope.next()`. `seq` is the monotonic cursor order
 * `next()` yielded this settlement (B2) — NOT wall-clock — and replay delivers strictly
 * in `seq` order. `outRef` rehydrates `out` from the `ResultBlobStore` on replay.
 */
export type Settled<Out> =
  | {
      kind: 'done'
      handle: Handle<Out>
      out: Out
      outRef: string
      verdict?: DefaultVerdict
      /** Whether the output was good and who said so; `verdict` says only that it completed. */
      judgement?: WorkJudgement
      spent: Spend
      /** Provider model evidence for every inference attempt owned by this node. */
      providerModel?: ProviderModelExecutionEvidence
      /** Structured tool evidence captured before this settlement was journaled. */
      trace: WorkerTraceEvidence
      /** Whether the child's OWN harness transcript survived its environment, or why it did not.
       *  A SIBLING of `trace`, not a field inside it: `trace` carries the supervisor's tool spans
       *  (toolName, args, status, callId, startedAt === endedAt) and nothing the child said, and a
       *  child with zero tool spans has an UNAVAILABLE trace — so a receipt nested inside the
       *  available arm could never describe exactly the children that need it most (#1244). */
      harnessTranscript?: HarnessTranscriptEvidence
      /** Present when the measured spend exceeded this child's reservation. */
      budgetViolation?: BudgetViolation
      /** Why this child's environment was not confirmed closed when it settled: its close failed,
       *  nothing proved that its agent had stopped, or it is kept as evidence. The result stands.
       *  A later close may still succeed; the run's `teardownUnconfirmed` names what is left. */
      unprovenStop?: string
      /** Present when this child led workers of its own: a bounded account of its team. */
      subtree?: SubtreeSummary
      /** Epoch ms parsed from the durable settlement record when available. */
      settledAt?: number
      seq: number
    }
  | {
      kind: 'down'
      handle: Handle<Out>
      reason: string
      /** Retained output evidence, when execution returned an artifact before this failure.
       * Its presence does not make the result successful or eligible for selection. */
      outRef?: string
      /** `true` = the platform, not the work, ended this child (excluded from merge `n` /
       *  equal-k); `false` = the runtime knows the work itself failed (an ordinary thrown result);
       *  absent = the executor's envelope reported a failure the runtime cannot attribute either
       *  way. Absent is a stated unknown, never a euphemism for `false`: until 2026-09-20 the
       *  envelope path stamped `false` unconditionally and caught 1 of 78 platform losses. */
      infra?: boolean
      /** Partial structured tool evidence captured before this failure was journaled. */
      trace: WorkerTraceEvidence
      /** The child's own harness transcript, read out of its environment at the last moment it
       *  was live, or the named reason it could not be. This is the path the capture existed
       *  for and never covered: a dropped child produces no result artifact, so before #1244
       *  its reasoning was destroyed with its box. */
      harnessTranscript?: HarnessTranscriptEvidence
      /** Partial provider model evidence survives an aborted or failed execution. */
      providerModel?: ProviderModelExecutionEvidence
      /** Present when the spend reconciled for this child exceeded its reservation. */
      budgetViolation?: BudgetViolation
      /** Present only when this child's provider execution was RETAINED (see
       *  `RetainedExecutionState`); absent on an ordinary down. `'pending'` on the settlement the
       *  driver receives at the reconcile; `'released'` or `'release-unconfirmed'` on the
       *  replayed settlement of a node a final settlement closed. The driver and every replay
       *  reader see the fact the journal
       *  states, so a reader never splits this population on `reason` text — which is identical
       *  on every one of these children. */
      retainedExecution?: RetainedExecutionState
      /** WHY the retained execution has no accepted result, as a value: the safety refusal
       *  (`'unobservable'`) against a provider contract violation, a rejected request, a lost
       *  transport, or a nested recovery that could not be reconstructed. Present iff
       *  `retainedExecution` is; the `reason` text names the same thing, but a reader must never
       *  have to parse it (#1204). */
      retainedPendingCause?: RetainedPendingCause
      /** Typed terminal diagnosis, preserved by the journal and replay. Legacy records may omit it. */
      failure?: RuntimeFailureCause
      /** Present when this child led workers of its own: a bounded account of its team. */
      subtree?: SubtreeSummary
      /** Epoch ms parsed from the durable settlement/cancellation record when available. */
      settledAt?: number
      seq: number
    }

/**
 * A bounded account of the team a manager led, carried up on its settlement.
 *
 * A lead reads its children's summaries instead of every descendant's output: the counts cover
 * the whole subtree, and `results` lists only the manager's own direct children, best first.
 * Every listed result stays addressable by its content address (`outRef`), so the lead can read
 * any one of them in full. The summary is bounded at every level, so a tree of hundreds of agents
 * reaches its root as a handful of summaries.
 */
export interface SubtreeSummary {
  /** Spawned agents below this node, at every depth. */
  readonly agents: number
  /** Levels below this node: `1` when it led only workers that led no one. */
  readonly depth: number
  /** Agents below this node that settled done. */
  readonly done: number
  /** Agents below this node that settled down or were cancelled. */
  readonly down: number
  /** This node's own direct children, done before down and then by score, at most
   *  `SUBTREE_RESULT_LIMIT` of them. */
  readonly results: ReadonlyArray<SubtreeResult>
  /** Direct children not listed in `results`. */
  readonly omitted: number
  /** The dollar limit over this node that was closed when it ended, and why. It could start no
   *  further turn or worker, so its result can be a part of the work, or missing. */
  readonly dollarLimit?: string
}

/** One direct child of a manager, as its lead sees it in a {@link SubtreeSummary}. */
export interface SubtreeResult {
  readonly id: NodeId
  readonly label: string
  readonly status: 'done' | 'down'
  /** Content address of the child's retained output, when it produced one. */
  readonly outRef?: string
  readonly score?: number
  /** Agents in this child's own subtree, itself excluded. */
  readonly agents: number
}

export interface NodeSnapshot {
  /** Typed terminal diagnosis, beside status and never a replacement for lifecycle reason. */
  readonly failure?: RuntimeFailureCause
  readonly id: NodeId
  readonly parent?: NodeId
  readonly label: string
  readonly status: NodeStatus
  readonly runtime: Runtime
  readonly budget: Budget
  /** Why a waiting node has not started: the admission gate it holds on (`slot`, `budget` or
   *  `seat`). Absent once admitted. A `seat` gate means it waits for a model seat, not a worker
   *  slot. `slot` also covers a wait for one of the run's `environmentPlaces`. */
  readonly gate?: 'budget' | 'slot' | 'seat'
  /** ISO 8601 reopen time for `gate`, when the gate declares one (a seat gate). Absent on a
   *  slot/budget gate, which clears as soon as capacity frees. */
  readonly resumeAt?: string
  /** Why a `seat` gate holds it although a seat was granted, and what ends that wait. Absent when
   *  its seats are only exhausted. */
  readonly gateDetail?: string
  /** Present while an admitted node has no machine to run on: its provider is still placing it, or
   *  refused and is asked again. Its status is `acquiring`. */
  readonly machineWait?: MachineWait
  /** Epoch ms of this node's own execution deadline, from its admission grant when known. A node
   *  that is told at its time box goes on after it while it progresses. */
  readonly deadlineAt?: number
  /** Epoch ms at which Runtime stops this waiting node for time, whatever it does: the run's
   *  deadline, or its own time box when `deadlineCheckIn` is `false`. A `resumeAt` at or after it
   *  means the node cannot run in this run. Known only in the live tree. */
  readonly stopAt?: number
  /** Exact nested journal tree owned by this node, when Runtime attested recursive ownership. */
  readonly ownedTreeRoot?: NodeId
  /** Manager-scoped assignment identity, including deterministic ids for unkeyed siblings. */
  readonly assignmentId?: string
  readonly identity?: NodeExecutionIdentity
  /** Present when authorization ran this node on another model than its parent authored. */
  readonly modelSubstitution?: SpawnModelSubstitution
  /** Kernel-owned execution evidence. `unknown` is distinct from a known zero/empty plan. */
  readonly materialization?: ProfileMaterializationReceipt
  /** Immutable attempt bindings, oldest first. A retried/resumed node may have more than one. */
  readonly executionBindings?: ReadonlyArray<ExecutionBindingReceipt>
  /** Epoch ms of the terminal journal record; absent while live or when legacy evidence lacks it. */
  readonly settledAt?: number
  /** Epoch ms of the spawn journal record; absent when legacy evidence lacks a parseable `at`. */
  readonly spawnedAt?: number
  /** Conserved spend so far for this node and its descendants; its grant bounds this. */
  readonly spent: Spend
  /** This node's own work without its descendants', set at settlement; sums count nodes once. */
  readonly ownSpent?: Spend
  /** Finished execution whose result the manager has not read. Terminal status/failure are
   * published after durable settlement, independently of this delivery marker. */
  readonly settlementPending?: { readonly kind: 'done' | 'down' }
  /** Provider model evidence persisted separately from the execution plan. */
  readonly providerModel?: ProviderModelExecutionEvidence
  /** Canonical retained output pointer; a failed or cancelled node may also have useful evidence. */
  readonly outRef?: string
  /** Present on terminal executor nodes; legacy records carry an explicit unavailable reason. */
  readonly trace?: WorkerTraceEvidence
  /** Present once a settled node's measured spend exceeded its reservation. */
  readonly budgetViolation?: BudgetViolation
  /** Present on a retained child: `'pending'` while its cursor slot is open, `'released'` or
   *  `'release-unconfirmed'` once a final settlement closed it. The live view (`makeTreeView`)
   *  and the journal view (`materializeTreeView`) state the same fact, so a settle record's
   *  `tree` answers the retained-vs-down question without the observer journal. */
  readonly retainedExecution?: RetainedExecutionState
  /** Why a retained child has no accepted result; see `RetainedPendingCause`. */
  readonly retainedPendingCause?: RetainedPendingCause
}

/** The live tree — what `scope.view` / `RootHandle.view()` materialize for a viewer. */
export interface TreeView {
  readonly root: NodeId
  readonly nodes: ReadonlyArray<NodeSnapshot>
  /** Count of nodes in `queued`, `acquiring`, or `running` — the "what's in flow?" answer. */
  readonly inFlight: number
}

/**
 * The recorded fate of a child whose provider execution was RETAINED: admitted durably, with no
 * accepted terminal result when local observation stopped (the `RetainedExecutionPendingError`
 * path). Not a failure classification — the child is `down` either way.
 *
 * - `'pending'`: the reservation was reconciled at a floor, the cursor slot is open, and the
 *   environment is kept so a resume can reconcile the paid execution. Only ever on the in-memory
 *   `Settled` and the first `agent.child` payload; the journal states it as the `reconciled`
 *   record and replay never yields it. For an executor without `releaseRetained` it means only
 *   that nothing could be released.
 * - `'released'`: root settlement under `retainedAtSettlement: 'release'` destroyed the
 *   environment (executor-confirmed) before any process recovered the execution; this is the
 *   node's terminal record, written by the release sweep in the settling process or by
 *   `healReleasedSlots` on the next resume when that process died between the last
 *   `destroyed: true` receipt and the record (same builder, `seq` and `at`, from the
 *   `reconciled` record). The pool's own admission fault, if the reconcile raised one, is not
 *   on this record.
 * - `'release-unconfirmed'`: root settlement under `retainedAtSettlement: 'release'` ended with
 *   the execution unrecovered and its environment NOT confirmed destroyed: the provider refused
 *   the delete, the executor could not confirm it, or the admission never named an environment
 *   (a create that timed out). The settlement is final, so no process will recover the execution
 *   and the slot closes anyway, with the same builder, `seq` and `at` as `'released'`. What the
 *   node may still hold stays named by its `teardown-unconfirmed` record and in
 *   `teardownUnconfirmed`, for a sweeper.
 *
 * Absent = an ordinary child. The live `Settled` a driver branched on carried `'pending'` where
 * replay yields `'released'` or `'release-unconfirmed'` for the same seq, so a resume-aware driver
 * must not branch on these values. No `'recovered'` value exists yet: a live-adopted recovery
 * settles on the ordinary path and the recorded-result path writes no marker.
 */
export type RetainedExecutionState = 'pending' | 'released' | 'release-unconfirmed'
