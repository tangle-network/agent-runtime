import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { ValidationError } from '../../errors'
import { unprovenCloseOf } from '../environment-close-answer'
import { environmentLookupDeadline } from '../retained-interactive-lifecycle'
import type { RetainedRunEnvironmentAdmission } from '../retained-run-types'
import { sleep } from '../util'
import { runAbortable } from './abortable'
import type { RetainedResumeSettings } from './contracts/supervisor-port'
import {
  type BoundaryAttempt,
  boundaryAttempt,
  boundaryAttemptLine,
  errMessage,
} from './error-message'
import { SeatCheckpointProofError } from './retained-executor'
import { byTakenAt, deleteSentCheckpointIds } from './retained-owner-checkpoint-capture'
import type { CheckpointEvent } from './retained-owner-checkpoint-requests'
import { unusableEnvironmentIds } from './retained-owner-evidence'
import { owners, scopeOwnerLiabilities } from './retained-owner-state'
import type { Scope, SpawnEvent } from './types'

export function restoreBefore(
  owned: readonly SpawnEvent[],
  inputIndex: number,
  /** Only the provider that took a checkpoint can restore it. */
  provider: string | undefined,
): CheckpointEvent | undefined {
  const unusable = unusableEnvironmentIds(owned)
  // Rotation and release delete superseded checkpoints; restore from the newest one whose delete
  // was never sent, since a sent one may be gone even when its delete went unconfirmed.
  const deleted = deleteSentCheckpointIds(owned)
  return byTakenAt(
    owned
      .slice(0, inputIndex < 0 ? owned.length : inputIndex)
      .filter(
        (event): event is CheckpointEvent =>
          event.kind === 'workspace-checkpoint' &&
          event.provider === provider &&
          unusable.has(event.environmentId) &&
          !deleted.has(event.checkpoint.checkpointId),
      ),
  ).at(-1)
}

export async function ownerProviderCapabilities(provider: AgentEnvironmentProvider | undefined) {
  try {
    return await provider?.capabilities()
  } catch {
    return undefined
  }
}

async function restoreCapable(provider: AgentEnvironmentProvider | undefined): Promise<boolean> {
  return (await ownerProviderCapabilities(provider))?.create?.workspaceCheckpoint === true
}

/** The verified checkpoint the next new environment starts from, if any. */
export async function scopeRetainedOwnerRestorePoint(scope: Scope<unknown>): Promise<
  | {
      readonly checkpointId: string
      readonly takenAt: string
      readonly sourceEnvironmentId: string
    }
  | undefined
> {
  const state = owners.get(scope)
  if (state === undefined || !(await restoreCapable(state.provider))) return undefined
  const owned = await loadNodeEvents(state.args.journal, state.args.rootId, state.args.nodeId)
  const latest = restoreBefore(owned, -1, state.provider?.name)
  return latest === undefined
    ? undefined
    : {
        checkpointId: latest.checkpoint.checkpointId,
        takenAt: latest.at,
        sourceEnvironmentId: latest.checkpoint.source.environmentId,
      }
}

export function continuedEnvironment(
  owned: readonly SpawnEvent[],
): { readonly admission: RetainedRunEnvironmentAdmission; readonly inFlight: boolean } | undefined {
  const latestInput = [...owned].reverse().find((event) => event.kind === 'execution-input')
  if (latestInput === undefined) return undefined
  const attempt = owned.slice(owned.indexOf(latestInput))
  const admission = [...owned]
    .reverse()
    .flatMap((event) =>
      event.kind === 'execution-admitted' && event.admission.phase === 'environment'
        ? [event.admission]
        : [],
    )[0]
  if (admission === undefined) return undefined
  return { admission, inFlight: !attempt.some((event) => event.kind === 'execution-result') }
}

/** The shortest wait between two lookups of a released box, unless a press sets another. A
 *  Retry-After of 0 would otherwise ask the shared production Sandbox API in a loop. */
export const RESUME_MIN_RETRY_WAIT_MS = 1_000

/** The wait before asking again, or undefined when this refusal ends the confirmation: only a 503
 *  that named a wait is retried, and only while the next attempt still starts inside the budget
 *  (`SupervisorOpts.retainedResume`; with none set, the host's Retry-After is honoured until the
 *  run's own deadline). A host that is booting answers 503 with Retry-After (eu1
 *  production-host-agent-08, 2026-12-02 18:30Z: "booting; memory committed", Retry-After 30);
 *  abandoning on the first answer lost a box only that host could resume. */
export function resumeRetryWaitMs(
  answered: BoundaryAttempt,
  spentMs: number,
  settings: RetainedResumeSettings = {},
): number | undefined {
  if (answered.status !== 503 || answered.retryAfterMs === undefined) return undefined
  const waitMs = Math.min(
    Math.max(answered.retryAfterMs, settings.minRetryWaitMs ?? RESUME_MIN_RETRY_WAIT_MS),
    settings.maxRetryAfterMs ?? Number.POSITIVE_INFINITY,
  )
  return spentMs + waitMs > (settings.retryBudgetMs ?? Number.POSITIVE_INFINITY)
    ? undefined
    : waitMs
}

/** What the owner's next invocation continues, read before it starts. */
type RetainedOwnerEnvironmentState =
  | { readonly state: 'none' }
  | { readonly state: 'live'; readonly environmentId: string; readonly inFlight: boolean }
  | { readonly state: 'lost'; readonly environmentId: string; readonly checkpointId?: string }
  /** The provider could not say. Nothing is concluded and nothing is journaled. */
  | { readonly state: 'unknown'; readonly environmentId: string }

/** Whether a release of the environment began and no turn was dispatched there since. An admission
 * before the dispatch proves nothing: the provider can still refuse that turn. */
function releaseUnderWay(owned: readonly SpawnEvent[], environmentId: string): boolean {
  let began = false
  for (const event of owned) {
    if (event.kind === 'environment-teardown' && event.environmentId === environmentId)
      began ||= !event.destroyed
    else if (
      event.kind === 'execution-admitted' &&
      event.admission.phase === 'dispatched' &&
      event.admission.controlRef.environmentId === environmentId
    )
      began = false
  }
  return began
}

/**
 * Observe exact environment loss before replacing its invocation; preserve uncertain work.
 *
 * An environment whose release Runtime already receipted unconfirmed (`environment-teardown`,
 * `destroyed: false`) is continued only while the provider confirms it running: a reopened run
 * continued in such a box and the Sandbox refused every attempt (real-work-benchmark-20261127a:
 * HTTP 501 "Native seat continuation requires the running retained environment";
 * claim-cycle-count-gcd-20261117a: HTTP 503 "Exact resume admission cleanup remains
 * unconfirmed" 58 times in 31 minutes). `running` asks the same of any environment, for a seat
 * change that would checkpoint it. Such an environment is retired, never retried: the next
 * invocation starts in a new one, restored from the newest checkpoint, without the conversation.
 * A turn the provider accepted there after the receipt ends this: the release did not take it.
 * `released` asks the provider only about an environment whose release began, for a restarted
 * run whose own recovery reconciles any other; that other reads `unknown`.
 */
export async function reconcileScopeRetainedOwnerEnvironment(
  scope: Scope<unknown>,
  need: 'continue' | 'running' | 'released' | 'seat-reset' = 'continue',
): Promise<RetainedOwnerEnvironmentState> {
  const state = owners.get(scope)
  if (!state?.provider) return { state: 'none' }
  const { provider, args } = state
  const owned = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const continued = continuedEnvironment(owned)
  if (continued === undefined) return { state: 'none' }
  const environmentId = continued.admission.environmentId
  const seatReset = need === 'seat-reset'
  const refuse = (
    code: 'retained_execution_unconfirmed' | 'retained_allocation_unconfirmed',
    detail: string,
  ): never => {
    throw Object.assign(
      new Error(`Cannot resume the quota-paused seat on ${environmentId}: ${detail}`),
      {
        failure: { kind: 'caller', code },
      },
    )
  }
  const lost = async (): Promise<RetainedOwnerEnvironmentState> => {
    if (seatReset) {
      const entries = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
      const point = restoreBefore(entries, -1, provider.name)
      if (
        !point ||
        point.environmentId !== environmentId ||
        !point.marker ||
        !(await restoreCapable(provider))
      )
        throw new SeatCheckpointProofError(
          `a restorable checkpoint with a verification marker from source ${environmentId} is required`,
        )
      if (
        entries
          .slice(entries.indexOf(point) + 1)
          .some(
            (event) =>
              event.kind === 'execution-result' ||
              (event.kind === 'execution-admitted' && event.admission.phase === 'dispatched'),
          )
      )
        throw new SeatCheckpointProofError(
          `checkpoint ${point.checkpoint.checkpointId} from ${environmentId} predates later execution; reconcile its effects before replacement`,
        )
      return { state: 'lost', environmentId, checkpointId: point.checkpoint.checkpointId }
    }
    return { state: 'lost', environmentId }
  }
  if (seatReset && scopeOwnerLiabilities(scope, owned).invocationUnsettled)
    refuse(
      'retained_execution_unconfirmed',
      'reconcile the exact admitted execution before replacing or reusing its allocation',
    )
  const unusable = unusableEnvironmentIds(owned).has(environmentId)
  if (
    unusable &&
    (!seatReset ||
      owned.some(
        (event) =>
          (event.kind === 'environment-terminal' ||
            (event.kind === 'environment-teardown' && event.destroyed)) &&
          event.environmentId === environmentId,
      ))
  )
    return lost()
  const unknown = (): RetainedOwnerEnvironmentState => {
    if (seatReset)
      refuse(
        'retained_allocation_unconfirmed',
        'the provider must confirm the exact allocation and its status before dispatch',
      )
    return { state: 'unknown', environmentId }
  }
  const released = releaseUnderWay(owned, environmentId)
  // Another provider knows nothing of this environment: its `null` would read as a loss.
  if (
    !provider.get ||
    continued.admission.provider !== provider.name ||
    (need === 'released' && !released)
  )
    return unknown()
  let environment: Awaited<ReturnType<NonNullable<AgentEnvironmentProvider['get']>>>
  let terminalStatus: 'failed' | 'expired' | undefined
  let status: string | undefined
  const attempts: BoundaryAttempt[] = []
  const firstAt = Date.now()
  for (let attempt = 1; ; attempt += 1) {
    const startedAt = Date.now()
    try {
      environment = await runAbortable(
        // One request per attempt: the SDK's own 503 retry would surface only its last answer and
        // hide the Retry-After this loop paces by.
        () => provider.get!(environmentId, { retry: { attempts: 1 } }),
        AbortSignal.any([scope.signal, environmentLookupDeadline()]),
        'retained owner environment check timed out',
      )
      if (environment !== null) {
        const found = environment
        if (found.id !== environmentId || found.provider !== provider.name) return unknown()
        status = await runAbortable(
          () => found.status(),
          AbortSignal.any([scope.signal, environmentLookupDeadline()]),
          'retained owner environment status timed out',
        )
        if (status === 'failed' || status === 'expired') terminalStatus = status
      }
      break
    } catch (error) {
      scope.signal.throwIfAborted()
      // A provider that cannot answer for a box whose release began has not confirmed it running.
      if (!released || seatReset) return unknown()
      const answered = boundaryAttempt(attempt, 'refused', Date.now() - startedAt, error)
      attempts.push(answered)
      const waitMs = resumeRetryWaitMs(answered, Date.now() - firstAt, args.retainedResume)
      if (waitMs === undefined) {
        // Every answer is named, so a retirement after one refusal still says what the host said.
        const tried = ` (${attempts.map(boundaryAttemptLine).join('; ')})`
        return retireOwnerEnvironment(
          scope,
          environmentId,
          `the provider could not confirm it running: ${errMessage(error).slice(0, 300)}${tried}`,
        )
      }
      await sleep(waitMs, scope.signal)
    }
  }
  if (environment !== null && terminalStatus === undefined) {
    if (seatReset) {
      if (status === 'running' && !unusable)
        return { state: 'live', environmentId, inFlight: continued.inFlight }
      if (status !== 'stopped') return unknown()
      if (!unusable)
        await retireOwnerEnvironment(scope, environmentId, 'the provider reports it stopped')
      return lost()
    }
    if (status !== 'running' && (released || need === 'running'))
      return retireOwnerEnvironment(scope, environmentId, `the provider reports it ${status}`)
    return { state: 'live', environmentId, inFlight: continued.inFlight }
  }
  scope.signal.throwIfAborted()
  const unproven = unprovenCloseOf({ provider: provider.name, id: environmentId })
  if (terminalStatus === undefined && unproven !== undefined) {
    // It cannot be continued, and its agent may still work: no lookup proves that one gone.
    if (!unusable) await retireOwnerEnvironment(scope, environmentId, unproven)
    return lost()
  }
  await args.journal.appendEvent(
    args.rootId,
    terminalStatus === undefined
      ? {
          kind: 'environment-teardown',
          id: args.nodeId,
          provider: provider.name,
          environmentId,
          destroyed: true,
          detail:
            'lost: the provider no longer holds this environment, so the next invocation starts in a new one',
          seq: state.nextSequence(),
          at: new Date(args.now()).toISOString(),
        }
      : {
          kind: 'environment-terminal',
          id: args.nodeId,
          provider: provider.name,
          environmentId,
          status: terminalStatus,
          seq: state.nextSequence(),
          at: new Date(args.now()).toISOString(),
        },
  )
  return lost()
}

/** Journal that Runtime will not continue in `environmentId`; its destroy is still owed. */
async function retireOwnerEnvironment(
  scope: Scope<unknown>,
  environmentId: string,
  why: string,
): Promise<RetainedOwnerEnvironmentState> {
  const { provider, args, nextSequence } = owners.get(scope)!
  scope.signal.throwIfAborted()
  await args.journal.appendEvent(args.rootId, {
    kind: 'environment-teardown',
    id: args.nodeId,
    provider: provider!.name,
    environmentId,
    destroyed: false,
    retired: true,
    detail: `retired, not running: ${why}. The next invocation starts in a new environment and a new harness session, so the conversation context is not carried`,
    seq: nextSequence(),
    at: new Date(args.now()).toISOString(),
  })
  return { state: 'lost', environmentId }
}

/** A fresh unsigned listener rekeys only after exact prior execution is terminal. */
export async function assertRetainedOwnerCoordinationRekey(scope: Scope<unknown>): Promise<void> {
  const state = owners.get(scope)
  const admission = state?.admissions.find((record) => record.phase === 'environment')
  if (!state || admission?.phase !== 'environment') return
  const { environmentId: id, sessionId, provider: name } = admission
  const signal = AbortSignal.any([scope.signal, environmentLookupDeadline()])
  await runAbortable(
    async () => {
      const environment = await state.provider?.get?.(id, { signal })
      if (environment === null) return
      if (!environment || environment.id !== id || environment.provider !== name)
        throw new ValidationError('retained coordination ownership cannot be established')
      const dispatched = state.admissions.find((record) => record.phase === 'dispatched')
      if (dispatched?.phase !== 'dispatched')
        throw new ValidationError('retained coordination lacks exact dispatch authority')
      const session = environment.session?.(sessionId, {
        signal,
        controlRef: dispatched.controlRef,
      })
      const status = await session?.status({ signal })
      if (status !== 'completed' && status !== 'failed' && status !== 'cancelled')
        throw new ValidationError('active retained coordination needs a durable signer')
    },
    signal,
    'retained coordination reconciliation timed out',
  )
}
