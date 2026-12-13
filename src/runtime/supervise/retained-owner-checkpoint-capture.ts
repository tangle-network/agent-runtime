import {
  type AgentWorkspaceBranching,
  workspaceCleanupAcknowledgementBoundTo,
  workspaceCleanupAcknowledgementMatches,
  workspaceCleanupRequestDigest,
} from '@tangle-network/agent-interface'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { deadlineSignal, runAbortable } from './abortable'
import { errMessage, errorText } from './error-message'
import { type CheckpointEvent, checkpointHandle } from './retained-owner-checkpoint-requests'
import type { OwnerState } from './retained-owner-state'
import type { SpawnEvent } from './types'

type CheckpointCleanupEvent = Extract<SpawnEvent, { kind: 'workspace-checkpoint-cleanup' }>
interface CheckpointCleanupFailure {
  readonly event: CheckpointEvent
  readonly reason: string
  readonly generationUnconfirmed?: true
}

type ForkTeardownEvent = Extract<SpawnEvent, { kind: 'workspace-checkpoint-fork-teardown' }>

/** The two cleanups that never reached the provider, so the checkpoint is as it was. */
const CLEANUP_CANCELLED = 'cancelled before checkpoint cleanup'
const CLEANUP_UNREACHABLE = 'source-scoped checkpoint handle unavailable'

/**
 * Checkpoints oldest first by when each was asked for. Journal order is not age: a request lookup
 * journals a checkpoint it recovers after any taken since, so the newest is the last of these.
 */
export function byTakenAt<T extends { readonly at: string }>(events: readonly T[]): T[] {
  const taken = (at: string) => {
    const time = Date.parse(at)
    return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY
  }
  return events
    .map((event, index) => ({ event, index, at: taken(event.at) }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at - b.at))
    .map(({ event }) => event)
}

/**
 * The checkpoints whose delete reached the provider, confirmed or not. None is a restore source: a
 * provider can remove a checkpoint and still not confirm it (Sandbox answers a 200 it cannot
 * attest as `unknown`), and a create from a removed checkpoint is refused. On
 * real-work-benchmark-20261129b a reopen created from one and was refused with HTTP 404 "Snapshot
 * not found". Pass one node's events: checkpoint ids are the provider's, not the node's.
 */
export function deleteSentCheckpointIds(events: readonly SpawnEvent[]): ReadonlySet<string> {
  return new Set(
    events.flatMap((event) =>
      event.kind === 'workspace-checkpoint-cleanup' &&
      (event.confirmed ||
        (event.refused !== CLEANUP_CANCELLED && event.refused !== CLEANUP_UNREACHABLE))
        ? [event.checkpointId]
        : [],
    ),
  )
}

/**
 * Delete restore-point checkpoints. A checkpoint is a restore point for a live owner, never
 * evidence: the turn's workspace capture and native session export are the evidence, and the
 * release keeps a source whose evidence is incomplete. An aborted parent starts no provider call.
 */
export async function cleanCheckpoints(
  state: OwnerState,
  branching: AgentWorkspaceBranching | undefined,
  checkpoints: readonly CheckpointEvent[],
  parent?: AbortSignal,
): Promise<readonly CheckpointCleanupFailure[]> {
  const unconfirmed: CheckpointCleanupFailure[] = []
  for (const event of checkpoints) {
    const material = {
      kind: 'checkpoint' as const,
      targetId: event.checkpoint.checkpointId,
      provider: event.checkpoint.provider,
    }
    const request = {
      ...material,
      operationId: `${event.checkpoint.idempotencyKey}:delete`,
      requestDigest: workspaceCleanupRequestDigest(material),
    }
    let confirmed = false
    let reason: string | undefined
    let refusal: CheckpointCleanupEvent['refusal']
    let generationUnconfirmed = false
    const signal = deadlineSignal(parent, 30_000)
    try {
      if (parent?.aborted) reason = CLEANUP_CANCELLED
      else if (branching === undefined) throw new Error(CLEANUP_UNREACHABLE)
      else {
        const acknowledgement = await runAbortable(
          () => branching.deleteCheckpoint(request, { signal, onRetained: 'return' }),
          signal,
          'retained owner checkpoint cleanup timed out',
        )
        if (!workspaceCleanupAcknowledgementBoundTo(request, acknowledgement)) {
          reason = 'provider acknowledgement did not match the checkpoint cleanup request'
        } else if (
          acknowledgement.status === 'deleted' ||
          acknowledgement.status === 'already_absent'
        ) {
          confirmed = true
        } else {
          const {
            status,
            retryable,
            reason: providerReason,
            providerCode,
            httpStatus,
          } = acknowledgement
          refusal = {
            status,
            ...(retryable === undefined ? {} : { retryable }),
            ...(providerReason === undefined ? {} : { reason: providerReason }),
            ...(providerCode === undefined ? {} : { providerCode }),
            ...(httpStatus === undefined ? {} : { httpStatus }),
          }
          generationUnconfirmed =
            status === 'retained' &&
            httpStatus === 409 &&
            providerCode === 'RESUME_SNAPSHOT_RETAINED' &&
            (providerReason === 'resume_generation_unconfirmed' ||
              providerReason === 'snapshot_delete_in_flight')
          const detail = acknowledgement.message && errorText(acknowledgement.message)
          reason = [
            `provider acknowledged '${status}'`,
            providerReason,
            generationUnconfirmed
              ? providerReason === 'snapshot_delete_in_flight'
                ? 'wait for the in-flight snapshot delete to finish before retrying cleanup'
                : 'wait for platform confirmation of the source resume generation before retrying cleanup'
              : undefined,
            detail,
          ]
            .filter(Boolean)
            .join(': ')
            .slice(0, 1_000)
        }
      }
    } catch (error) {
      // The journal and settle result retain the unresolved resource, with its reason (#1594).
      reason = errMessage(error).slice(0, 1_000)
    }
    if (!confirmed)
      unconfirmed.push({
        event,
        reason: reason ?? 'delete was not confirmed',
        ...(generationUnconfirmed ? { generationUnconfirmed: true } : {}),
      })
    await state.args.journal.appendEvent(state.args.rootId, {
      kind: 'workspace-checkpoint-cleanup',
      id: state.args.nodeId,
      provider: event.provider,
      environmentId: event.environmentId,
      checkpointId: event.checkpoint.checkpointId,
      confirmed,
      ...(refusal === undefined ? {} : { refusal }),
      ...(reason === undefined ? {} : { refused: reason.slice(0, 1_000) }),
      seq: state.nextSequence(),
      at: new Date(state.args.now()).toISOString(),
    })
    // The provider declined deletion while it reconciles the source's resume generation.
    // Leave the unattempted checkpoints pending for a later cleanup of this source.
    if (generationUnconfirmed) break
  }
  return unconfirmed
}

/** Destroy a capture's fork and journal whether the provider confirmed it. */
async function destroyCaptureFork(
  state: OwnerState,
  branching: AgentWorkspaceBranching,
  target: Pick<ForkTeardownEvent, 'provider' | 'environmentId' | 'checkpointId' | 'fork'>,
  parent?: AbortSignal,
): Promise<boolean> {
  const material = {
    kind: 'fork' as const,
    targetId: target.fork.environmentId,
    provider: target.provider,
  }
  const request = {
    ...material,
    operationId: `${target.fork.idempotencyKey}:destroy`,
    requestDigest: workspaceCleanupRequestDigest(material),
  }
  let destroyed = false
  try {
    const signal = deadlineSignal(parent, 30_000)
    const acknowledgement = await runAbortable(
      () => branching.destroyFork(request, { signal }),
      signal,
      'checkpoint capture fork cleanup timed out',
    )
    destroyed =
      workspaceCleanupAcknowledgementMatches(request, acknowledgement) &&
      (acknowledgement.status === 'deleted' || acknowledgement.status === 'already_absent')
  } catch {
    // Journaled unconfirmed below; the release asks again.
  }
  await state.args.journal.appendEvent(state.args.rootId, {
    kind: 'workspace-checkpoint-fork-teardown',
    id: state.args.nodeId,
    ...target,
    destroyed,
    seq: state.nextSequence(),
    at: new Date(state.args.now()).toISOString(),
  })
  return destroyed
}

/** Destroy capture forks the journal does not show destroyed. An aborted parent starts no further fork call. Returns forks still unconfirmed. */
export async function settleCaptureForks(
  state: OwnerState,
  parent?: AbortSignal,
): Promise<string[]> {
  const { args } = state
  const providerName = state.provider?.name
  const events = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const named = (key: string): string | undefined => {
    for (const event of events) {
      if (
        (event.kind === 'workspace-checkpoint-capture' ||
          event.kind === 'workspace-checkpoint-fork-teardown') &&
        event.fork.idempotencyKey === key
      )
        return event.fork.environmentId
    }
    return undefined
  }
  const destroyed = new Set(
    events.flatMap((event) =>
      event.kind === 'workspace-checkpoint-fork-teardown' && event.destroyed
        ? [event.fork.idempotencyKey]
        : [],
    ),
  )
  const unresolved: string[] = []
  for (const request of events) {
    if (request.kind !== 'workspace-checkpoint-fork-requested' || request.provider !== providerName)
      continue
    if (destroyed.has(request.idempotencyKey)) continue
    if (parent?.aborted) {
      unresolved.push(named(request.idempotencyKey) ?? request.idempotencyKey)
      continue
    }
    const signal = deadlineSignal(parent, 30_000)
    const branching = await checkpointHandle(state, request.environmentId, signal)
    let forkEnvironmentId = named(request.idempotencyKey)
    if (forkEnvironmentId === undefined && branching !== undefined) {
      try {
        const found = await runAbortable(
          () =>
            branching.lookupFork(
              { idempotencyKey: request.idempotencyKey, requestDigest: request.requestDigest },
              { signal },
            ),
          signal,
          'checkpoint capture fork lookup timed out',
        )
        // No fork was ever created for this request: nothing to destroy.
        if (found.status === 'not_found') continue
        if (found.status === 'found') forkEnvironmentId = found.environment.environmentId
      } catch {
        // Unresolved below.
      }
    }
    if (
      forkEnvironmentId === undefined ||
      branching === undefined ||
      !(await destroyCaptureFork(
        state,
        branching,
        {
          provider: request.provider,
          environmentId: request.environmentId,
          checkpointId: request.checkpointId,
          fork: { idempotencyKey: request.idempotencyKey, environmentId: forkEnvironmentId },
        },
        parent,
      ))
    )
      unresolved.push(forkEnvironmentId ?? request.idempotencyKey)
  }
  return unresolved
}
