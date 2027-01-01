import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { ValidationError } from '../../errors'
import {
  assertNoUnprovenClose,
  assertProvenClose,
  unprovenCloseOf,
} from '../environment-close-answer'
import { describeRetainedNativeStops } from '../retained-native-stop'
import type { RetainedRunEnvironmentAdmission } from '../retained-run-types'
import { runAbortable } from './abortable'
import { type EnvironmentRelease, scopeEnvironmentPlace } from './environment-places'
import { errMessage } from './error-message'
import { reconcileCheckpointRequests } from './retained-owner-checkpoint-requests'
import { checkpointOwnerWorkspace } from './retained-owner-checkpoint-rotation'
import {
  continuedEnvironment,
  reconcileScopeRetainedOwnerEnvironment,
} from './retained-owner-environment-recovery'
import {
  environmentIdsAt,
  ownerWorkspaceRetentionFailures,
  reconcileOwnerWorkspaceBeforeReuse,
  unusableEnvironmentIds,
} from './retained-owner-evidence'
import { stagedModelSelection } from './retained-owner-model-selection'
import { retentionHoldRefusal, stopOwnerRun, unsettledOwnerRuns } from './retained-owner-release'
import { type OwnerState, owners } from './retained-owner-state'
import { scopeRetainedOwnerTurnEnded } from './retained-owner-turn-lifecycle'
import type { Scope, SpawnEvent } from './types'

type EnvironmentTeardown = Extract<SpawnEvent, { kind: 'environment-teardown' }>

/** A committed turn is the seat boundary. Keep its native home for a same-harness provider
 * continuation; only a provider/harness change needs a new environment, and a checkpoint of the
 * old one, whose time it returns. */
export async function prepareScopeRetainedOwnerSeatSwitch(
  scope: Scope<unknown>,
  mode: 'same-environment' | 'replace-environment',
): Promise<string | undefined> {
  const state = owners.get(scope)
  if (!state?.acceptedRef || !state.acceptedConsumed)
    throw new ValidationError('seat switch requires a committed owner turn')
  const accepted = state.acceptedRef
  const owned = await checkpointOwner(scope, state)
  if (mode === 'same-environment') return undefined
  const acceptedIndex = owned.findIndex(
    (event) =>
      event.kind === 'execution-result' &&
      event.seq === accepted.seq &&
      event.outRef === accepted.outRef,
  )
  if (acceptedIndex < 0)
    throw new ValidationError('seat switch has no committed result in its journal')
  const source = owned
    .slice(0, acceptedIndex)
    .reverse()
    .find((event) => event.kind === 'execution-admitted' && event.admission.phase === 'environment')
  const sourceEnvironmentId =
    source?.kind === 'execution-admitted' && source.admission.phase === 'environment'
      ? source.admission.environmentId
      : undefined
  const since = owned.slice(acceptedIndex + 1).reverse()
  const checkpoint = since.find(
    (event) => event.kind === 'workspace-checkpoint' && event.environmentId === sourceEnvironmentId,
  )
  if (checkpoint?.kind !== 'workspace-checkpoint') {
    const refusal = since.find((event) => event.kind === 'workspace-checkpoint-refused')
    const why =
      state.checkpointsUnavailable ??
      (refusal?.kind === 'workspace-checkpoint-refused' ? refusal.message : 'none was taken')
    throw new ValidationError(
      `no checkpoint of its committed source: ${why}. It is asked for again until there is one. To go on without the files of environment ${sourceEnvironmentId}, delete it at provider ${state.provider?.name}; otherwise cancel the run`,
    )
  }
  // A seat may move from a verified checkpoint while the old source remains evidence.
  await retireCheckpointed(scope, state, owned, checkpoint, 'seat changed')
  state.forceNewSession = true
  return checkpoint.at
}

/**
 * The environment this owner continues in, when another provider than the bound one holds it. A
 * restarted run is bound to its first seat's provider until a seat is granted, and that provider
 * answers `null` for it, which must not be journaled as a delete.
 */
export async function scopeOwnerEnvironmentElsewhere(
  scope: Scope<unknown>,
): Promise<RetainedRunEnvironmentAdmission | undefined> {
  const state = owners.get(scope)
  if (state?.provider === undefined) return undefined
  const { provider, args } = state
  const owned = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const admission = continuedEnvironment(owned)?.admission
  return admission === undefined ||
    admission.provider === provider.name ||
    unusableEnvironmentIds(owned).has(admission.environmentId)
    ? undefined
    : admission
}

/** Go on without an environment whose provider this process has no handle on, once its turn is
 *  committed. Nothing can checkpoint or delete it from here, so it stays, and the run's result
 *  names it. */
export async function leaveScopeOwnerEnvironment(
  scope: Scope<unknown>,
  { provider, environmentId }: RetainedRunEnvironmentAdmission,
): Promise<void> {
  const state = owners.get(scope)
  if (!state?.acceptedRef || !state.acceptedConsumed)
    throw new ValidationError(
      `the end of its last turn in environment ${environmentId} is not recorded, and only a seat at provider ${provider} can read it. Grant one, or cancel the run`,
    )
  const { args, nextSequence } = state
  scope.signal.throwIfAborted()
  await args.journal.appendEvent(args.rootId, {
    kind: 'environment-teardown',
    id: args.nodeId,
    provider,
    environmentId,
    destroyed: false,
    retired: true,
    detail: `retired, not deleted: no seat at provider ${provider} was granted since the run restarted`,
    seq: nextSequence(),
    at: new Date(args.now()).toISOString(),
  })
}

/** An exhausted seat chain pauses its manager until `resumeAt` with no turn to run: on
 * magnetar-rust-sandbox-20261031b (Runtime 3.0.5) a resume paused four managers until 11-04 with
 * their 16 GiB boxes running. Retire a box its latest checkpoint holds; the next drive restores. */
export async function releaseScopeRetainedOwnerForSeatPause(
  scope: Scope<unknown>,
  resumeAt: string,
): Promise<void> {
  await giveBackScopeRetainedOwnerEnvironment(scope, `seat paused until ${resumeAt}`)
}

/**
 * Give an owner's environment back between two of its turns: checkpoint the workspace, then retire
 * the environment that checkpoint holds. The next drive starts a new one from the checkpoint. It
 * can be asked again after any failure. A lost answer to the delete is settled by the next try's
 * lookup, which finds the environment gone. Under a bound on open environments, one that ended while
 * its manager waited is deleted as it is: it takes no checkpoint, and the next drive would find the
 * same loss.
 */
export async function giveBackScopeRetainedOwnerEnvironment(
  scope: Scope<unknown>,
  detail: string,
): Promise<EnvironmentRelease> {
  const state = owners.get(scope)
  if (state?.provider === undefined) return 'released'
  const elsewhere = await scopeOwnerEnvironmentElsewhere(scope)
  if (elsewhere !== undefined)
    return { kept: `no seat at its provider ${elsewhere.provider} was granted since the restart` }
  // Before a checkpoint is asked for: the request would stay unanswered and keep the environment.
  if (scopeEnvironmentPlace(scope)?.bounded === true && (await endedWhileWaiting(scope, state)))
    return releaseRetiredScopeOwnerEnvironments(scope)
  const owned = await checkpointOwner(scope, state)
  const at = owned.map((event) => event.kind).lastIndexOf('workspace-checkpoint')
  const checkpoint = owned[at]
  const later = owned.slice(at + 1).some((event) => event.kind.startsWith('execution-'))
  if (checkpoint?.kind === 'workspace-checkpoint' && !later) {
    const evidence = await retireCheckpointed(scope, state, owned, checkpoint, detail)
    return evidence === undefined ? 'released' : { kept: evidence }
  }
  const refusal = owned
    .slice(at + 1)
    .reverse()
    .find((event) => event.kind === 'workspace-checkpoint-refused')
  if (state.checkpointsUnavailable !== undefined)
    return { kept: `no checkpoint of its last turn: ${state.checkpointsUnavailable}` }
  // A refusal such as a snapshot limit can lift, so a later try may still get one.
  throw new Error(
    `no checkpoint of its last turn: ${
      refusal?.kind === 'workspace-checkpoint-refused' ? refusal.message : 'none was taken'
    }`,
  )
}

/** Ask the provider whether the owner's environment ended after its last turn, and journal it. */
async function endedWhileWaiting(scope: Scope<unknown>, state: OwnerState): Promise<boolean> {
  const { args, provider } = state
  await scopeRetainedOwnerTurnEnded(scope)
  await state.checkpointing
  const owned = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const id = continuedEnvironment(owned)?.admission.environmentId
  // A delete that left its agent in doubt is judged by the next delete, never by a lookup.
  if (id === undefined || unprovenCloseOf({ provider: provider!.name, id }) !== undefined)
    return false
  return (await reconcileScopeRetainedOwnerEnvironment(scope)).state === 'lost'
}

/**
 * Delete the environments this owner's journal already calls terminal or retired, so that the one it
 * continues in can have their place. No turn runs in them again, and the end of the run would delete
 * them under the same checks: a verified workspace receipt where one is owed, and no checkpoint
 * request without an answer. Files newer than the last checkpoint go with them. A request that the
 * provider does not know of is waited for until its age proves that no checkpoint was made; one
 * refused at a snapshot limit made none. What else a later try may do throws, so that it is tried
 * again.
 */
export async function releaseRetiredScopeOwnerEnvironments(
  scope: Scope<unknown>,
): Promise<EnvironmentRelease> {
  const state = owners.get(scope)
  if (state?.provider === undefined) return 'released'
  const { provider, args } = state
  await state.checkpointing
  const owned = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const gone = new Set(
    owned.flatMap((event) =>
      event.kind === 'environment-teardown' && event.destroyed ? [event.environmentId] : [],
    ),
  )
  const here = environmentIdsAt(owned, provider.name)
  const open = [...unusableEnvironmentIds(owned)].filter((id) => here.has(id) && !gone.has(id))
  if (open.length === 0) return 'released'
  // An unanswered request may have made a snapshot that only its source can find and delete.
  const checkpoints = owned.filter(
    (event) =>
      (event.kind === 'workspace-checkpoint' ||
        event.kind === 'workspace-checkpoint-requested' ||
        event.kind === 'workspace-checkpoint-refused') &&
      open.includes(event.environmentId),
  )
  const unanswered = await reconcileCheckpointRequests(state, checkpoints, scope.signal)
  let kept: string | undefined
  let waitsFor: string | undefined
  let later: Error | undefined
  for (const environmentId of open) {
    const requests = unanswered.filter(({ event }) => event.environmentId === environmentId)
    if (requests.length > 0) {
      const absentAt = Math.max(
        ...requests.map((request) => request.absentAt ?? Number.POSITIVE_INFINITY),
      )
      const why = requests.map(({ reason }) => reason).join('; ')
      const request = `a checkpoint request of environment ${environmentId} has no answer (${why})`
      const cause = requests.find((unresolved) => unresolved.cause !== undefined)?.cause
      if (!Number.isFinite(absentAt))
        later ??= new Error(`${request}, so its source stays`, { cause })
      else {
        const until = new Date(absentAt).toISOString()
        waitsFor ??= `${request}, so its source stays until ${until}, when it counts as never made`
      }
      continue
    }
    // Nothing runs in a terminal environment. One that only could not be confirmed may still work.
    const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(30_000)])
    const stops = await Promise.all(
      unsettledOwnerRuns(owned, args.nodeId, provider.name, environmentId).map((controlRef) =>
        stopOwnerRun(state, provider, controlRef, signal),
      ),
    )
    if (stops.some(({ effect }) => effect !== 'cancelled' && effect !== 'not_live'))
      throw new Error(describeRetainedNativeStops(stops))
    try {
      const evidence = await retireCheckpointed(
        scope,
        state,
        owned,
        { environmentId },
        'deleted for the environment its manager continues in',
      )
      kept ??= evidence
    } catch (error) {
      if (!retentionHoldRefusal(error)) throw error
      kept ??= `its provider refuses deletion under a retention hold: ${errMessage(error)}`
    }
  }
  if (waitsFor !== undefined) return { waitsFor }
  if (later !== undefined) throw later
  return kept === undefined ? 'released' : { kept }
}

async function checkpointOwner(scope: Scope<unknown>, state: OwnerState): Promise<SpawnEvent[]> {
  await scopeRetainedOwnerTurnEnded(scope)
  await reconcileOwnerWorkspaceBeforeReuse(state, scope.signal)
  await state.checkpointing
  await checkpointOwnerWorkspace(scope, state)
  return loadNodeEvents(state.args.journal, state.args.rootId, state.args.nodeId)
}

/** Retire a checkpointed or unusable environment whose capture is complete, and commit the teardown
 * so recovery never tries its old session; the next one receives fresh create-time credentials.
 * Answers why an environment stays when its source is still evidence. */
async function retireCheckpointed(
  scope: Scope<unknown>,
  { provider, args, nextSequence }: OwnerState,
  owned: readonly SpawnEvent[],
  { environmentId }: { readonly environmentId: string },
  detail: string,
): Promise<string | undefined> {
  const evidence = (await ownerWorkspaceRetentionFailures(owned, args)).get(environmentId)
  if (evidence !== undefined) return evidence
  if (!provider?.get)
    throw new ValidationError('seat change requires a provider with exact environment lookup')
  const unusable = (event: SpawnEvent) =>
    event.kind === 'environment-teardown' &&
    event.destroyed &&
    event.environmentId === environmentId
  if (owned.some(unusable)) return undefined
  const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(30_000)])
  const teardown = (
    row: Pick<EnvironmentTeardown, 'destroyed' | 'detail' | 'modelSelection' | 'stopUnproven'>,
  ) =>
    args.journal.appendEvent(args.rootId, {
      kind: 'environment-teardown',
      id: args.nodeId,
      provider: provider.name,
      environmentId,
      ...row,
      seq: nextSequence(),
      at: new Date(args.now()).toISOString(),
    })
  // Its session goes with the environment, and the choice an operator staged there must not. The
  // environment can go while the answer or this process is lost, so the choice is journaled first.
  const { modelSelection, unread } = await stagedModelSelection(
    provider,
    owned,
    environmentId,
    signal,
  )
  if (modelSelection)
    await teardown({
      destroyed: false,
      detail: `${detail}; its delete is not confirmed yet`,
      modelSelection,
    })
  const environment = await runAbortable(
    () => provider.get!(environmentId),
    signal,
    'seat change environment lookup timed out',
  )
  const name = { provider: provider.name, id: environmentId }
  if (environment === null) assertNoUnprovenClose(name)
  else {
    if (
      environment.id !== environmentId ||
      environment.provider !== provider.name ||
      !environment.destroy
    ) {
      throw new ValidationError('seat change cannot retire the exact source environment')
    }
    const answer: unknown = await runAbortable(
      () => environment.destroy!(),
      signal,
      'seat change retirement timed out',
    )
    try {
      assertProvenClose(name, answer)
    } catch (error) {
      // The next process finds no environment here, and must not read that as gone. One record says
      // so, however often a provider that builds the environment again answers the same.
      const recorded = owned.some(
        (event) =>
          event.kind === 'environment-teardown' &&
          event.stopUnproven === true &&
          event.environmentId === environmentId,
      )
      if (!recorded)
        await teardown({ destroyed: false, detail: errMessage(error), stopUnproven: true })
      throw error
    }
  }
  await teardown({
    destroyed: true,
    detail: unread
      ? `${detail}; this try could not read whether a model was staged in its session`
      : detail,
  })
  return undefined
}
