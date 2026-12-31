import { loadSpawnForest } from '../../durable/spawn-journal/spawn-forest'
import { RunCancellationReason } from './abortable'
import { journaledCustody } from './journaled-custody'
import type { ScopeResumeState } from './recover-executors'
import {
  keepScopeRetainedOwnerRestorePoint,
  RELEASE_DESTROY_MS,
  releaseDestroyMs,
} from './retained-owner-release'
import type { ReleaseClock } from './retained-owner-state'
import type { guardRunPersistence } from './run-persistence'
import {
  boundRetainedReleases,
  closeRetainedSlots,
  hasRetriableTeardowns,
  oneRowPerNode,
  releaseHeldEnvironments,
  releaseRetainedEnvironments,
  settleManagerWork,
  unconfirmedTeardowns,
} from './scope'
import { appendTeardownConfirmation } from './scope-settlement'
import {
  confirmSettledTeardowns,
  drainLiveChildren,
  unconfirmedRecord,
} from './supervisor-child-join'
import type {
  HeldEnvironment,
  NodeId,
  Scope,
  SpawnEvent,
  SupervisorOpts,
  UnconfirmedTeardown,
} from './types'

/** The join barrier of one run: what it reads, and the teardown evidence it leaves. */
export interface RunJoin {
  readonly scope: Scope<unknown>
  readonly controller: AbortController
  readonly opts: SupervisorOpts
  readonly now: () => number
  readonly persistence: ReturnType<typeof guardRunPersistence>
  readonly retainedAtSettlement: 'release' | 'keep'
  readonly resumeFrom: ScopeResumeState | undefined
  /** Settled children whose executor teardown was never acknowledged, surfaced on every result arm
   *  so the leak is loud without voiding the run. A throwing barrier leaves what it had read. */
  teardownUnconfirmed: ReadonlyArray<UnconfirmedTeardown>
  /** `teardown-*` records live outside the cursor namespace, like `metered`/`edge`. */
  teardownSeq: number
}

/**
 * Join barrier: tear down every still-live child. Generalizes the kernel's
 * `finally{ Promise.allSettled(destroy) }` — a teardown throw is allSettled'd and journaled.
 * `settleGraceMs` lets live children of a root that was not cancelled reach their own terminal
 * state first (#741).
 */
export async function joinRunChildren(
  join: RunJoin,
  settleGraceMs: Parameters<typeof drainLiveChildren>[2],
): Promise<void> {
  const { scope, persistence } = join
  await drainLiveChildren(scope, join.controller, settleGraceMs)
  // No later spawn can continue a budget-stopped worker, so what it held is released now.
  await releaseHeldEnvironments(scope)
  join.teardownUnconfirmed = unconfirmedTeardowns(scope)
  // A retained-pending child kept its environment so a resuming process could reconcile the paid
  // execution. When the run will not be resumed nothing would: four settled `no-winner` runs held 18
  // of a 60-slot fleet for 19 to 37 hours. The caller knows whether a later process
  // resumes, so the policy decides; the unconfirmed set is re-read so released nodes drop out.
  const releasing = !persistence.failed && join.retainedAtSettlement === 'release'
  // A reopen continues the root's owner from its last workspace, so that much stays (#1999).
  if (releasing && join.opts.retainRestorePoint === true) keepScopeRetainedOwnerRestorePoint(scope)
  // Every level of the tree releases at once under one clock, started by the tree's first destroy
  // request: each owner's destroys get one destroy wait from when it asks, after its captures, and
  // retries end with the clock's window. Releasing the tree one level after another, each level
  // waiting its own deadline, took 22 minutes on a 28-box cancel.
  const clock: ReleaseClock = {
    windowMs: Math.max(join.opts.teardownConfirmMs ?? 0, releaseDestroyMs()),
  }
  if (releasing) boundRetainedReleases(scope, clock)
  // A settled manager may still be capturing its last turn's workspace and releasing its
  // environment; both finish before the run settles. The run's release joins that work instead of
  // waiting for it, since each release waits for its own manager's capture before any destroy.
  await Promise.all([
    settleManagerWork(scope),
    releasing ? releaseRetainedEnvironments(scope) : undefined,
  ])
  join.teardownUnconfirmed = unconfirmedTeardowns(scope)
  // The retries share the release's clock; with no destroy asked, they open once settlement is done.
  const opensAt = clock.startedAt ?? Date.now()
  await confirmRetriableTeardowns(join, releasing, opensAt)
  // An expired or cancelled resume can stop before adopting retained children.
  // Preserve those nodes and name their source environments instead of implying
  // that the empty live scope confirmed their cleanup.
  join.teardownUnconfirmed = await unrecoveredRetainedChildren(join)
  // The leak must surface: journaled per node (durable evidence, naming the environment ids a
  // sweeper deletes) without voiding the run's outcome.
  for (const node of join.teardownUnconfirmed) {
    await join.opts.journal.appendEvent(join.opts.runId, {
      kind: 'teardown-unconfirmed',
      ...unconfirmedRecord(node),
      seq: join.teardownSeq++,
      at: new Date(join.now()).toISOString(),
    })
  }
  // A released run never resumes its children (a reopen continues the root's owner alone), so a
  // retained child whose release the retries could not confirm is final: its slot closes now as
  // `release-unconfirmed` (#1301), the leak named above.
  if (releasing) await closeRetainedSlots(scope)
}

/** Retained custody absent from the live scope, including a cold cancellation without ports. */
async function unrecoveredRetainedChildren(join: RunJoin): Promise<UnconfirmedTeardown[]> {
  const { scope, resumeFrom } = join
  const adopted = new Set(scope.view.nodes.map((node) => node.id))
  const unrecovered: UnconfirmedTeardown[] = []
  for (const recovery of resumeFrom?.recoveries ?? []) {
    if (adopted.has(recovery.spawned.id)) continue
    const environments = new Map<string, HeldEnvironment>()
    for (const admission of recovery.admissions) {
      const environment =
        admission.phase === 'environment'
          ? admission
          : admission.phase === 'dispatched'
            ? admission.controlRef
            : undefined
      if (environment === undefined) continue
      const ref = {
        provider: environment.provider,
        environmentId: environment.environmentId,
        keptFor: 'evidence' as const,
      }
      environments.set(JSON.stringify([ref.provider, ref.environmentId]), ref)
    }
    unrecovered.push({
      id: recovery.spawned.id,
      label: recovery.spawned.label,
      runtime: recovery.spawned.runtime,
      status:
        resumeFrom?.view.nodes.find((node) => node.id === recovery.spawned.id)?.status ?? 'pending',
      ...(environments.size === 0 ? {} : { kept: [...environments.values()] }),
      attempts: 0,
      detail:
        'Retained child was not recovered before settlement; source evidence and teardown remain unverified.',
    })
  }
  const unconfirmed = oneRowPerNode([
    ...join.teardownUnconfirmed,
    ...unrecovered,
    ...recordedUnprovenStops(resumeFrom?.events ?? []),
  ])
  if (resumeFrom === undefined || !(join.opts.signal?.reason instanceof RunCancellationReason))
    return [...unconfirmed.values()]
  const forest = await loadSpawnForest(join.opts.journal, join.opts.runId)
  const custody = journaledCustody(forest)
  for (const [id, node] of unconfirmed) {
    if (
      node.attempts !== 0 ||
      node.stopUnproven === true ||
      node.environments?.length ||
      !node.kept?.length ||
      custody.unknown.has(id)
    )
      continue
    if (node.kept.every((ref) => custody.discharged(id, ref))) unconfirmed.delete(id)
  }
  const keyOf = (ref: HeldEnvironment) => JSON.stringify([ref.provider, ref.environmentId])
  for (const node of forest.nodes) {
    const kept = custody.held.get(node.id) ?? []
    if (kept.length === 0 && !custody.unknown.has(node.id)) continue
    const prior = unconfirmed.get(node.id)
    const covered = new Set([...(prior?.kept ?? []), ...(prior?.environments ?? [])].map(keyOf))
    const missing = kept.filter((ref) => !covered.has(keyOf(ref)))
    if (prior !== undefined && missing.length === 0) continue
    unconfirmed.set(node.id, {
      ...(prior ?? {
        id: node.id,
        label: node.label,
        runtime: node.runtime,
        status: node.status,
        attempts: 0,
      }),
      ...((prior?.kept?.length ?? 0) + missing.length > 0
        ? { kept: [...(prior?.kept ?? []), ...missing] }
        : {}),
      detail:
        prior?.detail ??
        'Prior admitted execution has no confirmed teardown; source custody remains unverified.',
    })
  }
  return [...oneRowPerNode([...unconfirmed.values()]).values()]
}

/** The stops an earlier process could not prove. Its workers are not in this process's scope, so
 *  only the journal still names them. */
function recordedUnprovenStops(events: ReadonlyArray<SpawnEvent>): UnconfirmedTeardown[] {
  const stops = new Map<NodeId, UnconfirmedTeardown>()
  for (const event of events) {
    if (event.kind === 'teardown-confirmed') stops.delete(event.id)
    if (event.kind !== 'teardown-pending' && event.kind !== 'teardown-unconfirmed') continue
    if (event.stopUnproven !== true) continue
    const { id, label, runtime, status, detail } = event
    stops.set(id, {
      id,
      label,
      runtime,
      status,
      stopUnproven: true,
      ...(detail === undefined ? {} : { detail }),
    })
  }
  return [...stops.values()]
}

/**
 * A first teardown that failed or answered late is not the provider's last word, and a run that
 * settles over it leaves the sandbox running: cancelling 20 Discovery lanes
 * left 2 workers running. Ask again until confirmed or out of time.
 */
async function confirmRetriableTeardowns(
  join: RunJoin,
  releasing: boolean,
  opensAt: number,
): Promise<void> {
  const { opts, scope } = join
  // The default window is one destroy wait, so the retries fit inside the first release's. The
  // first release counts against the window; one that used it all leaves no retry.
  // An unlimited destroy wait leaves the retries at the default window; `teardownConfirmMs` sets it.
  const destroyMs = releaseDestroyMs()
  const confirmWindowMs =
    opts.teardownConfirmMs ?? (Number.isFinite(destroyMs) ? destroyMs : RELEASE_DESTROY_MS)
  if (
    !(
      join.teardownUnconfirmed.length > 0 &&
      opensAt + confirmWindowMs > Date.now() &&
      hasRetriableTeardowns(scope, releasing)
    )
  ) {
    return
  }
  // A process dying inside this window must not lose the environment ids: durable before the first retry.
  const pending = join.teardownUnconfirmed
  for (const node of pending) {
    await opts.journal.appendEvent(opts.runId, {
      kind: 'teardown-pending',
      ...unconfirmedRecord(node),
      seq: join.teardownSeq++,
      at: new Date(join.now()).toISOString(),
    })
  }
  join.teardownUnconfirmed = await confirmSettledTeardowns(
    scope,
    confirmWindowMs,
    releasing,
    opensAt,
  )
  const still = new Set(join.teardownUnconfirmed.map((node) => node.id))
  for (const node of pending) {
    if (still.has(node.id)) continue
    await appendTeardownConfirmation(
      opts.journal,
      opts.runId,
      node.id,
      new Date(join.now()).toISOString(),
    )
  }
}
