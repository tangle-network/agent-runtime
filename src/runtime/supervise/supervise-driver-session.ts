import { ValidationError } from '../../errors'
import { resolveAgentEnvironmentProvider } from '../environment-provider/provider-registry'
import { bridgeWorkerHandInCheck } from './bridge-transport'
import { ContextTransitionRefusedError } from './context-overflow'
import { recordedFailure } from './driver-attempt-evidence'
import { harnessTurnFailure } from './driver-execution-attempt'
import { machineBoundDrives } from './machine-wait'
import {
  claimManagedWorkerCredential,
  loseManagedWorkerContinuity,
  type ManagedWorkerReview,
  managedReviewTask,
} from './managed-worker-review'
import {
  committedTranscriptDigest,
  ManagerDriveSession,
  type ManagerSeatSelection,
  restoreAcceptedOwnerTurn,
} from './manager-drive-session'
import {
  attestRuntimeOwnedScopeOwner,
  runtimeOwnedExecutorMaterialization,
} from './materialization'
import { type ReentryContinuity, UNPROVEN_CONTINUITY } from './reentry'
import { WorkerHandInUnavailableError } from './retained-executor'
import {
  bindScopeRetainedOwnerEnvironmentId,
  bindScopeRetainedOwnerProvider,
  prepareScopeRetainedOwnerTask,
  reconcileScopeRetainedOwnerEnvironment,
  scopeRetainedOwnerContext,
  scopeRetainedOwnerRestorePoint,
  scopeRetainedOwnerResult,
  scopeRetainedOwnerTurnEnded,
} from './retained-scope-owner'
import type { RootStreamSink } from './root-stream'
import { abortedByStorageFailure } from './run-persistence'
import type { ExecutorConfig } from './runtime'
import { reportScopeOwnerMachine } from './scope-owner-materialization'
import { executionSeatStages } from './seat-chain'
import { executeDriverAttempt } from './supervise-driver-attempt'
import type { DriveHarness } from './supervisor-agent'
import type { Executor, ExecutorResult, Scope } from './types'

type DriveArgs = Parameters<DriveHarness>[0]

export function driveHarnessFromBackend(
  backend: ExecutorConfig,
  executionId: string,
  now: () => number = Date.now,
  maxTurns?: number,
  rootStream?: RootStreamSink,
  seatSelection?: ManagerSeatSelection,
  /** The settlement may keep this manager's environment for a later process to continue. */
  environmentOutlivesDrive = false,
  review?: ManagedWorkerReview,
): DriveHarness {
  if (maxTurns !== undefined && maxTurns < 0) {
    throw new ValidationError(
      'driveHarnessFromBackend: maxTurns must be >= 0 (0 lifts the turn cap; bounds become the conserved pool + deadline + abort)',
    )
  }
  const turnCap = maxTurns ?? 0
  // A bridge keys both its native session and its workspace by this binding. Provider invocation
  // IDs still name the new assignment; its retained owner supplies the exact predecessor.
  const manager = new ManagerDriveSession(
    backend,
    backend.backend === 'bridge' && review ? review.sessionOwnerId : executionId,
  )
  const { state } = manager
  const credentialOwner = Symbol('manager-round')
  let firstReviewTurn = review?.previousWorkerId !== undefined
  let scopeSignal: AbortSignal | undefined
  const drive: DriveHarness = async (args) => {
    const { scope } = args
    if (review?.previousWorkerId && review.binding.continuityLost)
      throw new WorkerHandInUnavailableError('the managed worker lost its original seat or session')
    scopeSignal = scope.signal
    const priorCommittedArtifact = state.managerArtifact
    state.managerArtifact = undefined
    manager.keepTranscript(state.lastExecutor?.harnessTranscript?.())
    state.lastExecutor = undefined
    manager.switchedProviderCheckpointAt = undefined
    // A seat pause retires the box of the backend bound before it.
    const bound = await bindDriveRetainedOwner(manager, args)
    // A restarted or reopened run first retires an environment whose release began and that no
    // longer runs, so neither its next seat nor its next invocation is sent back there.
    if (bound !== undefined && args.reentry?.reason.reason === 'run-reentered')
      await reconcileScopeRetainedOwnerEnvironment(scope, 'released')
    await manager.selectSeat(args, seatSelection, executionId, now, review)
    const retainedOwner = await bindDriveRetainedOwner(manager, args)
    const driveTask =
      args.reentry === undefined
        ? args.task
        : await reentryDriveTask(
            manager,
            args,
            args.reentry,
            retainedOwner !== undefined,
            priorCommittedArtifact,
          )
    // A recovered native invocation reads its exact sealed input, including any round notice.
    // The manager's public assignment and its completion check continue to see args.task.
    const nativeTask = firstReviewTurn ? managedReviewTask(driveTask) : driveTask
    const originalTask = retainedOwner
      ? await prepareScopeRetainedOwnerTask(
          scope,
          nativeTask,
          args.session ?? 'native',
          state.boundBackend.backend === 'provider' &&
            state.boundBackend.taskToTurn === undefined &&
            state.boundBackend.steering === undefined,
        )
      : nativeTask
    const acceptedOwner = retainedOwner ? await scopeRetainedOwnerResult(scope) : undefined
    if (acceptedOwner) {
      await restoreAcceptedOwnerTurn(scope)
      const replayedFailure = harnessTurnFailure(manager.ownerRuntime, acceptedOwner)
      if (replayedFailure !== undefined) throw recordedFailure(replayedFailure)
      state.managerArtifact = acceptedOwner
      firstReviewTurn = false
      reportScopeOwnerMachine(scope, { state: 'ready' })
      return
    }
    if (review && state.boundBackend.backend === 'provider')
      claimManagedWorkerCredential(review, state, credentialOwner)
    const bridge = state.boundBackend
    // A fresh re-entry runs a different native session. Its result cannot be handed back as
    // work from the original conversation, even if a later drive opens that conversation again.
    if (review && args.session === 'fresh' && args.reentry)
      loseManagedWorkerContinuity(review, 'the managed worker requested a fresh conversation')
    const verifyBridge =
      review &&
      !review.binding.continuityLost &&
      bridge.backend === 'bridge' &&
      bridge.sessionId &&
      args.authoredProfile.harness
        ? bridgeWorkerHandInCheck({
            seam: bridge,
            sessionId: bridge.sessionId,
            harness: args.authoredProfile.harness,
            prior: review.binding.bridge,
            previousWorkerId: review.previousWorkerId,
            onEvidence: review.bridgeTurnEvidence,
            onReviewable(handIn, verify) {
              review.binding.bridge = handIn
              review.verifyBridge = verify
            },
          })
        : undefined
    if (review) review.verifyBridge = undefined
    if (firstReviewTurn && bridge.backend === 'bridge' && !(verifyBridge && review?.binding.bridge))
      throw new WorkerHandInUnavailableError(
        'the managed bridge worker has no proven native hand-in',
      )
    await verifyBridge?.(scope.signal, 'start')
    await executeDriverAttempt({
      state,
      review,
      profile: args.profile,
      authoredProfile: args.authoredProfile,
      registeredProfile: args.registeredProfile,
      scope,
      coordinationMcpUrl: args.coordinationMcpUrl,
      coordinationMcpHeaders: args.coordinationMcpHeaders,
      coordinationCredentialExpiresAt: args.coordinationCredentialExpiresAt,
      coordinationCredentialSigned: args.coordinationCredentialSigned,
      coordinationBindCredential: args.coordinationBindCredential,
      peerMailUrl: args.peerMailUrl,
      resources: args.resources,
      stopSignal: args.stopSignal,
      coordinationTools: args.coordinationTools,
      session: args.session,
      reentry: args.reentry,
      onModelEvent: args.onModelEvent,
      retainedOwner,
      originalTask,
      ...(firstReviewTurn && {
        onNativeInput: () => {
          firstReviewTurn = false
        },
      }),
      activeSeat: manager.activeSeat,
      baseFactory: manager.baseFactory,
      executionId,
      now,
      turnCap,
      rootStream,
      keepTranscript: manager.keepTranscript,
      noteDriveProgress: manager.noteDriveProgress,
      drive,
    })
    await verifyBridge?.(scope.signal, 'finish')
  }
  if (backend.backend === 'provider') machineBoundDrives.add(drive)
  drive.resultArtifact = () => state.managerArtifact
  if (backend.backend === 'provider' && backend.outputFile !== undefined) {
    drive.withFileOutput = (submission, accept) => {
      const executor = state.activeExecutor
      if (!executor?.withFileOutput)
        return Promise.reject(
          new ValidationError('file submission has no active provider invocation'),
        )
      return executor.withFileOutput(submission, accept)
    }
  }
  drive.deliver = (message): boolean => {
    const deliver = state.activeExecutor?.deliver
    if (!deliver) return false
    return deliver.call(state.activeExecutor, message) !== false
  }
  drive.deliverReady = (): boolean => state.activeExecutor !== undefined
  drive.takesNotes = (): boolean => state.activeExecutor?.takesNotes?.() ?? false
  // The enclosing scope collects the trace after this drive clears its live executor.
  // Keep the current attempt's source available without making it a live delivery target.
  drive.traceSource = () => state.lastExecutor?.traceSource?.()
  drive.progress = () => manager.progress()
  if (
    state.boundBackend.backend === 'provider' ||
    (state.boundBackend.backend === 'bridge' && state.boundBackend.harnessTranscript)
  ) {
    drive.harnessTranscript = () => manager.harnessTranscript()
    drive.harnessTranscriptSettled = () =>
      state.lastExecutor?.harnessTranscriptSettled?.() ?? Promise.resolve()
  }
  drive.closeSeatSegment = async (reason) => {
    // A kept environment's proxy grant is pinned to this stored secret's id, and Sandbox drops a
    // grant whose source was deleted or created again. Deleting it here left a reopen in the kept
    // box with no coordination credential, so the next process updates it in place instead. A run
    // whose records stopped saving keeps every manager's box and turn for the process that resumes it.
    const keep =
      (reason === 'completed' && review?.coordinationReturnable === true) ||
      (environmentOutlivesDrive && reason !== 'paused') ||
      (scopeSignal !== undefined && abortedByStorageFailure(scopeSignal))
    const grants = state.coordinationSecrets?.values() ?? []
    const settleGrants =
      !keep && review?.releaseCredential
        ? [review.releaseCredential()]
        : [...grants].map((secret) => (keep ? secret.stop() : secret.release()))
    const results = await Promise.allSettled([manager.closeSeatSegment(reason), ...settleGrants])
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (failures.length) throw new AggregateError(failures, 'manager settlement cleanup failed')
  }
  return attestRuntimeOwnedScopeOwner(
    Object.assign(
      drive,
      seatSelection
        ? {
            seatChain: true as const,
            hasSeatPlan: (profile: DriveArgs['authoredProfile']) =>
              executionSeatStages(profile, seatSelection.useProfilePrimarySeat) !== undefined,
          }
        : {},
    ),
    manager.ownerRuntime,
  )
}

async function bindDriveRetainedOwner(
  manager: ManagerDriveSession,
  { scope }: DriveArgs,
): Promise<ReturnType<typeof scopeRetainedOwnerContext>> {
  const { state } = manager
  const retainedOwner =
    state.boundBackend.backend === 'provider' ? scopeRetainedOwnerContext(scope) : undefined
  if (retainedOwner && state.boundBackend.backend === 'provider') {
    bindScopeRetainedOwnerProvider(
      scope,
      resolveAgentEnvironmentProvider(state.boundBackend.provider, state.boundBackend.registry),
    )
    bindScopeRetainedOwnerEnvironmentId(scope, () => {
      if (state.activeExecutor === undefined) return undefined
      const execution = runtimeOwnedExecutorMaterialization(state.activeExecutor)?.execution
      return execution?.kind === 'environment' ? execution.id : undefined
    })
    await scopeRetainedOwnerTurnEnded(scope)
  }
  return retainedOwner
}

async function reentryDriveTask(
  manager: ManagerDriveSession,
  { scope, session }: DriveArgs,
  reentry: NonNullable<DriveArgs['reentry']>,
  retainedOwner: boolean,
  priorCommittedArtifact: ExecutorResult<unknown> | undefined,
): Promise<unknown> {
  const { activeSeat, switchedProviderCheckpointAt } = manager
  // Recovery reconciles its own invocation before proving continuation; only a lost environment
  // is known before it.
  const proven: ReentryContinuity =
    reentry.reason.reason === 'run-reentered'
      ? await recoveredContinuity(manager.state.boundBackend, scope, retainedOwner)
      : switchedProviderCheckpointAt === undefined
        ? await reentryContinuity(manager.state.boundBackend, scope, retainedOwner)
        : {
            session: 'new',
            environment: 'replaced',
            workspace: 'restored',
            checkpointAt: switchedProviderCheckpointAt,
          }
  // A context transition runs only in the environment its handoff verified: it never moves.
  const why = reentry.reason
  const transition = why.reason === 'driver-failure' ? why.contextTransition : undefined
  if (transition !== undefined && proven.environmentId !== transition.handoff.environmentId) {
    throw new ContextTransitionRefusedError(
      transition.overflow,
      `environment ${transition.handoff.environmentId} was not held when the new conversation was to start (${proven.environment})`,
    )
  }
  if (
    activeSeat?.nativeTurnGrant === true &&
    activeSeat.previous &&
    activeSeat.previous.seat !== activeSeat.seat &&
    activeSeat.previous.provider === activeSeat.stage.provider &&
    activeSeat.previous.harness === activeSeat.stage.harness &&
    (proven.session !== 'continued' || proven.environment !== 'same')
  ) {
    throw new ValidationError('same-provider seat continuation lost its native environment')
  }
  // Fresh re-entry keeps the proven workspace and starts a new native session.
  const continuity: ReentryContinuity =
    session === 'fresh' && proven.session === 'continued' ? { ...proven, session: 'new' } : proven
  reentry.onContinuity?.(continuity)
  // After the capture wait above: a wake names what settled while the turn was held.
  await reentry.refresh?.()
  const composed = reentry.compose(continuity)
  if (
    !activeSeat?.previous ||
    (activeSeat.previous.provider === activeSeat.stage.provider &&
      activeSeat.previous.harness === activeSeat.stage.harness)
  ) {
    return composed
  }
  return [
    String(composed),
    '',
    '## Harness handoff',
    '',
    'This is the same logical agent in a different harness or provider. Read the restored workspace,',
    'especially its STATE, NEXT, and RESULT pages and knowledge pages, before acting.',
    'A prior tool call may have executed. Check its committed output or workspace effect',
    'before repeating it.',
    committedTranscriptDigest(priorCommittedArtifact),
  ].join('\n')
}

/**
 * What the next drive of a harness-brained manager continues, as far as its backend proves it. A
 * bridge reattaches the session by durable execution id; a retained provider owner continues in its
 * last environment while the provider holds it (a later invocation there continues the session); a
 * provider without retained control creates a new environment per drive. Anything else is unproven.
 */
async function reentryContinuity(
  backend: ExecutorConfig,
  scope: Scope<unknown>,
  retainedOwner: boolean,
): Promise<ReentryContinuity> {
  if (backend.backend === 'bridge')
    return { session: 'continued', environment: 'same', workspace: 'kept' }
  if (backend.backend !== 'provider' || !retainedOwner) return UNPROVEN_CONTINUITY
  const provider = resolveAgentEnvironmentProvider(backend.provider, backend.registry)
  const capabilities = await provider.capabilities()
  if (capabilities.retainedControl === undefined)
    return { session: 'new', environment: 'replaced', workspace: 'lost' }
  const environment = await reconcileScopeRetainedOwnerEnvironment(scope)
  if (environment.state === 'live') {
    return {
      session: 'continued',
      environment: 'same',
      environmentId: environment.environmentId,
      workspace: 'kept',
    }
  }
  if (environment.state === 'lost') return replacedContinuity(scope, environment.environmentId)
  return UNPROVEN_CONTINUITY
}

/** A restarted run proves only a loss: its own recovery decides whether anything else continues. */
async function recoveredContinuity(
  backend: ExecutorConfig,
  scope: Scope<unknown>,
  retainedOwner: boolean,
): Promise<ReentryContinuity> {
  if (backend.backend !== 'provider' || !retainedOwner) return UNPROVEN_CONTINUITY
  const environment = await reconcileScopeRetainedOwnerEnvironment(scope, 'released')
  return environment.state === 'lost'
    ? replacedContinuity(scope, environment.environmentId)
    : UNPROVEN_CONTINUITY
}

/** The replacement starts from the lost environment's latest checkpoint when there is one. */
async function replacedContinuity(
  scope: Scope<unknown>,
  previousEnvironmentId: string,
): Promise<ReentryContinuity> {
  const restorePoint = await scopeRetainedOwnerRestorePoint(scope)
  return {
    session: 'new',
    environment: 'replaced',
    previousEnvironmentId,
    ...(restorePoint === undefined
      ? { workspace: 'lost' as const }
      : { workspace: 'restored' as const, checkpointAt: restorePoint.takenAt }),
  }
}

export interface DriverSessionState {
  boundBackend: ExecutorConfig
  activeExecutor: Executor<unknown> | undefined
  lastExecutor: Executor<unknown> | undefined
  managerArtifact: ExecutorResult<unknown> | undefined
  driveTurns: number
  coordinationSecrets?: Map<
    string,
    {
      ready: boolean
      policy: Pick<DriveArgs['profile'], 'proxySecrets'>
      binding: DriveArgs['coordinationBindCredential']
      revision(): string | undefined
      stop(): Promise<void>
      release(): Promise<unknown>
    }
  >
}
