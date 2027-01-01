import {
  type AgentWorkspaceBranching,
  workspaceCheckpointResultMatchesRequest,
} from '@tangle-network/agent-interface'
import { deadlineSignal, runAbortable } from './abortable'
import { errorText } from './error-message'
import type { OwnerState } from './retained-owner-state'
import type { SpawnEvent } from './types'
import { workspaceCheckpointAbsentAfterMs } from './workspace-checkpoint'

export type CheckpointEvent = Extract<SpawnEvent, { kind: 'workspace-checkpoint' }>

type CheckpointRequestEvent = Extract<SpawnEvent, { kind: 'workspace-checkpoint-requested' }>

/** Reconstruct authority for this source only; a replacement cannot own its snapshots. */
export async function checkpointHandle(
  state: OwnerState,
  sourceEnvironmentId: string,
  signal: AbortSignal,
): Promise<AgentWorkspaceBranching | undefined> {
  const cached = state.checkpointHandles?.get(sourceEnvironmentId)
  if (cached !== undefined) return cached
  const provider = state.provider
  if (provider === undefined) return undefined
  try {
    const branching = await runAbortable(
      async () => {
        if (provider.workspaceBranching) {
          return (
            (await provider.workspaceBranching.forEnvironment(sourceEnvironmentId, { signal })) ??
            undefined
          )
        }
        const source = await provider.get?.(sourceEnvironmentId)
        return source?.id === sourceEnvironmentId && source.provider === provider.name
          ? source.workspaceBranching
          : undefined
      },
      signal,
      'retained owner checkpoint handle lookup timed out',
    )
    if (branching !== undefined) {
      state.checkpointHandles ??= new Map()
      state.checkpointHandles.set(sourceEnvironmentId, branching)
    }
    return branching
  } catch {
    return undefined
  }
}

/** A checkpoint request whose outcome a lookup could not establish, and what the lookup said. */
interface UnresolvedCheckpointRequest {
  readonly event: CheckpointRequestEvent
  readonly reason: string
  /** The provider knows of no such checkpoint, and from this time (epoch ms) on that proves that
   *  none was made. `Infinity` when a request has no time limit. */
  readonly absentAt?: number
  /** What a lookup that failed threw. */
  readonly cause?: unknown
}

/**
 * An aborted observation cannot prove that the provider never created a snapshot, so a request
 * whose lookup does not find it keeps its source. A `not_found` older than
 * {@link workspaceCheckpointAbsentAfterMs} never created one, and neither did one that the provider
 * refused at its snapshot limit: `events` holds that refusal. A parent abort starts no lookup.
 */
export async function reconcileCheckpointRequests(
  state: OwnerState,
  events: SpawnEvent[],
  parent?: AbortSignal,
): Promise<UnresolvedCheckpointRequest[]> {
  const operationKey = (operation: { idempotencyKey: string; requestDigest: string }): string =>
    JSON.stringify([operation.idempotencyKey, operation.requestDigest])
  const resolved = new Set(
    events.flatMap((event) =>
      event.kind === 'workspace-checkpoint' &&
      event.id === state.args.nodeId &&
      event.provider === state.provider?.name
        ? [operationKey(event.checkpoint)]
        : [],
    ),
  )
  const pending = events.filter(
    (event): event is CheckpointRequestEvent =>
      event.kind === 'workspace-checkpoint-requested' &&
      event.id === state.args.nodeId &&
      event.provider === state.provider?.name &&
      !resolved.has(operationKey(event.request)),
  )
  const unconfirmed: UnresolvedCheckpointRequest[] = []
  for (const event of pending) {
    if (parent?.aborted) {
      unconfirmed.push({ event, reason: 'cancelled before checkpoint lookup' })
      continue
    }
    const signal = deadlineSignal(parent, 30_000)
    try {
      const branching = await checkpointHandle(state, event.environmentId, signal)
      if (branching === undefined) throw new Error('source-scoped checkpoint handle unavailable')
      const result = await runAbortable(
        () =>
          branching.lookupCheckpoint(
            {
              idempotencyKey: event.request.idempotencyKey,
              requestDigest: event.request.requestDigest,
            },
            { signal },
          ),
        signal,
        'retained owner checkpoint lookup timed out',
      )
      if (result.status === 'not_found') {
        const absentAt = Date.parse(event.at) + workspaceCheckpointAbsentAfterMs()
        if (state.args.now() >= absentAt || refusedAtSnapshotLimit(events, event)) continue
        unconfirmed.push({
          event,
          reason: 'lookup not_found while the request may be in flight',
          ...(Number.isNaN(absentAt) ? {} : { absentAt }),
        })
        continue
      }
      if (result.status !== 'found') {
        unconfirmed.push({
          event,
          reason: `lookup ${result.status}${'message' in result && result.message ? `: ${result.message}` : ''}`,
        })
        continue
      }
      if (!workspaceCheckpointResultMatchesRequest(event.request, result)) {
        unconfirmed.push({ event, reason: 'lookup found a checkpoint for another request' })
        continue
      }
      const recovered: CheckpointEvent = {
        kind: 'workspace-checkpoint',
        id: event.id,
        provider: event.provider,
        environmentId: event.environmentId,
        checkpoint: result.checkpoint,
        ...(event.marker === undefined ? {} : { marker: event.marker }),
        seq: state.nextSequence(),
        at: event.at,
      }
      await state.args.journal.appendEvent(state.args.rootId, recovered)
      events.push(recovered)
    } catch (error) {
      unconfirmed.push({
        event,
        reason: `lookup failed: ${errorText(error instanceof Error ? error.message : error)}`,
        cause: error,
      })
    }
  }
  return unconfirmed
}

/**
 * Whether the provider refused this request at its snapshot limit, so that a lookup that finds no
 * checkpoint needs no more time to prove that none was made. Every other refusal can be a lost answer: the
 * contract has one status, `unknown`, for both, and agent-provider-tangle puts the provider's own
 * words into its message.
 */
function refusedAtSnapshotLimit(
  events: readonly SpawnEvent[],
  { request }: CheckpointRequestEvent,
): boolean {
  return events.some(
    (row) =>
      row.kind === 'workspace-checkpoint-refused' &&
      row.idempotencyKey === request.idempotencyKey &&
      /snapshot limit/i.test(row.message),
  )
}

export function pendingCheckpoints(
  events: readonly SpawnEvent[],
  state: OwnerState,
): CheckpointEvent[] {
  const confirmed = new Set(
    events.flatMap((event) =>
      event.kind === 'workspace-checkpoint-cleanup' &&
      event.id === state.args.nodeId &&
      event.provider === state.provider?.name &&
      event.confirmed
        ? [JSON.stringify([event.environmentId, event.checkpointId])]
        : [],
    ),
  )
  return events.filter(
    (event): event is CheckpointEvent =>
      event.kind === 'workspace-checkpoint' &&
      event.id === state.args.nodeId &&
      event.provider === state.provider?.name &&
      !confirmed.has(JSON.stringify([event.environmentId, event.checkpoint.checkpointId])),
  )
}
