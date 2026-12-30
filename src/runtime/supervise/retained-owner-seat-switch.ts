import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { ValidationError } from '../../errors'
import { assertNoUnprovenClose, assertProvenClose } from '../environment-close-answer'
import { runAbortable } from './abortable'
import type { EnvironmentRelease } from './environment-places'
import { checkpointOwnerWorkspace } from './retained-owner-checkpoint-rotation'
import {
  ownerWorkspaceRetentionFailures,
  reconcileOwnerWorkspaceBeforeReuse,
} from './retained-owner-evidence'
import { type OwnerState, owners } from './retained-owner-state'
import { scopeRetainedOwnerTurnEnded } from './retained-owner-turn-lifecycle'
import type { Scope, SpawnEvent } from './types'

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
    throw new ValidationError(`no checkpoint of its committed source: ${why}`)
  }
  // A seat may move from a verified checkpoint while the old source remains evidence.
  await retireCheckpointed(scope, state, owned, checkpoint, 'seat changed')
  state.forceNewSession = true
  return checkpoint.at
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
 * lookup, which finds the environment gone.
 */
export async function giveBackScopeRetainedOwnerEnvironment(
  scope: Scope<unknown>,
  detail: string,
): Promise<EnvironmentRelease> {
  const state = owners.get(scope)
  if (state?.provider === undefined) return 'released'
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

async function checkpointOwner(scope: Scope<unknown>, state: OwnerState): Promise<SpawnEvent[]> {
  await scopeRetainedOwnerTurnEnded(scope)
  await reconcileOwnerWorkspaceBeforeReuse(state, scope.signal)
  await state.checkpointing
  await checkpointOwnerWorkspace(scope, state)
  return loadNodeEvents(state.args.journal, state.args.rootId, state.args.nodeId)
}

/** Retire a checkpointed environment whose capture is complete, and commit the teardown so
 * recovery never tries its old session; the next one receives fresh create-time credentials.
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
    assertProvenClose(name, answer)
  }
  await args.journal.appendEvent(args.rootId, {
    kind: 'environment-teardown',
    id: args.nodeId,
    provider: provider.name,
    environmentId,
    destroyed: true,
    detail,
    seq: nextSequence(),
    at: new Date(args.now()).toISOString(),
  })
  return undefined
}
