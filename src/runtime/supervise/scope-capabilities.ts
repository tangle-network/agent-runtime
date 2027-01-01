import { ValidationError } from '../../errors'
import { unprovenCloseOf } from '../environment-close-answer'
import type { DriverAttemptRecord } from './driver-attempt-evidence'
import type { DriverRetryHistory } from './driver-retry-history'
import type { TeamProgress } from './progress'
import { owners, type ReleaseClock } from './retained-owner-state'
import {
  releaseScopeRetainedOwnerEnvironment,
  retainedOwnerReleaseRetriable,
  scopeRetainedOwnerSettled,
} from './retained-scope-owner'
import type { LiveChild } from './scope-contract'
import type { ScopeOwnerMeter } from './scope-owner-meter'
import type {
  HeldEnvironment,
  LeftoverSecret,
  NodeId,
  ProviderModelExecutionEvidence,
  Scope,
  SpawnEvent,
  Spend,
  SubtreeSummary,
  UnconfirmedTeardown,
} from './types'

/** Runtime-owned provider evidence is written through this private scope capability. */
export const runtimeOwnedProviderMeters = new WeakMap<object, ScopeOwnerMeter>()

export function scopeOwnerMeter(scope: Scope<unknown>): ScopeOwnerMeter {
  const meter = runtimeOwnedProviderMeters.get(scope)
  if (!meter)
    throw new ValidationError('scope: Runtime-owned provider meter is not bound to this scope')
  return meter
}

/**
 * A nested manager's deadline, which its provider pauses move later: a pause is not working time.
 * The ceiling is its parent's deadline, and at most its granted span past its granted deadline.
 */
export interface ScopeDeadlineExtension {
  /** The latest instant pauses may move this scope's deadline to. */
  readonly ceilingAtMs: () => number
  /** Move the deadline later by `byMs`, up to the ceiling; returns the deadline now in force. */
  readonly extend: (byMs: number) => number
}
export const deadlineExtensions = new WeakMap<object, ScopeDeadlineExtension>()

/** @internal The deadline extension of a nested scope with a deadline; none for a root. */
export function scopeDeadlineExtension(scope: Scope<unknown>): ScopeDeadlineExtension | undefined {
  return deadlineExtensions.get(scope as object)
}

/** What {@link recordScopeOwnerPause} journals, less the fields the scope supplies. */
type ScopeOwnerPause = Omit<Extract<SpawnEvent, { kind: 'paused' }>, 'kind' | 'id' | 'seq' | 'at'>
export const pauseRecorders = new WeakMap<object, (pause: ScopeOwnerPause) => Promise<void>>()
/** What {@link recordScopeOwnerBarrenPause} journals, less the fields the scope supplies. */
type ScopeOwnerBarrenPause = Omit<
  Extract<SpawnEvent, { kind: 'barren-pause' }>,
  'kind' | 'id' | 'seq' | 'at'
>
export const barrenPauseRecorders = new WeakMap<
  object,
  (pause: ScopeOwnerBarrenPause) => Promise<void>
>()
/** What {@link recordScopeOwnerSecretLeft} journals, less the fields the scope supplies. */
type ScopeOwnerSecretLeft = Omit<LeftoverSecret, 'id' | 'detail'> & {
  /** Absent when it is gone or in use again: that only takes back an earlier row. */
  readonly detail?: string
}
export const secretLeftRecorders = new WeakMap<
  object,
  (secret: ScopeOwnerSecretLeft) => Promise<string | undefined>
>()
export const driverAttemptRecorders = new WeakMap<
  object,
  (record: DriverAttemptRecord) => Promise<void>
>()
export const driverHistoryReaders = new WeakMap<object, () => Promise<DriverRetryHistory>>()
export const recoveryStarters = new WeakMap<object, () => Promise<void>>()
export const retainedReleasers = new WeakMap<object, (only?: LiveChild) => Promise<void>>()
/** The one release of what finished workers still hold, per scope: those of this process and of an
 *  earlier one. `unconfirmed` names the workers whose release failed. Their journal has no release,
 *  so a process that resumes the run asks again. */
export const finishedWorkerReleases = new WeakMap<
  object,
  { settled(): Promise<void>; unconfirmed(): ReadonlyArray<UnconfirmedTeardown> }
>()
export const childDrains = new WeakMap<object, () => Promise<void>>()
export const retainedSlotClosers = new WeakMap<object, () => Promise<void>>()
export const teardownRetriers = new WeakMap<
  object,
  (only?: ReadonlySet<LiveChild>) => Promise<void>
>()
export const teardownRetriable = new WeakMap<object, (release: boolean) => boolean>()
/** The retained owner environments a scope's last release could not confirm destroyed. */
const ownerUnconfirmedByScope = new WeakMap<object, ReadonlyArray<UnconfirmedTeardown>>()
/** The closes of a scope owner's own agents that failed or proved no stop. Runtime does not ask
 *  again. */
const ownerStopsUnproven = new WeakMap<object, UnconfirmedTeardown>()
/** @internal Name an owner whose agent may have outlived its turn, beside what that turn made. */
export function noteOwnerStopUnproven(
  scope: Scope<unknown>,
  owner: Pick<UnconfirmedTeardown, 'id' | 'runtime' | 'environments' | 'detail' | 'stopUnproven'>,
): void {
  const earlier = ownerStopsUnproven.get(scope)
  const row = { ...owner, label: 'scope owner', status: 'done' as const }
  ownerStopsUnproven.set(scope, teardownRow(earlier ? joinedRow(earlier, row) : row))
}
/** The scope a recursive executor owns, so the settlement retry reaches its descendants. */
export const nestedTeardownScopes = new WeakMap<object, () => Scope<unknown> | undefined>()
/** Each scope's reader of the manager scopes its children own, read live. */
export const nestedManagerScopeReaders = new WeakMap<object, () => Scope<unknown>[]>()
/** A manager scope's release of its own environment, started once and joined by later callers. */
const managerEnvironmentReleases = new WeakMap<object, Promise<void>>()
/** Scopes that no resume enters again, because their run released what it retained or their manager
 *  finished: none of their retained children is kept for a resume any longer. */
export const releasingScopes = new WeakSet<object>()
export const admissionSeals = new WeakMap<object, () => void>()
/** A nested owner's existing allocation and permit, suspended across a seat wait. */
export const scopeSeatAccountingUpdates = new WeakMap<Scope<unknown>, () => Promise<void>>()
export const seatAdmissionPauses = new WeakMap<
  object,
  (resumeAt: string, detail?: string) => Promise<() => Promise<void>>
>()
export async function pauseScopeSeatAdmission(
  scope: Scope<unknown>,
  resumeAt: string,
  detail?: string,
): Promise<() => Promise<void>> {
  return (await seatAdmissionPauses.get(scope)?.(resumeAt, detail)) ?? (async () => {})
}
/** Each scope's reader of its own team, for the settlement its owner writes one level up. */
export const subtreeReaders = new WeakMap<object, () => SubtreeSummary | undefined>()
/** A scope's live team and its owner's own turns, as the owner's lead observes them. */
export interface LiveTeam extends TeamProgress {
  /** Newest activity anywhere in the scope: the owner's own turn, or any agent below it. */
  readonly lastActivityAt: number
  /** Turns the scope's owner metered for itself. */
  readonly ownerTurns: number
}
/** Each scope's reader of its live team, for the progress its owner's lead reads mid-flight. */
export const liveTeamReaders = new WeakMap<object, () => LiveTeam>()

/** How many of a manager's direct children its summary lists; the counts always cover all. */
export const SUBTREE_RESULT_LIMIT = 8

/** @internal The bounded account of the children a scope spawned and everything below them.
 *  `undefined` when the scope spawned no worker. */
export function subtreeSummaryOf(scope: Scope<unknown>): SubtreeSummary | undefined {
  return subtreeReaders.get(scope)?.()
}

/** Per-child bound on a retained release: one remote destroy, answered or abandoned. */
export const RETAINED_RELEASE_TIMEOUT_MS = 30_000

/** @internal The environments this child may still hold: those its executor names, and those only
 *  the journal of its own tree names, because it ended before it took its workers back. */
export const heldEnvironmentsOf = (child: LiveChild): ReadonlyArray<HeldEnvironment> => [
  ...(child.readHeldEnvironments?.() ?? []),
  ...(child.unaskedEnvironments ?? []),
]

/**
 * One unconfirmed child as the run names it: the node, the environments its executor still
 * reports holding, and what the last teardown attempt answered.
 *
 * Environments split by intent. Those kept on purpose go in `kept`, so a sweeper that deletes
 * `environments` never destroys work a resume would recover or evidence preserved on purpose.
 * The executor marks what it preserves as evidence. A retained-pending child is kept for a resume
 * until its scope releases retained environments at settlement: `releasing` says whether it has.
 * After a release, a retained environment still held is a leak like any other.
 */
export function unconfirmedTeardownOf(child: LiveChild, releasing: boolean): UnconfirmedTeardown {
  const keptForResume = child.recoveryPending === true && !releasing
  const environments: HeldEnvironment[] = []
  const kept: HeldEnvironment[] = []
  try {
    for (const environment of heldEnvironmentsOf(child)) {
      const keptFor = environment.keptFor ?? (keptForResume ? 'resume' : undefined)
      const named = Object.freeze({
        provider: environment.provider,
        environmentId: environment.environmentId,
        ...(keptFor === undefined ? {} : { keptFor }),
      })
      if (keptFor === undefined) environments.push(named)
      else kept.push(named)
    }
  } catch {
    // The read is contractually non-throwing; one that throws names nothing rather than failing
    // the barrier that reports the leak.
  }
  return teardownRow({
    id: child.id,
    label: child.label,
    runtime: child.runtime,
    status: child.status,
    ...(child.stopUnproven === true ? { stopUnproven: true } : {}),
    ...(environments.length === 0 ? {} : { environments: Object.freeze(environments) }),
    ...(kept.length === 0 ? {} : { kept: Object.freeze(kept) }),
    ...(child.teardownAttempts > 0 ? { attempts: child.teardownAttempts } : {}),
    ...(child.teardownDetail === undefined ? {} : { detail: child.teardownDetail }),
  })
}

const ENVIRONMENTS_FIRST =
  'Look after the environments named here first. The stop of an agent is unproven: '

/** One row, one order: what still exists comes before what nobody can ask again. */
function teardownRow(row: UnconfirmedTeardown): UnconfirmedTeardown {
  if (row.detail === undefined) return Object.freeze(row)
  // A reason taken from another row brings that row's order along.
  const reason = row.detail.replaceAll(ENVIRONMENTS_FIRST, '')
  const named = (row.environments?.length ?? 0) + (row.kept?.length ?? 0)
  return Object.freeze({
    ...row,
    detail: row.stopUnproven === true && named > 0 ? `${ENVIRONMENTS_FIRST}${reason}` : reason,
  })
}

/** @internal One row per node, with everything its rows name. A cloud root has one row for its
 *  environments and one more for each checkpoint that could not be deleted. */
export function oneRowPerNode(
  rows: ReadonlyArray<UnconfirmedTeardown>,
): Map<NodeId, UnconfirmedTeardown> {
  const byId = new Map<NodeId, UnconfirmedTeardown>()
  for (const row of rows) {
    const earlier = byId.get(row.id)
    byId.set(row.id, teardownRow(earlier === undefined ? row : joinedRow(earlier, row)))
  }
  return byId
}

function joinedRow(first: UnconfirmedTeardown, second: UnconfirmedTeardown): UnconfirmedTeardown {
  const same = (a: HeldEnvironment) => (b: HeldEnvironment) =>
    a.provider === b.provider && a.environmentId === b.environmentId
  const union = (a: readonly HeldEnvironment[] = [], b: readonly HeldEnvironment[] = []) => [
    ...a,
    ...b.filter((ref) => !a.some(same(ref))),
  ]
  const kept = union(first.kept, second.kept)
  // A sweeper never deletes an environment that either row keeps.
  const environments = union(first.environments, second.environments).filter(
    (ref) => !kept.some(same(ref)),
  )
  const attempts = first.attempts ?? second.attempts
  // A resumed run finds its own reasons again in the row that the journal kept.
  const reasons = [first.detail, second.detail].flatMap((detail) =>
    detail === undefined ? [] : [detail.replaceAll(ENVIRONMENTS_FIRST, '')],
  )
  const whole = reasons.find((reason) => reasons.every((part) => reason.includes(part)))
  const detail = whole ?? reasons.join('; ')
  return {
    id: first.id,
    label: first.label,
    runtime: first.runtime,
    status: first.status,
    ...(attempts === undefined ? {} : { attempts }),
    ...(first.stopUnproven === true || second.stopUnproven === true ? { stopUnproven: true } : {}),
    ...(environments.length === 0 ? {} : { environments }),
    ...(kept.length === 0 ? {} : { kept }),
    ...(detail === '' ? {} : { detail }),
  }
}

/** Ten minutes: a manager that is alive decides within a turn or two; one that crashed, or a host
 *  that restarted, must not leave a paid environment running until a retire pass finds it. */
export const DEFAULT_BUDGET_STOP_HOLD_MS = 600_000

/**
 * @internal Release every environment that finished workers of this scope still hold, at the join
 * barrier: no later spawn of this scope can continue them. Each release of a child journals an
 * `environment-teardown` with `heldRelease: 'scope-join'`. Never rejects.
 */
export async function releaseHeldEnvironments(scope: Scope<unknown>): Promise<void> {
  await finishedWorkerReleases.get(scope)?.settled()
}

/** @internal Admit original children before the parent acts; do not wait for their results. */
export async function startScopeRecoveries(scope: Scope<unknown>): Promise<void> {
  const start = recoveryStarters.get(scope)
  if (!start) return
  recoveryStarters.delete(scope)
  await start()
}

/**
 * @internal Release what this scope's settled children still hold for a retained execution, and
 * confirm each one's teardown afterwards through the executor's own teardown verb.
 *
 * A retained-pending child settles `down` with its cursor slot open and its environment alive,
 * because a resumed process reconciles the paid execution inside it. The supervisor calls this
 * once the root has reached a terminal outcome that no later process resumes — never while the
 * root is live, and never on a resumable interruption, since the open slot and the live
 * environment are exactly what a resume recovers. (Under `environmentPlaces`, a run that nothing
 * resumes may sweep one settled child earlier, through `retainedReleasers`, for a waiting worker.) One `environment-teardown` receipt is journaled
 * per environment, on this scope's own tree; a nested manager reaches its children through
 * `Executor.releaseRetained`, and its nested scope journals theirs. The children, the nested
 * managers and this scope's own owner release at once, so a tree waits one destroy wait, not one
 * per level.
 */
export async function releaseRetainedEnvironments(
  scope: Scope<unknown>,
): Promise<ReadonlyArray<UnconfirmedTeardown>> {
  releasingScopes.add(scope)
  await releaseScope(scope, true)
  return unconfirmedTeardowns(scope)
}

/** Release a scope's retained children and its own owner, and with `nested` its nested managers'
 *  trees, all at once. `again` leaves out an owner that no other try can release. */
async function releaseScope(scope: Scope<unknown>, nested: boolean, again = false): Promise<void> {
  await Promise.all([
    retainedReleasers.get(scope)?.(),
    // A nested manager whose own teardown confirmed is not among the children the sweep reaches,
    // and it still holds the environment it kept between its turns.
    nested && releaseNestedManagerEnvironments(scope),
    (!again || retainedOwnerReleaseRetriable(scope)) &&
      releaseScopeRetainedOwnerEnvironment(scope).then((unconfirmed) => {
        ownerUnconfirmedByScope.set(scope, unconfirmed)
      }),
  ])
  await scopeSeatAccountingUpdates.get(scope)?.()
}

/** @internal Bound every owner release in this scope's tree by the settling run's one teardown
 *  clock, so no destroy wait at any level outlasts it. */
export function boundRetainedReleases(scope: Scope<unknown>, clock: ReleaseClock): void {
  const owner = owners.get(scope)
  if (owner !== undefined) owner.releaseClock = clock
  for (const nested of nestedManagerScopes(scope)) boundRetainedReleases(nested, clock)
}

/** The manager scopes this scope's children own, read live. */
function nestedManagerScopes(scope: Scope<unknown>): Scope<unknown>[] {
  return nestedManagerScopeReaders.get(scope)?.() ?? []
}

async function releaseNestedManagerEnvironments(scope: Scope<unknown>): Promise<void> {
  await Promise.all(nestedManagerScopes(scope).map(releaseFinishedManager))
}

/** @internal Release what a finished manager, and the managers under it, still hold. */
export async function releaseFinishedManager(nested: Scope<unknown>): Promise<void> {
  await releaseNestedManagerEnvironments(nested)
  const prior = ownerUnconfirmedByScope.get(nested)
  if (prior === undefined) await releaseManagerEnvironment(nested)
  // A finished manager's child confirmed its own teardown before this release answered, so
  // no child retry reaches a destroy that failed; ask again while another try could succeed.
  else if (prior.length > 0 && retainedOwnerReleaseRetriable(nested))
    ownerUnconfirmedByScope.set(nested, await releaseScopeRetainedOwnerEnvironment(nested))
}

/**
 * @internal Release a finished manager's environment and the retained executions of the children
 * its completion aborted: no resume re-enters a settled manager, so none reconciles them (on
 * magnetar-rust-sandbox-20261031b six kept running sandboxes for hours). It waits for the manager's
 * last end-of-turn capture, so it runs beside the settlement; later calls join it.
 */
export function releaseManagerEnvironment(scope: Scope<unknown>): Promise<void> {
  releasingScopes.add(scope)
  const release = managerEnvironmentReleases.get(scope) ?? releaseScope(scope, false)
  managerEnvironmentReleases.set(scope, release)
  return release
}

/** @internal Whether a finished manager's own machine is gone. Its release goes on after the manager
 *  has settled. A manager that never had a provider has no machine. */
export const ownerMachineReleased = (scope: Scope<unknown>): boolean =>
  owners.get(scope)?.provider === undefined || ownerUnconfirmedByScope.get(scope)?.length === 0

/** @internal Whether a finished manager's own agent is confirmed to have stopped. Its machine can
 *  remain, for example under a retention hold of its provider. */
export function ownerStopped(scope: Scope<unknown>): boolean {
  if (ownerMachineReleased(scope)) return true
  const { provider, stoppedIn } = owners.get(scope)!
  const proven = (id: string) => unprovenCloseOf({ provider: provider!.name, id }) === undefined
  return stoppedIn?.every(proven) === true
}

/** @internal The end of the release that a finished manager's settlement started. */
export const managerEnvironmentReleased = async (scope: Scope<unknown>): Promise<void> =>
  managerEnvironmentReleases.get(scope)?.catch(() => undefined)

/** The finished managers below this scope that hold something another try could release, also
 *  those under a manager that broke off. */
const finishedManagersHolding = (scope: Scope<unknown>): Scope<unknown>[] =>
  nestedManagerScopes(scope).flatMap((nested) => {
    if (!releasingScopes.has(nested)) return finishedManagersHolding(nested)
    return hasRetriableTeardowns(nested, true) ? [nested] : []
  })

/** @internal At the end of a run that keeps the rest for a resume: ask again for what its finished
 *  managers hold, because the resume does not go back into them. */
export async function releaseFinishedManagersAgain(scope: Scope<unknown>): Promise<void> {
  await Promise.all(
    finishedManagersHolding(scope).map((nested) => releaseScope(nested, true, true)),
  )
}

/**
 * @internal Wait for the work every manager in this scope's tree still has in flight after its
 * node settled: the end-of-turn capture its last turn handed over, and the release of its
 * environment. The run's settlement awaits it under either retention policy, so nothing writes to
 * the run's journal after the run settles and no capture is cut short by the process exiting.
 */
export async function settleManagerWork(scope: Scope<unknown>): Promise<void> {
  await Promise.all(nestedManagerScopes(scope).map((nested) => settleManagerWork(nested)))
  await scopeRetainedOwnerSettled(scope)
  await managerEnvironmentReleased(scope)
}

/**
 * @internal Close the cursor slot of every retained child this scope and its nested scopes still
 * hold open, once the settlement is final and the release and its retries are done.
 *
 * The release sweep closes a slot only when it confirms the environment destroyed, and nothing
 * else ever closed the rest: a refused delete, a teardown probe that failed after a destroy, or an
 * admission that timed out before `create` named an environment. Measured on the Discovery fleet
 * of 2026-09-23/24 (Runtime 0.249.1 to 0.261.0): 338 of 1,620 agents never settled, so they had no
 * terminal record, no spend but the reservation ceiling, and no transcript receipt (#1301). A
 * settlement under `retainedAtSettlement: 'release'` is final for them: a reopen
 * continues the root's owner alone, so no process will recover these executions. Each slot
 * closes with the settlement the driver already received, under the seq it saw, marked
 * `retainedExecution: 'release-unconfirmed'`. The environment it may still hold stays
 * named by its `teardown-unconfirmed` record for a sweeper. Never call this on a run a later
 * process may resume.
 */
export async function closeRetainedSlots(scope: Scope<unknown>): Promise<void> {
  const close = retainedSlotClosers.get(scope)
  if (close) await close()
}

/**
 * @internal Everything this scope cannot prove destroyed: its settled children whose teardown is
 * unconfirmed, its owner's agent whose stop nothing proved and, after a release, the retained
 * owner environment that release could not confirm. Read live, so a later retry that confirms a
 * node removes it.
 */
export function unconfirmedTeardowns(scope: Scope<unknown>): ReadonlyArray<UnconfirmedTeardown> {
  const ownerStop = ownerStopsUnproven.get(scope)
  const direct = [
    ...(ownerStop === undefined ? [] : [ownerStop]),
    ...scope.workerCapacity.unconfirmed,
    ...(ownerUnconfirmedByScope.get(scope) ?? []),
  ]
  const reported = new Set(direct.map((node) => node.id))
  return [
    ...direct,
    ...nestedManagerScopes(scope)
      .flatMap(unconfirmedTeardowns)
      .filter((node) => !reported.has(node.id)),
  ].map(withUnprovenClose)
}

/** A row that names an environment whose last close left its agent unproven says so, whoever asked
 *  for that close: a manager above keeps its answer over it. */
function withUnprovenClose(row: UnconfirmedTeardown): UnconfirmedTeardown {
  const unproven = row.environments?.some(
    ({ provider, environmentId }) => unprovenCloseOf({ provider, id: environmentId }) !== undefined,
  )
  return row.stopUnproven === true || unproven !== true
    ? row
    : teardownRow({ ...row, stopUnproven: true })
}

/** A manager's executor was asked to release what it holds before it had mounted its scope: it
 *  knows of no worker and no machine, which is not the same as holding none. */
export class NestedScopeNeverMountedError extends Error {
  constructor() {
    super('the manager ended before it took its workers back, so no machine was asked to stop')
    this.name = 'NestedScopeNeverMountedError'
  }
}

/** @internal Let the settlement retry reach the scope a recursive executor owns. */
export function registerNestedTeardownScope(
  executor: object,
  read: () => Scope<unknown> | undefined,
): void {
  nestedTeardownScopes.set(executor, read)
}

/**
 * @internal Ask each settled child whose teardown is still unconfirmed to tear down once more,
 * and resolve when every attempt has answered.
 *
 * A child's first teardown runs inside its settlement with a short acknowledgement window, and a
 * provider delete that fails once or answers late then leaves its sandbox running for good. This
 * is one retry pass; the supervisor paces passes with backoff inside a bounded window, and a
 * nested manager runs one pass over its own scope each time its teardown is asked again, so the
 * retry reaches every level of the tree.
 *
 * A retained-pending child is skipped: its executor answers `destroyed: false` by construction
 * while a resume may still reconcile it, and `releaseRetainedEnvironments` owns its release. A
 * manager that broke off is asked only while something can be asked again below it. An
 * attempt still in flight from an earlier pass is awaited, never duplicated. Never rejects.
 */
export async function retryUnconfirmedTeardowns(scope: Scope<unknown>): Promise<void> {
  const retry = teardownRetriers.get(scope)
  if (retry) await retry()
}

/**
 * @internal Whether another retry can still change this scope's unconfirmed set. With `release`
 * the run releases retained environments at settlement, so a retained child or owner whose
 * release failed can still be released again; without it those are kept for a resume, and only
 * an ordinary unconfirmed teardown counts, and what a finished manager still holds.
 */
export function hasRetriableTeardowns(scope: Scope<unknown>, release: boolean): boolean {
  return (
    (teardownRetriable.get(scope)?.(release) ?? false) ||
    (release ? hasRetriableOwnerRelease(scope) : finishedManagersHolding(scope).length > 0)
  )
}

// A settled manager can still owe a native stop after its parent confirmed the child's teardown.
function hasRetriableOwnerRelease(scope: Scope<unknown>): boolean {
  return (
    retainedOwnerReleaseRetriable(scope) ||
    nestedManagerScopes(scope).some(hasRetriableOwnerRelease)
  )
}

/**
 * @internal Close this scope to NEW children. Idempotent, synchronous, and irreversible.
 *
 * The supervisor calls it the instant the root `act` has settled, before the join barrier drains.
 * A driver's `act` returning does not stop everything that holds its scope: a supervisor tool
 * whose handler outran its response fence keeps running detached (`single-flight-tools`
 * `background()`) with the coordination verbs still bound, and a verb call reaches `spawn`
 * in-process — closing the MCP listener does not reach it. Such a handler
 * spawned `distill:all` 309 ms after the barrier had drained and released. The child was
 * admitted, took a conserved reservation, built a sandbox, ran 12.4 s of provider work, and
 * journaled its settlement 19 s after the run had already written its failure — while the live
 * reservation it legitimately held was read back at the barrier as a conserved-pool leak and
 * threw away 63 settled children.
 *
 * Nothing admitted here could reach the result anyway: the driver has already selected over the
 * settled ledger. Sealing is total because `spawn` never suspends between this gate and the
 * point the child is registered and its ticket marked `executing`, so no spawn can straddle it.
 *
 * Not a `Scope` method: an Agent must not be able to close its own siblings out of the run.
 */
export function closeScopeAdmission(scope: Scope<unknown>): void {
  admissionSeals.get(scope)?.()
}

/** Join local observers after abort without requiring a writable settlement journal. */
export async function waitForScopeChildren(scope: Scope<unknown>): Promise<void> {
  await childDrains.get(scope)?.()
}

/** @internal Meter one Runtime-owned provider attempt into the durable scope journal. */
export function meterRuntimeOwnedProviderAttempt(
  scope: Scope<unknown>,
  spend: Spend,
  providerModel: ProviderModelExecutionEvidence,
  detail?: Record<string, unknown>,
  options?: { readonly alreadySpent?: boolean },
): Promise<void> {
  // Work already dispatched before abort still needs its durable meter.
  return scopeOwnerMeter(scope).record(
    spend,
    detail,
    providerModel,
    false,
    true,
    options?.alreadySpent === true,
  )
}

/**
 * @internal Journal that this scope's owner paused on an unavailable upstream. The pause is the
 * owner's, so it is recorded against the owner node, beside its `metered` turns.
 */
export function recordScopeOwnerPause(
  scope: Scope<unknown>,
  pause: ScopeOwnerPause,
): Promise<void> {
  const record = pauseRecorders.get(scope as object)
  if (record === undefined) {
    throw new ValidationError('scope: pause recorder is not bound to this scope')
  }
  return record(pause)
}

/**
 * @internal Journal that this scope's owner paused before a continuation because its barren
 * streak reached `continuation.maxBarren`. Recorded against the owner node.
 */
export function recordScopeOwnerBarrenPause(
  scope: Scope<unknown>,
  pause: ScopeOwnerBarrenPause,
): Promise<void> {
  const record = barrenPauseRecorders.get(scope as object)
  if (record === undefined) {
    throw new ValidationError('scope: barren pause recorder is not bound to this scope')
  }
  return record(pause)
}

/** @internal Journal what this scope's owner knows about a secret that it stores. Returns the detail
 *  that stood before. */
export async function recordScopeOwnerSecretLeft(
  scope: Scope<unknown>,
  secret: ScopeOwnerSecretLeft,
): Promise<string | undefined> {
  const record = secretLeftRecorders.get(scope as object)
  if (record === undefined) {
    throw new ValidationError('scope: leftover secret recorder is not bound to this scope')
  }
  return record(secret)
}

/** @internal Persist the owner's driver outcome even after its scope has been aborted. */
export function recordScopeOwnerDriverAttempt(
  scope: Scope<unknown>,
  attempt: DriverAttemptRecord,
): Promise<void> {
  const record = driverAttemptRecorders.get(scope as object)
  if (record === undefined) {
    throw new ValidationError('scope: driver attempt recorder is not bound to this scope')
  }
  return record(attempt)
}

/** @internal The owner's retry counts, stop and provider hold across restarts and operator reopens. */
export function readScopeOwnerDriverHistory(scope: Scope<unknown>): Promise<DriverRetryHistory> {
  const read = driverHistoryReaders.get(scope as object)
  if (read === undefined) {
    throw new ValidationError('scope: driver attempt reader is not bound to this scope')
  }
  return read()
}

/**
 * @internal Meter Runtime-owned accounting that does not represent provider execution.
 * `alreadySpent` marks work that finished, here and above: under a dollar cap its unknown dollars
 * close the limit instead of being refused (`BudgetPool.observe`), so the work keeps its result.
 */
export function meterRuntimeOwnedAccounting(
  scope: Scope<unknown>,
  spend: Spend,
  detail?: Record<string, unknown>,
  options?: { readonly alreadySpent?: boolean },
): Promise<void> {
  return scopeOwnerMeter(scope).record(
    spend,
    detail,
    undefined,
    true,
    true,
    options?.alreadySpent === true,
  )
}
