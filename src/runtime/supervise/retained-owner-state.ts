import type { AgentWorkspaceBranching } from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import type { RuntimeHooks } from '../../runtime-hooks'
import type { RetainedNativeStop } from '../retained-native-stop'
import type { RetainedRunAdmission, RetainedRunEnvironmentAdmission } from '../retained-run-types'
import type { RetainedResumeSettings } from './contracts/supervisor-port'
import type { ReadWindow } from './finished-read-back'
import type {
  AcceptedModelChange,
  RetainedExecutorContext,
  RetainedWorkspaceRestore,
} from './retained-executor'
import type {
  NodeExecutionIdentity,
  NodeId,
  ResultBlobStore,
  Scope,
  SpawnEvent,
  SpawnJournal,
  UnconfirmedTeardown,
} from './types'

/** @internal */
/** One teardown window for a settling run's tree, opened by the first owner in the tree to ask its
 *  provider to delete, so end-of-turn captures never spend it. */
export interface ReleaseClock {
  readonly windowMs: number
  /** Epoch ms of the tree's first destroy request; unset until one is issued. */
  startedAt?: number
  /** Epoch ms at which every wait ends, in a run that only asks again: the first ask of each
   *  release had its full wait already. */
  readonly endsAt?: number
}

/** How long a release of this owner's scope may still wait; `Infinity` without a fixed end. */
export function releaseTimeLeft(owner: OwnerState | undefined): number {
  return Math.max(0, (owner?.releaseClock?.endsAt ?? Number.POSITIVE_INFINITY) - Date.now())
}

export interface OwnerState {
  readonly admissions: RetainedRunAdmission[]
  readonly context: RetainedExecutorContext
  readonly args: OwnerRegistration
  modelSelection?: RetainedExecutorContext['modelSelection']
  previousRun?: RetainedExecutorContext['previousRun']
  /** What the current invocation's harness accepted for its next request, in order. */
  readonly modelChanges: AcceptedModelChange[]
  inputSequence?: number
  /** No later read returns the committed result; the next prepare starts a new invocation. */
  acceptedConsumed?: boolean
  priorSession?: RetainedRunEnvironmentAdmission
  /** A changed native provider starts a new harness session from a verified checkpoint. */
  forceNewSession?: boolean
  /** Whether the next new invocation starts a harness session. A recovered one keeps the session
   *  its committed intent names. */
  freshSessions?: boolean
  /** The previous harness process died. Release that execution before the next dispatch. */
  replaceDeadExecution?: boolean
  provider?: AgentEnvironmentProvider
  /** Current environment id. Admissions miss a provider that never writes one. */
  liveEnvironmentId?: () => string | undefined
  nextSequence: () => number
  /** When this owner last took a journal sequence (epoch ms): each checkpoint or cleanup
   *  operation journals its outcome, so a release reads its progress here. */
  journaledAt?: number
  /** A failed or unanswered destroy, not a source preserved on purpose. */
  releaseRetriable?: boolean
  /** Each environment's destroy in flight, joined by every later release until it succeeds. */
  destroys?: Map<string, { readonly destroy: Promise<void>; readonly since: number }>
  /** Environments whose provider refused deletion under a retention hold, with the receipt's
   *  detail: kept as evidence, and never reconnected to or asked again by this process. */
  held?: Map<string, string>
  /** The confirmed stops of this owner's native runs, by the digest of their control reference. */
  stops?: Map<string, RetainedNativeStop>
  /** The machines a release found standing, once every run in them is confirmed to have stopped. */
  stoppedIn?: readonly string[]
  /** The settling run's teardown clock: no release waits on a destroy past it. */
  releaseClock?: ReleaseClock
  /** When this owner first asked its provider to delete under `releaseClock` (epoch ms). */
  releaseDestroysAt?: number
  /** A releasing settlement with `retainRestorePoint`: every release of this owner keeps its
   *  restore point and the environment it was taken from. */
  keepRestorePoint?: true
  managerInput?: {
    reserve(
      recover: (id: string, at: number) => boolean,
    ): Promise<Array<{ id: string; text: string }>>
    offered(id: string, executionId: string): Promise<void>
  }
  leadMessageIds?: readonly string[]
  taskRef?: string
  acceptedRef?: Extract<SpawnEvent, { kind: 'execution-result' }>
  /** The checkpoint the current invocation's NEW environment starts from, if any. */
  restore?: RetainedWorkspaceRestore
  /** The checkpoint in progress, so two never run at once. */
  checkpointing?: Promise<void>
  checkpointHandles?: Map<string, AgentWorkspaceBranching>
  lastCheckpointAt?: number
  /** Set once checkpoints cannot be taken for this owner, with why; no later call retries. */
  checkpointsUnavailable?: string
  /** Stops a rotation's checkpoint deletes when the turn's own workspace capture starts. */
  rotationCaptures?: AbortController
  /** The drive in progress: from before its executor exists until its turn has ended. */
  drive?: Promise<void>
  /** End-of-turn work a turn handed over: its workspace capture and the evidence of its receipt. */
  turnEnd?: Promise<void>
  /** The release in progress, so a second caller joins it instead of destroying twice. */
  releasing?: Promise<readonly UnconfirmedTeardown[]>
}

/** @internal */
export interface OwnerRegistration {
  readonly retainedResume?: RetainedResumeSettings
  readonly hooks?: RuntimeHooks
  readonly rootId: NodeId
  readonly executionRootId?: NodeId
  readonly parentId?: NodeId
  readonly identity?: NodeExecutionIdentity
  readonly nodeId: NodeId
  readonly depth?: number
  readonly journal: SpawnJournal
  readonly blobs: ResultBlobStore
  readonly priorEvents: readonly SpawnEvent[]
  readonly now: () => number
}

export const owners = new WeakMap<object, OwnerState>()

/** Bound native custody, read from its canonical receipts without probing another provider. */
export function scopeOwnerLiabilities(
  scope: Scope<unknown>,
  events: readonly SpawnEvent[],
): {
  environmentHeld: boolean
  invocationUnsettled: boolean
  measuredResources: ReadonlyMap<string, string>
} {
  const state = owners.get(scope)
  if (!state)
    return { environmentHeld: false, invocationUnsettled: false, measuredResources: new Map() }
  const held = new Set<string>()
  const destroyed = new Set<string>()
  const forks = new Set<string>()
  const key = (provider: string, id: string) => JSON.stringify([provider, id])
  const forkKey = (provider: string, id: string, environmentId?: string) =>
    JSON.stringify([provider, id, environmentId ?? null])
  let invocationUnsettled = false
  let environment: string | undefined
  const measurements = new Map<string, Map<string, string>>()
  for (const event of events) {
    if (event.id !== state.args.nodeId) continue
    if (event.kind === 'execution-admitted') {
      invocationUnsettled = true
      if (event.admission.phase === 'environment') {
        environment = key(event.admission.provider, event.admission.environmentId)
        held.add(environment)
        destroyed.delete(environment)
        measurements.delete(environment)
      }
    } else if (event.kind === 'execution-result') {
      invocationUnsettled = false
      if (environment !== undefined)
        measurements.set(
          environment,
          new Map(
            Object.entries(event.spent.resources ?? {}).flatMap(([name, value]) =>
              value.known ? [[name, value.unit] as const] : [],
            ),
          ),
        )
    } else if (event.kind === 'environment-teardown' && event.destroyed) {
      held.delete(key(event.provider, event.environmentId))
      destroyed.add(key(event.provider, event.environmentId))
    } else if (event.kind === 'workspace-checkpoint-fork-requested')
      forks.add(forkKey(event.provider, event.idempotencyKey))
    else if (event.kind === 'workspace-checkpoint-fork-ready') {
      forks.delete(forkKey(event.provider, event.fork.idempotencyKey))
      forks.add(forkKey(event.provider, event.fork.idempotencyKey, event.fork.environmentId))
    } else if (event.kind === 'workspace-checkpoint-fork-teardown' && event.destroyed) {
      forks.delete(forkKey(event.provider, event.fork.idempotencyKey))
      forks.delete(forkKey(event.provider, event.fork.idempotencyKey, event.fork.environmentId))
    }
  }
  const live = state.liveEnvironmentId?.()
  if (
    live !== undefined &&
    (state.provider === undefined || !destroyed.has(key(state.provider.name, live)))
  )
    held.add(key(state.provider?.name ?? '', live))
  const measuredResources = new Map(measurements.get([...held][0] ?? '') ?? [])
  for (const reference of held)
    for (const [name, unit] of measuredResources)
      if (measurements.get(reference)?.get(name) !== unit) measuredResources.delete(name)
  if (forks.size > 0 || invocationUnsettled) measuredResources.clear()
  return {
    environmentHeld: held.size > 0 || forks.size > 0,
    invocationUnsettled,
    measuredResources,
  }
}

export function scopeRetainedOwnerContext(
  scope: Scope<unknown>,
): RetainedExecutorContext | undefined {
  return owners.get(scope)?.context
}

/** Whether this manager's current turn was dispatched and its result is not read yet. Going on with
 *  it starts no new turn, so a closed dollar limit does not stop it. */
export function scopeOwnerTurnDispatched(scope: Scope<unknown>): boolean {
  const state = owners.get(scope)
  if (state === undefined || state.acceptedConsumed) return false
  return state.admissions.some((admission) => admission.phase === 'dispatched')
}

/** The open read window of a scope. `Scope.budget` keeps the recorded deadline meanwhile. */
export const readWindows = new WeakMap<object, ReadWindow>()

/** The budget this manager's own turn runs under. In a read window that is the window's end while a
 *  dispatched turn is still unread; after it, and for a new turn, the passed deadline counts. */
export function scopeOwnerTurnBudget(scope: Scope<unknown>): Scope<unknown>['budget'] {
  const window = readWindows.get(scope)
  return window !== undefined && scopeOwnerTurnDispatched(scope)
    ? { ...scope.budget, deadlineMs: window.untilMs }
    : scope.budget
}

/** The depth this scope's manager runs at (the run's root is 0), when its owner was registered. */
export function scopeRetainedOwnerDepth(scope: Scope<unknown>): number | undefined {
  return owners.get(scope)?.args.depth
}

/** The journal tree that owns this manager turn, including nested driver children. */
export function scopeRetainedOwnerJournalRoot(scope: Scope<unknown>): NodeId | undefined {
  return owners.get(scope)?.args.rootId
}

/** Bind the provider that owns native stop, checkpoint and environment acknowledgements. */
export function bindScopeRetainedOwnerProvider(
  scope: Scope<unknown>,
  provider: AgentEnvironmentProvider,
): void {
  const state = owners.get(scope)
  if (state) state.provider = provider
}

/** Bind the resolver for the owner's current environment id. Admissions alone miss a provider that never writes an environment admission. */
export function bindScopeRetainedOwnerEnvironmentId(
  scope: Scope<unknown>,
  liveEnvironmentId: () => string | undefined,
): void {
  const state = owners.get(scope)
  if (state) state.liveEnvironmentId = liveEnvironmentId
}
