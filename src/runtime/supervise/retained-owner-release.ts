import type { AgentExactRunControlRef } from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { contentAddress } from '../../durable/content-address'
import {
  assertNoUnprovenClose,
  assertProvenClose,
  NATIVE_STOP_UNCONFIRMED,
  UnprovenCloseError,
  unprovenCloseIsFinal,
  unprovenCloseOf,
} from '../environment-close-answer'
import {
  describeRetainedNativeStops,
  type RetainedNativeStop,
  stopRetainedNativeExecution,
} from '../retained-native-stop'
import { limitTimeoutSignal, RUNTIME_LIMIT_DEFAULTS, runtimeLimitMs } from '../runtime-limits'
import { runAbortable } from './abortable'
import { armSilenceTimer } from './deadline'
import { causeChain, errMessage } from './error-message'
import {
  byTakenAt,
  cleanCheckpoints,
  deleteSentCheckpointIds,
  settleCaptureForks,
} from './retained-owner-checkpoint-capture'
import {
  type CheckpointEvent,
  checkpointHandle,
  pendingCheckpoints,
  reconcileCheckpointRequests,
} from './retained-owner-checkpoint-requests'
import {
  environmentIdsAt,
  ownerWorkspaceRetentionFailures,
  unusableEnvironmentIds,
} from './retained-owner-evidence'
import { type OwnerState, owners, releaseTimeLeft } from './retained-owner-state'
import { ownerDriveEnded, scopeRetainedOwnerTurnEnded } from './retained-owner-turn-lifecycle'
import type { NodeId, Scope, SpawnEvent, UnconfirmedTeardown } from './types'

/** @internal Whether another owner release could still destroy what the last one left. */
export function retainedOwnerReleaseRetriable(scope: Scope<unknown>): boolean {
  return owners.get(scope)?.releaseRetriable ?? false
}

/**
 * @internal Make every later release of this scope's owner keep its restore point: the newest
 * workspace checkpoint not yet deleted, and the environment it was taken from. A reopened run's
 * owner continues in that environment, or, once the environment is gone, in a new one created
 * from that checkpoint (`restoreBefore`). The environment stays because deleting a checkpoint
 * needs its source, and only a live source is sure to restore it. Superseded checkpoints and
 * every other environment are still released.
 */
export function keepScopeRetainedOwnerRestorePoint(scope: Scope<unknown>): void {
  const state = owners.get(scope)
  if (state !== undefined) state.keepRestorePoint = true
}

/** How long this release's checkpoint lookups and deletes may go without completing one (each
 *  journals its outcome). Work cut short keeps its checkpoint and source. The run's
 *  `release-checkpoint-cleanup-silence-seconds`. */
const RELEASE_CHECKPOINT_CAPTURES_MS =
  RUNTIME_LIMIT_DEFAULTS['release-checkpoint-cleanup-silence-seconds'] * 1000

/** A release's wait for its destroys; a delete grows with the retained workspace it seals (Sandbox
 * 2026-11-11: 2-4 s at 1 MB, 30 s at 300 MB, 72 s at 1 GB). A later release joins the rest. A
 * settling run's whole teardown fits in one such wait, so a cancel settles in about this long. */
export const RELEASE_DESTROY_MS = RUNTIME_LIMIT_DEFAULTS['release-destroy-seconds'] * 1000

/** The destroy wait in effect: the run's `release-destroy-seconds`; `Infinity` when unlimited. */
export function releaseDestroyMs(): number {
  return runtimeLimitMs('release-destroy-seconds')
}

/**
 * Release the owner's environment once no turn of it will run again. A second call joins the one
 * in flight. The end-of-turn capture finishes before destroy. `capturesMs` bounds checkpoint work.
 */
export function releaseScopeRetainedOwnerEnvironment(
  scope: Scope<unknown>,
  {
    capturesMs = runtimeLimitMs(
      'release-checkpoint-cleanup-silence-seconds',
      RELEASE_CHECKPOINT_CAPTURES_MS,
    ),
    destroyMs = releaseDestroyMs(),
  }: { readonly capturesMs?: number; readonly destroyMs?: number } = {},
): Promise<readonly UnconfirmedTeardown[]> {
  const state = owners.get(scope)
  const provider = state?.provider
  if (state === undefined || provider === undefined) return Promise.resolve([])
  if (state.releasing !== undefined) return state.releasing
  const releasing = (async () => {
    await ownerDriveEnded(state)
    await scopeRetainedOwnerTurnEnded(scope)
    return await releaseOwnerEnvironment(state, provider, capturesMs, destroyMs)
  })()
  const tracked = releasing.finally(() => {
    if (state.releasing === tracked) delete state.releasing
  })
  state.releasing = tracked
  return tracked
}

async function releaseOwnerEnvironment(
  state: OwnerState,
  provider: AgentEnvironmentProvider,
  capturesMs: number,
  destroyMs: number,
): Promise<readonly UnconfirmedTeardown[]> {
  const { args } = state
  // No checkpoint may race the destroy below, and none is needed after it.
  state.checkpointsUnavailable ??= 'released'
  await state.checkpointing?.catch(() => undefined)
  // A silence bound over this release's checkpoint lookups and deletes: each one that completes
  // journals its outcome, and that journal write is the progress the bound reads.
  const captures = new AbortController()
  const clearCapturesTimer = armSilenceTimer(
    capturesMs,
    () => state.journaledAt,
    () =>
      captures.abort(
        new Error(
          `the release's checkpoint cleanup completed no operation for ${capturesMs} ms; checkpoint and source kept`,
        ),
      ),
  )
  const events = [...((await args.journal.loadTree(args.rootId)) ?? [])]
  let requestFailures: Awaited<ReturnType<typeof reconcileCheckpointRequests>> = []
  const pendingSources = new Set<string>()
  const released = new Set(
    events.flatMap((event) =>
      event.kind === 'environment-teardown' &&
      event.id === args.nodeId &&
      event.provider === provider.name &&
      event.destroyed
        ? [event.environmentId]
        : [],
    ),
  )
  const own = events.filter((event) => event.id === args.nodeId)
  const environments = environmentIdsAt(own, provider.name)
  const elsewhere = leftElsewhere(own, provider.name)
  // An admitted process without a result can still be using its source. Establish native state
  // before releasing checkpoints or starting a destroy, including when the owner was reopened.
  const stopDetails = new Map<string, string>()
  const unconfirmedStops = new Set<string>()
  const stopDeadline = limitTimeoutSignal(
    Math.min(runtimeLimitMs('native-stop-seconds'), releaseTimeLeft(state)),
  )
  await Promise.all(
    [...environments].map(async (id) => {
      if (released.has(id) || state.destroys?.has(id)) return
      const runs = unsettledOwnerRuns(events, args.nodeId, provider.name, id)
      if (runs.length === 0) return
      if (state.held?.has(id) && !runs.every((run) => ownerRunStopped(state, run))) {
        stopDetails.set(
          id,
          runs
            .map(
              (run) =>
                `native execution ${run.executionId} ${HELD_STOP}; ${NATIVE_STOP_UNCONFIRMED}`,
            )
            .join('; '),
        )
        return
      }
      const stops = await Promise.all(
        runs.map((controlRef) => stopOwnerRun(state, provider, controlRef, stopDeadline)),
      )
      stopDetails.set(id, describeRetainedNativeStops(stops))
      if (stops.some((stop) => stop.effect !== 'cancelled' && stop.effect !== 'not_live'))
        unconfirmedStops.add(id)
    }),
  )
  const remaining = [...environments].filter((id) => !released.has(id))
  // A turn that may have been sent without an answer has no name to stop it by.
  const { admissions } = state
  const unnamedTurn =
    admissions.some((sent) => sent.phase === 'environment' && !released.has(sent.environmentId)) &&
    !admissions.some((sent) => sent.phase === 'dispatched')
  const stopped =
    !unnamedTurn &&
    remaining
      .flatMap((id) => unsettledOwnerRuns(events, args.nodeId, provider.name, id))
      .every((run) => ownerRunStopped(state, run))
  if (stopped) state.stoppedIn = remaining
  const retentionFailures = await ownerWorkspaceRetentionFailures(events, args)
  const unconfirmed: string[] = []
  // Sources preserved for lack of a verified workspace receipt: evidence, never swept.
  const preserved: string[] = []
  let lastDetail: string | undefined
  // Preserve an unconfirmed source and retry its exact stop during settlement.
  let retriable = unconfirmedStops.size > 0
  const checkpointFailures: { readonly event: CheckpointEvent; readonly reason: string }[] = []
  let restorePoint: CheckpointEvent | undefined
  let reopenBoxes: ReadonlySet<string> = new Set()
  try {
    requestFailures = await reconcileCheckpointRequests(state, events, captures.signal)
    for (const { event } of requestFailures) pendingSources.add(event.environmentId)
    const owned = byTakenAt(pendingCheckpoints(events, state))
    if (state.keepRestorePoint === true)
      ({ restorePoint, boxes: reopenBoxes } = reopenKeep(args.nodeId, events, owned, released))
    const pending = owned.filter(
      (event) =>
        event !== restorePoint &&
        !retentionFailures.has(event.environmentId) &&
        !unconfirmedStops.has(event.environmentId),
    )
    for (const sourceEnvironmentId of new Set(pending.map((event) => event.environmentId))) {
      const branching = await checkpointHandle(
        state,
        sourceEnvironmentId,
        AbortSignal.any([captures.signal, AbortSignal.timeout(30_000)]),
      )
      const ofSource = pending.filter((event) => event.environmentId === sourceEnvironmentId)
      // A box left standing keeps its newest checkpoint, so a later owner that finds the box gone
      // still restores from it; that checkpoint goes only with a box this release destroys. The
      // restore point already stands for its own box, which makes all its others superseded.
      const newest =
        sourceEnvironmentId === restorePoint?.environmentId ? undefined : ofSource.at(-1)
      const failed = await cleanCheckpoints(
        state,
        branching,
        newest === undefined ? ofSource : ofSource.slice(0, -1),
        captures.signal,
      )
      checkpointFailures.push(...failed)
      // An already destroyed box is not standing, so nothing is kept for it.
      const standing =
        !released.has(sourceEnvironmentId) &&
        (reopenBoxes.has(sourceEnvironmentId) ||
          failed.length > 0 ||
          pendingSources.has(sourceEnvironmentId) ||
          state.held?.has(sourceEnvironmentId) === true)
      if (newest !== undefined && !standing && !failed.some((entry) => entry.generationUnconfirmed))
        checkpointFailures.push(
          ...(await cleanCheckpoints(state, branching, [newest], captures.signal)),
        )
    }
  } finally {
    clearCapturesTimer()
  }
  const forksUnresolved = await settleCaptureForks(state, captures.signal)
  for (const { event } of checkpointFailures) pendingSources.add(event.environmentId)
  state.held ??= new Map()
  const held = state.held
  const asking = [...environments].filter(
    (id) =>
      !released.has(id) &&
      !retentionFailures.has(id) &&
      !unconfirmedStops.has(id) &&
      !pendingSources.has(id) &&
      !held.has(id) &&
      !reopenBoxes.has(id),
  )
  // Every destroy starts at once under one deadline; receipts are still journaled in order. In a
  // settling run, an owner's first destroys get one full wait from when they are asked, so the
  // captures above never spend it, and a later release ends by the run's window or that wait.
  const clock = state.releaseClock
  if (clock !== undefined && asking.length > 0) {
    clock.startedAt ??= Date.now()
    state.releaseDestroysAt ??= Date.now()
  }
  const left =
    clock?.startedAt === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(
          clock.startedAt + clock.windowMs,
          (state.releaseDestroysAt ?? Date.now()) + destroyMs,
        ) - Date.now()
  const waitMs = Math.max(0, Math.min(destroyMs, left, releaseTimeLeft(state)))
  const destroyDeadline = limitTimeoutSignal(waitMs)
  const destroys = new Map(
    asking.map((id) => {
      const wait = runAbortable(
        () => ownerEnvironmentDestroy(state, provider, id),
        destroyDeadline,
        () => new Error(`destroy still running after ${waitMs} ms`),
      )
      wait.catch(() => undefined)
      return [id, wait] as const
    }),
  )
  for (const environmentId of environments) {
    if (released.has(environmentId)) continue
    let destroyed = false
    let detail: string | undefined
    let stopUnproven = false
    const asked = destroys.get(environmentId)
    // Refused under a retention hold before this release.
    const heldBefore = asked === undefined ? held.get(environmentId) : undefined
    const retentionReason = retentionFailures.get(environmentId) ?? heldBefore
    const nativeHold = retentionReason?.startsWith('native session copy incomplete:') === true
    const keptForReopen = reopenBoxes.has(environmentId) ? restorePoint : undefined
    if (
      retentionReason !== undefined ||
      pendingSources.has(environmentId) ||
      unconfirmedStops.has(environmentId)
    ) {
      detail =
        !nativeHold && pendingSources.has(environmentId)
          ? 'checkpoint cleanup unresolved: source preserved for exact lookup and cleanup'
          : retentionReason
      preserved.push(environmentId)
      lastDetail = detail
    } else if (keptForReopen !== undefined) {
      // Kept on purpose, as `'keep'` keeps it, so it is no unconfirmed teardown; this receipt
      // names it, and a later release of a reopened run destroys it once it is superseded.
      detail = `kept for reopen: restore point ${keptForReopen.checkpoint.checkpointId}`
    } else {
      try {
        await asked
        destroyed = true
      } catch (error) {
        // The destroy itself remembers a hold refusal, so one answered after this wait still
        // keeps the box from every later release.
        const unproven = held.has(environmentId)
          ? undefined
          : unprovenCloseOf({ provider: provider.name, id: environmentId })
        stopUnproven = unproven !== undefined
        detail =
          held.get(environmentId) ??
          unproven ??
          `retained owner environment cleanup was not confirmed: ${errMessage(error).slice(0, 500)}`
        lastDetail = detail
        if (held.has(environmentId)) preserved.push(environmentId)
        else {
          unconfirmed.push(environmentId)
          // A provider that cannot reconstruct or destroy the environment answers the same way
          // every time; only a destroy that failed or went unanswered is worth asking again.
          if (!(error instanceof PermanentReleaseRefusal)) retriable = true
        }
      }
    }
    const stopDetail = stopDetails.get(environmentId)
    if (stopDetail !== undefined) {
      detail = detail === undefined ? stopDetail : `${detail}; ${stopDetail}`
      if (!destroyed) lastDetail = detail
    }
    await args.journal.appendEvent(args.rootId, {
      kind: 'environment-teardown',
      id: args.nodeId,
      provider: provider.name,
      environmentId,
      destroyed,
      ...(detail === undefined ? {} : { detail }),
      ...(stopUnproven ? { stopUnproven: true } : {}),
      seq: state.nextSequence(),
      at: new Date(args.now()).toISOString(),
    })
  }
  state.releaseRetriable = retriable
  const checkpointTeardowns: UnconfirmedTeardown[] = [
    ...checkpointFailures.map(
      ({ event, reason }): UnconfirmedTeardown => ({
        id: args.nodeId,
        label: 'scope owner workspace checkpoint',
        runtime: provider.name,
        status: 'done',
        detail: `checkpoint cleanup unconfirmed: ${event.checkpoint.checkpointId} from ${event.environmentId} (${reason})`,
      }),
    ),
    ...requestFailures.map(
      ({ event, reason }): UnconfirmedTeardown => ({
        id: args.nodeId,
        label: 'scope owner checkpoint request',
        runtime: provider.name,
        status: 'done',
        detail: `checkpoint request unresolved: ${event.request.idempotencyKey} from ${event.environmentId} (${reason})`,
      }),
    ),
    ...(forksUnresolved.length === 0
      ? []
      : [
          {
            id: args.nodeId,
            label: 'scope owner checkpoint capture fork',
            runtime: provider.name,
            status: 'done',
            detail: `checkpoint capture fork destruction unconfirmed: ${forksUnresolved.join(', ')}`,
          } satisfies UnconfirmedTeardown,
        ]),
  ]
  return unconfirmed.length > 0 || preserved.length > 0
    ? [
        ...elsewhere,
        {
          id: args.nodeId,
          label: 'scope owner',
          runtime: provider.name,
          status: 'done',
          ...(unconfirmed.length === 0
            ? {}
            : {
                environments: unconfirmed.map((environmentId) => ({
                  provider: provider.name,
                  environmentId,
                })),
              }),
          ...(preserved.length === 0
            ? {}
            : {
                kept: preserved.map((environmentId) => ({
                  provider: provider.name,
                  environmentId,
                  keptFor: 'evidence' as const,
                })),
              }),
          ...(lastDetail === undefined ? {} : { detail: lastDetail }),
        },
        ...checkpointTeardowns,
      ]
    : [...elsewhere, ...checkpointTeardowns]
}

/** What the journal does not show as gone at a provider that this owner moved away from. Only that
 *  provider can delete it, and this release has another one, so the run's result names it. An
 *  environment is named as kept: it can hold the only copy of its files, or a turn that runs. */
function leftElsewhere(own: readonly SpawnEvent[], provider: string): UnconfirmedTeardown[] {
  const environments = new Map<string, UnconfirmedTeardown>()
  const checkpoints = new Map<string, UnconfirmedTeardown>()
  for (const event of own) {
    if (event.kind === 'execution-admitted' && event.admission.phase === 'environment') {
      const { provider: at, environmentId } = event.admission
      if (at !== provider)
        environments.set(JSON.stringify([at, environmentId]), {
          id: event.id,
          label: 'scope owner',
          runtime: at,
          status: 'done',
          kept: [{ provider: at, environmentId, keptFor: 'evidence' }],
          detail: `its manager moved on to provider ${provider}`,
        })
    } else if (event.kind === 'environment-teardown' && event.destroyed)
      environments.delete(JSON.stringify([event.provider, event.environmentId]))
    else if (event.kind === 'workspace-checkpoint' && event.provider !== provider) {
      const { checkpointId } = event.checkpoint
      checkpoints.set(JSON.stringify([event.provider, event.environmentId, checkpointId]), {
        id: event.id,
        label: 'scope owner workspace checkpoint',
        runtime: event.provider,
        status: 'done',
        detail: `checkpoint ${checkpointId} from ${event.environmentId} is left: its manager moved on to provider ${provider}`,
      })
    } else if (event.kind === 'workspace-checkpoint-cleanup' && event.confirmed)
      checkpoints.delete(JSON.stringify([event.provider, event.environmentId, event.checkpointId]))
  }
  return [...environments.values(), ...checkpoints.values()]
}

/**
 * Under `keepRestorePoint`, what a reopened owner continues from: the checkpoint `restoreBefore`
 * would restore, the newest whose delete was never sent (counting any a request lookup just
 * recovered), and the boxes that stay with it: its own, and the owner's latest usable box, whose
 * work may be newer than any checkpoint. A reopen continues in that box and restores the
 * checkpoint only once it is gone.
 */
function reopenKeep(
  nodeId: NodeId,
  events: readonly SpawnEvent[],
  owned: readonly CheckpointEvent[],
  released: ReadonlySet<string>,
): { readonly restorePoint: CheckpointEvent | undefined; readonly boxes: ReadonlySet<string> } {
  const own = events.filter((event) => event.id === nodeId)
  const sent = deleteSentCheckpointIds(own)
  const restorePoint = owned.filter((event) => !sent.has(event.checkpoint.checkpointId)).at(-1)
  const boxes = new Set<string>()
  if (restorePoint === undefined) return { restorePoint, boxes }
  if (!released.has(restorePoint.environmentId)) boxes.add(restorePoint.environmentId)
  const latest = own
    .flatMap((event) =>
      event.kind === 'execution-admitted' && event.admission.phase === 'environment'
        ? [event.admission.environmentId]
        : [],
    )
    .at(-1)
  // A retired latest box is never continued, so only a usable one stays.
  if (latest !== undefined && !unusableEnvironmentIds(own).has(latest)) boxes.add(latest)
  return { restorePoint, boxes }
}

class PermanentReleaseRefusal extends Error {}

const HELD_STOP =
  'stop not attempted: its provider holds the environment under a retention hold and a reconnect would wake it'

/**
 * A provider that keeps an environment under a retention hold refuses its delete until the hold is
 * released: 409 `RETENTION_HOLD`, or a refusal whose message names the hold. The holder, not this
 * release, decides when the environment goes.
 */
export function retentionHoldRefusal(error: unknown): boolean {
  return (
    causeChain(error).some((cause) => Reflect.get(cause, 'code') === 'RETENTION_HOLD') ||
    /\bunder retention hold\b/iu.test(errMessage(error))
  )
}

const ownerRunStopped = (state: OwnerState, run: AgentExactRunControlRef): boolean =>
  state.stops?.has(contentAddress(run)) === true

/**
 * Stop one native run of this owner. A confirmed stop is remembered and never asked for again: the
 * last release of a run may have no time left for an answer, and a machine whose stop then looks
 * open is kept as evidence, which no sweeper deletes. A missing environment confirms nothing here:
 * its close says whether the agent stopped.
 */
export async function stopOwnerRun(
  state: OwnerState,
  provider: AgentEnvironmentProvider,
  controlRef: AgentExactRunControlRef,
  signal: AbortSignal,
): Promise<RetainedNativeStop> {
  const run = contentAddress(controlRef)
  const known = state.stops?.get(run)
  if (known !== undefined) return known
  const { now } = state.args
  const stop = await stopRetainedNativeExecution({ provider, controlRef, signal, now })
  const confirmed = stop.effect === 'cancelled' || stop.effect === 'not_live'
  if (confirmed && stop.environmentMissing !== true) {
    state.stops ??= new Map()
    state.stops.set(run, stop)
  }
  return stop
}

/** A destroy in flight this long is presumed lost, and the next release asks the provider again. */
const RELEASE_DESTROY_ABANDONED_MS = 15 * 60_000

/**
 * The environment's one destroy, joined by this process's later releases instead of a reconnect to
 * a box being removed, which a native-capture provider refuses while its sidecar deprovisions. A
 * failed or abandoned destroy is forgotten: the next release asks again, and absence confirms it,
 * unless its last close left an agent unproven. That agent gets some seconds to stop; an ask after
 * them that proves nothing is the last.
 */
function ownerEnvironmentDestroy(
  state: OwnerState,
  provider: AgentEnvironmentProvider,
  environmentId: string,
): Promise<void> {
  state.destroys ??= new Map()
  const destroys = state.destroys
  const joined = destroys.get(environmentId)
  if (joined !== undefined && Date.now() - joined.since < RELEASE_DESTROY_ABANDONED_MS)
    return joined.destroy
  const name = { provider: provider.name, id: environmentId }
  const isLastAsk = unprovenCloseIsFinal(name)
  const destroy = (async () => {
    if (!provider.get)
      throw new PermanentReleaseRefusal('provider cannot reconstruct the retained environment')
    const environment = await provider.get(environmentId)
    if (environment === null) return assertNoUnprovenClose(name)
    if (environment.id !== environmentId || environment.provider !== provider.name)
      throw new PermanentReleaseRefusal('provider returned another retained environment')
    if (!environment.destroy)
      throw new PermanentReleaseRefusal('provider cannot destroy the retained environment')
    assertProvenClose(name, await environment.destroy())
  })().catch((error: unknown) => {
    if (isLastAsk && error instanceof UnprovenCloseError)
      throw new PermanentReleaseRefusal(error.message)
    throw error
  })
  const entry = { destroy, since: Date.now() }
  destroys.set(environmentId, entry)
  destroy.catch((error) => {
    if (destroys.get(environmentId) === entry) destroys.delete(environmentId)
    // The provider keeps the box for its own retention: evidence, not a leak. Another ask only
    // reconnects to it, and a refused box is stopped, so the reconnect would wake it.
    if (retentionHoldRefusal(error)) {
      state.held ??= new Map()
      state.held.set(
        environmentId,
        `environment kept: its provider refuses deletion under a retention hold (${errMessage(error).slice(0, 500)})`,
      )
    }
  })
  return destroy
}

/**
 * The owner's dispatched executions in one environment whose turn committed no result. A turn
 * with a result has ended; one without may still be running even after a later turn started.
 */
export function unsettledOwnerRuns(
  events: readonly SpawnEvent[],
  nodeId: NodeId,
  provider: string,
  environmentId: string,
): AgentExactRunControlRef[] {
  const runs = new Map<string, AgentExactRunControlRef>()
  let turn: AgentExactRunControlRef[] = []
  const close = (): void => {
    for (const controlRef of turn) runs.set(contentAddress(controlRef), controlRef)
    turn = []
  }
  for (const event of events) {
    if (!('id' in event) || event.id !== nodeId) continue
    if (event.kind === 'execution-input') close()
    else if (
      event.kind === 'environment-terminal' &&
      event.provider === provider &&
      event.environmentId === environmentId
    ) {
      // The provider confirmed that every process in this environment has stopped. Its
      // remaining control-plane record still needs teardown. Preserve any later dispatch.
      runs.clear()
      turn = []
    } else if (event.kind === 'execution-result') turn = []
    else if (
      event.kind === 'execution-admitted' &&
      event.admission.phase === 'dispatched' &&
      event.admission.controlRef.environmentId === environmentId
    ) {
      turn.push(event.admission.controlRef)
    }
  }
  close()
  return [...runs.values()]
}
