import {
  type AgentProfile,
  agentProfileSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
  mergeProxySecretBindings,
} from '@tangle-network/agent-interface'
import type { BackendType } from '@tangle-network/sandbox'
import { RuntimeRunStateError, ValidationError } from '../../errors'
import { resolveAgentEnvironmentProvider } from '../environment-provider/provider-registry'
import {
  type HarnessTranscriptCapture,
  readHarnessTranscript,
  settleHarnessTranscript,
} from '../harness-transcript'
import { isAsyncIterable, zeroSpend } from '../util'
import { coordinationBindingHost } from './coordination-mcp'
import { type DriverAttemptIdentity, DriverExecutionAttempt } from './driver-execution-attempt'
import { executorObservationSeamKey } from './executor-observation'
import {
  bindManagedWorkerSource,
  loseManagedWorkerContinuity,
  type ManagedWorkerReview,
} from './managed-worker-review'
import { seatProviderProfile } from './manager-drive-session'
import { runtimeOwnedPendingExecutorMaterialization } from './materialization'
import { assertExecutableAgentProfile } from './model-policy'
import { retainedExecutorSeamKey } from './retained-executor'
import { assertRetainedOwnerCoordinationRekey } from './retained-owner-environment-recovery'
import {
  beginScopeRetainedOwnerDrive,
  type scopeRetainedOwnerContext,
  scopeRetainedOwnerPriorSpend,
} from './retained-scope-owner'
import type { RootStreamSink } from './root-stream'
import {
  bindReusableExecutorExecutionId,
  bridgeRuntimeAttachmentsKey,
  bridgeRuntimeEnvKey,
  bridgeStopSignalKey,
  createExecutor,
} from './runtime'
import { scopeOwnerExecutorNodeContext } from './scope'
import { scopeOwnerMeter } from './scope-capabilities'
import {
  holdScopeOwnerTranscript,
  recordScopeOwnerHarnessTranscript,
  scopeOwnerExecutionObservation,
} from './scope-owner-materialization'
import { type ActiveSeat, MANAGED_SEAT_CHANGED } from './seat-chain'
import { detachedSnapshot } from './snapshot'
import { exhaustedBudgetChannels } from './supervise-budget'
import type { DriverSessionState } from './supervise-driver-session'
import { externalExecutionId } from './supervise-identity'
import {
  assertBackendProfileMaterialization,
  assertBridgeProfileMaterializes,
} from './supervise-profile-admission'
import { withRootSegment } from './supervise-root-profile'
import {
  CLAUDE_CODE_ONE_HOUR_CACHE,
  COORDINATION_TOKEN_ENV,
  coordinationRuntimeAttachment,
  peerMailMcpAlias,
  peerMailRuntimeAttachment,
  storeCoordinationSecret,
} from './supervise-runtime-attachments'
import {
  assertNoReservedCoordinationMcpAlias,
  coordinationMcpAlias,
  type DriveHarness,
} from './supervisor-agent'
import type {
  AgentSpec,
  Executor,
  ExecutorFactory,
  ExecutorProgressEvent,
  ExecutorResult,
  UsageEvent,
} from './types'

interface DriverAttemptInput extends Omit<Parameters<DriveHarness>[0], 'task' | 'systemPrompt'> {
  readonly state: DriverSessionState
  readonly review?: ManagedWorkerReview
  readonly retainedOwner: ReturnType<typeof scopeRetainedOwnerContext>
  readonly originalTask: unknown
  readonly onNativeInput?: () => void
  readonly activeSeat: ActiveSeat | undefined
  readonly baseFactory: ExecutorFactory<unknown>
  readonly executionId: string
  readonly now: () => number
  readonly turnCap: number
  readonly rootStream: RootStreamSink | undefined
  readonly keepTranscript: (capture: HarnessTranscriptCapture | undefined) => void
  readonly noteDriveProgress: (event: ExecutorProgressEvent) => void
  readonly drive: DriveHarness
}

export async function executeDriverAttempt(input: DriverAttemptInput): Promise<void> {
  const { state, scope, retainedOwner, turnCap } = input
  const localDeadline = scope.budget.deadlineMs
  const retainedDeadline =
    localDeadline > 0
      ? Math.min(localDeadline, scope.rootDeadlineAtMs || localDeadline)
      : scope.rootDeadlineAtMs
  assertDriverBudget(input)
  const identity = admitDriverProfiles(input)
  const spec: AgentSpec = {
    profile: identity.providerProfile,
    harness:
      state.boundBackend.backend === 'sandbox'
        ? (identity.providerProfile.harness as BackendType)
        : null,
  }
  const turnStop = turnCap > 0 ? new AbortController() : undefined
  const budgetStop = new AbortController()
  const stopSignal = AbortSignal.any(
    [input.stopSignal, turnStop?.signal, budgetStop.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    ),
  )
  const peerMailAttachment = peerMailRuntimeAttachment(input.authoredProfile, state.boundBackend, {
    peerMailUrl: input.peerMailUrl,
  })
  const factory =
    reusedAttemptFactory(input) ?? (await providerAttemptFactory(input, identity.providerProfile))
  const observation = scopeOwnerExecutionObservation(scope, (event) => {
    input.rootStream?.append(event)
    input.noteDriveProgress(event)
  })
  // A retained provider turn journals its own capture through the owner seam; the driver writes
  // one only for an attempt that seam did not record, so each attempt has exactly one receipt.
  let transcriptRecorded = false
  const executor = factory(spec, {
    signal: scope.signal,
    node: scopeOwnerExecutorNodeContext(scope),
    seams: {
      [executorObservationSeamKey]: observation,
      ...retainedOwnerSeam(
        retainedOwner && { ...retainedOwner, deadlineMs: retainedDeadline },
        input.review,
        async (result) => attempt.commitOwnerResult(result),
        () => {
          transcriptRecorded = true
        },
      ),
      [bridgeStopSignalKey]: stopSignal,
      ...(state.boundBackend.backend === 'provider'
        ? {}
        : bridgeCoordinationSeams(input, peerMailAttachment)),
    },
  })
  state.activeExecutor = executor
  state.lastExecutor = executor
  const attempt = new DriverExecutionAttempt(
    scope,
    executor,
    identity,
    retainedOwner,
    retainedOwner ? await scopeRetainedOwnerPriorSpend(scope) : zeroSpend(),
    { signal: stopSignal, turnStop, budgetStop },
    input.now,
  )
  const pending = runtimeOwnedPendingExecutorMaterialization(executor)
  const endDrive = retainedOwner ? beginScopeRetainedOwnerDrive(scope) : () => {}
  const releaseTranscriptHold =
    state.boundBackend.backend === 'bridge' || state.boundBackend.backend === 'provider'
      ? holdScopeOwnerTranscript(scope)
      : () => {}
  const unguard = scopeOwnerMeter(scope).guardDriver(budgetStop)
  try {
    await attempt.admit(pending)
    attempt.started = true
    if (retainedOwner?.admissions.length && !executor.recover) {
      throw new ValidationError('retained owner executor does not support recovery')
    }
    const recovers = Boolean(retainedOwner?.admissions.length)
    await input.rootStream?.beginAttempt({ recovers })
    assertTokenAllowance(scope)
    input.onNativeInput?.()
    const run = recovers
      ? executor.recover!(input.originalTask, scope.signal)
      : executor.execute(input.originalTask, scope.signal)
    if (isAsyncIterable<UsageEvent>(run))
      await attempt.drainStream(run, { ...input, observeProgress: observation.progress })
    else await attempt.settleReturned(await run)
    await attempt.publishAcknowledgement(pending)
    attempt.completed = true
  } catch (error) {
    attempt.noteFailure(error)
  } finally {
    try {
      await attempt.release(pending, input.drive)
      await recordAttemptTranscript(input, executor, attempt, () => transcriptRecorded)
      input.keepTranscript(executor.harnessTranscript?.())
    } finally {
      if (state.activeExecutor === executor) state.activeExecutor = undefined
      unguard?.()
      endDrive()
      releaseTranscriptHold()
    }
  }
  if (attempt.failed) throw attempt.failure
  state.managerArtifact = attempt.terminalArtifact
  if (attempt.turnFailure !== undefined) throw attempt.turnFailure
}

function assertTokenAllowance(scope: DriverAttemptInput['scope']): void {
  if (scopeOwnerMeter(scope).remainingTokens() <= 0)
    throw new ValidationError(
      'driveHarnessFromBackend: supervisor budget exhausted (tokens: none left)',
    )
}

/** A driver with no child in flight starts no turn once a supervisor budget channel is spent. */
function assertDriverBudget({ scope, now }: DriverAttemptInput): void {
  assertTokenAllowance(scope)
  if (scope.view.inFlight > 0) return
  const spent =
    exhaustedBudgetChannels(scope.budget, now()) ??
    (scope.budget.iterationsCapped !== false && scope.budget.iterationsLeft <= 0
      ? 'iterations: none left'
      : undefined)
  if (spent)
    throw new ValidationError(`driveHarnessFromBackend: supervisor budget exhausted (${spent})`)
}

/**
 * A continuation may start a new native session. Keep each completed bridge or provider attempt
 * before the next drive replaces its executor, including explicit capture failures and exact
 * inputs, unless the retained owner seam already journaled it.
 */
async function recordAttemptTranscript(
  input: DriverAttemptInput,
  executor: Executor<unknown>,
  attempt: DriverExecutionAttempt,
  recorded: () => boolean,
): Promise<void> {
  const { backend } = input.state.boundBackend
  if (backend !== 'bridge' && backend !== 'provider') return
  await settleHarnessTranscript(executor)
  if (recorded()) return
  try {
    await recordScopeOwnerHarnessTranscript(
      input.scope,
      input.originalTask,
      readHarnessTranscript(executor),
      attempt.terminalArtifact,
    )
  } catch (cause) {
    // Evidence debt is terminal even when the original turn failed transiently: retrying could
    // spend again while the previous attempt has no durable capture receipt.
    attempt.failed = true
    attempt.failure = new RuntimeRunStateError(
      'manager transcript evidence could not be persisted',
      { cause },
    )
  }
}

/** The retained owner seam for one attempt, reporting when it journaled the attempt's capture. */
function retainedOwnerSeam(
  retainedOwner: DriverAttemptInput['retainedOwner'],
  review: ManagedWorkerReview | undefined,
  commitResult: (result: ExecutorResult<unknown>) => Promise<void>,
  onRecorded: () => void,
) {
  if (!retainedOwner) return {}
  const record = retainedOwner.onHarnessTranscript
  return {
    [retainedExecutorSeamKey]: {
      ...retainedOwner,
      ...(review && {
        onAdmission: async (admission: Parameters<typeof retainedOwner.onAdmission>[0]) => {
          await retainedOwner.onAdmission(admission)
          if (admission.phase === 'environment') bindManagedWorkerSource(review, admission)
        },
      }),
      onResult: commitResult,
      ...(record === undefined
        ? {}
        : {
            onHarnessTranscript: async (...args: Parameters<NonNullable<typeof record>>) => {
              await record(...args)
              onRecorded()
            },
          }),
    },
  }
}

function admitDriverProfiles(input: DriverAttemptInput): DriverAttemptIdentity {
  const { activeSeat, state } = input
  const canonicalProfile = agentProfileSchema.parse(input.authoredProfile)
  assertNoReservedCoordinationMcpAlias(canonicalProfile, 'driveHarnessFromBackend')
  const coordinationTools = detachedSnapshot(
    input.coordinationTools,
    'driveHarnessFromBackend coordination tools',
  )
  const expectedProviderProfile = seatProviderProfile(canonicalProfile, activeSeat)
  if (activeSeat) {
    assertExecutableAgentProfile(expectedProviderProfile, 'selected seat')
    assertBackendProfileMaterialization(
      expectedProviderProfile,
      state.boundBackend,
      'selected seat',
    )
    assertBridgeProfileMaterializes(expectedProviderProfile, state.boundBackend, 'selected seat')
  }
  const providerProfile = activeSeat
    ? expectedProviderProfile
    : agentProfileSchema.parse(input.profile)
  if (
    canonicalAgentProfileDigest(providerProfile) !==
    canonicalAgentProfileDigest(expectedProviderProfile)
  ) {
    throw new ValidationError(
      'driveHarnessFromBackend: supervisor passed a provider profile that does not match its canonical profile and mounted coordination tools',
    )
  }
  const selection = input.retainedOwner?.modelSelection
  return {
    registeredProfile: input.registeredProfile,
    canonicalProfile,
    providerProfile: selection
      ? withRootSegment(providerProfile, {
          model: selection.request.modelChange.model,
          reason: selection.request.operationId,
        })
      : providerProfile,
    coordinationTools,
    coordinationMcpUrl: input.coordinationMcpUrl,
  }
}

/** Bridge coordination rides as a secret reference; the bearer goes in request env, which the
 * bridge lifts into memory and resolves only into a private MCP config or its jail relay. */
function bridgeCoordinationSeams(
  input: DriverAttemptInput,
  peerMail: ReturnType<typeof peerMailRuntimeAttachment>,
) {
  const authorization = input.coordinationMcpHeaders?.Authorization
  if (
    authorization !== undefined &&
    (!authorization.startsWith('Bearer ') || authorization.length === 7)
  )
    throw new ValidationError('bridge coordination requires a bearer credential')
  const key = authorization === undefined ? undefined : COORDINATION_TOKEN_ENV
  return {
    [bridgeRuntimeAttachmentsKey]: {
      ...peerMail,
      [coordinationMcpAlias]: coordinationRuntimeAttachment(input.coordinationMcpUrl, key),
    },
    ...(key === undefined ? {} : { [bridgeRuntimeEnvKey]: { [key]: authorization!.slice(7) } }),
  }
}

/** Resume with unchanged profile identity and a fresh runtime attachment. */
function reusedAttemptFactory(input: DriverAttemptInput): ExecutorFactory<unknown> | undefined {
  const backend = input.state.boundBackend
  if (input.session === 'fresh' && input.reentry !== undefined && backend.backend === 'bridge') {
    return createExecutor(
      bindReusableExecutorExecutionId(
        backend,
        externalExecutionId('supervised-manager-session', {
          sessionId: backend.sessionId ?? input.executionId,
          attemptId: scopeOwnerExecutorNodeContext(input.scope).attemptId,
        }),
      ),
    )
  }
  return backend.backend === 'provider' ? undefined : input.baseFactory
}

async function providerAttemptFactory(
  input: DriverAttemptInput,
  profile: AgentProfile,
): Promise<ExecutorFactory<unknown>> {
  const backend = input.state.boundBackend
  if (backend.backend !== 'provider') return input.baseFactory
  const { coordinationMcpUrl, coordinationMcpHeaders, peerMailUrl } = input
  const authorization = coordinationMcpHeaders?.Authorization
  if (!authorization?.startsWith('Bearer ') || authorization.length === 7)
    throw new ValidationError('provider coordination requires a bearer credential')
  const credentialExpiry = input.coordinationCredentialExpiresAt
  if (!Number.isSafeInteger(credentialExpiry) || credentialExpiry! <= Date.now())
    throw new ValidationError('provider coordination credential has no finite future expiry')
  const provider = resolveAgentEnvironmentProvider(backend.provider, backend.registry)
  const address = new URL(coordinationMcpUrl)
  const host = coordinationBindingHost(address)
  const providerHarness = profile.harness
  const protectedPath = Boolean(
    (host || (host === undefined && ['opencode', 'codex'].includes(providerHarness ?? ''))) &&
      (address.protocol === 'https:' || !host) &&
      provider.secrets?.update &&
      provider.secrets.list,
  )
  const review = input.review
  // A creation-only environment variable still names the old listener after wake. A review
  // requires either a renewable store grant or a native turn that supplies its own bearer.
  const authority =
    review && protectedPath && backend.reviewSandbox
      ? canonicalCandidateDigest({
          provider: provider.name,
          host: host ?? null,
          harness: providerHarness ?? null,
          model: profile.model?.default ?? null,
          modelProvider: profile.model?.provider ?? null,
          seat: input.activeSeat?.seat ?? null,
          stage: input.activeSeat?.stageIndex ?? null,
        })
      : undefined
  if (review) {
    if (
      !authority ||
      (review.binding.authority !== undefined && review.binding.authority !== authority) ||
      (review.previousWorkerId && (!review.binding.source || !review.binding.authority))
    ) {
      loseManagedWorkerContinuity(review, MANAGED_SEAT_CHANGED)
    } else if (!review.binding.continuityLost) {
      review.binding.authority = authority
      if (input.activeSeat && !review.binding.seat) {
        const { seat, stageIndex, stage } = input.activeSeat
        review.binding.seat = { seat, stageIndex, stage }
      }
      review.reviewSandbox = backend.reviewSandbox
    }
    // A recovery may already own this exact invocation. A new drive must carry the preceding
    // native admission before allocation, including when a seat switch restored only files.
    bindManagedWorkerSource(
      review,
      input.retainedOwner?.admissions.find((admission) => admission.phase === 'environment') ??
        input.retainedOwner?.priorSession,
    )
  }
  const returnable = authority !== undefined && !review?.binding.continuityLost
  const suffix = canonicalCandidateDigest([
    review?.sessionOwnerId ?? input.executionId,
    provider.name,
    host ?? 'isolated',
  ])
    .slice(7, 31)
    .toUpperCase()
  const credentialName = `${COORDINATION_TOKEN_ENV}${protectedPath ? `_${suffix}` : ''}`
  const defaults = backend.defaults ?? {}
  const env: Record<string, string> = {
    ...(providerHarness === 'claude-code' ? { [CLAUDE_CODE_ONE_HOUR_CACHE]: '1' } : {}),
    ...defaults.env,
  }
  delete env[COORDINATION_TOKEN_ENV]
  delete env[credentialName]
  for (const mcp of [
    defaults.runtimeAttachments?.mcp,
    backend.promptOptions?.backend?.runtimeAttachments?.mcp,
  ]) {
    if (
      Object.hasOwn(mcp ?? {}, coordinationMcpAlias) ||
      (peerMailUrl && Object.hasOwn(mcp ?? {}, peerMailMcpAlias))
    )
      throw new ValidationError('provider defaults contain a reserved runtime attachment alias')
  }
  if ((await provider.capabilities()).create?.runtimeAttachments?.mcp !== true)
    throw new ValidationError('provider lacks create.runtimeAttachments.mcp')
  const attachment = coordinationRuntimeAttachment(coordinationMcpUrl, credentialName)
  const coordinated: Extract<typeof backend, { backend: 'provider' }> = {
    ...backend,
    defaults: {
      ...defaults,
      ...(returnable
        ? { deleteAfterStoppedMs: defaults.deleteAfterStoppedMs ?? 24 * 60 * 60 * 1000 }
        : {}),
      env,
      ...(input.resources === undefined
        ? {}
        : { resources: { ...defaults.resources, ...input.resources } }),
      runtimeAttachments: {
        mcp: {
          ...defaults.runtimeAttachments?.mcp,
          ...(peerMailUrl ? { [peerMailMcpAlias]: { transport: 'http', url: peerMailUrl } } : {}),
          ...(host || !protectedPath ? { [coordinationMcpAlias]: attachment } : {}),
        },
      },
    },
  }
  if (host && protectedPath) {
    if (
      input.retainedOwner?.admissions.length &&
      !input.coordinationCredentialSigned &&
      !input.state.coordinationSecrets?.has(credentialName)
    )
      await assertRetainedOwnerCoordinationRekey(input.scope)
    input.state.coordinationSecrets ??= new Map()
    const expiry = input.scope.rootDeadlineAtMs
    const policy = await storeCoordinationSecret(
      provider,
      input.state.coordinationSecrets,
      credentialName,
      input.coordinationBindCredential,
      {
        proxySecrets: [
          {
            envName: credentialName,
            secretRef: { kind: 'secret-ref', key: credentialName },
            hosts: [host],
            presentation: { type: 'bearer' },
            ...(expiry ? { ttlSeconds: Math.max(1, Math.ceil((expiry - Date.now()) / 1000)) } : {}),
          },
        ],
      },
      returnable ? (review?.previousWorkerId ? 'return' : 'fresh') : undefined,
    )
    if (review && returnable) {
      const entry = input.state.coordinationSecrets.get(credentialName)!
      review.coordinationGrant = () => {
        const updatedAt = entry.revision()
        if (!updatedAt)
          throw new ValidationError(
            'managed worker coordination grant has no acknowledged revision',
          )
        return { name: credentialName, updatedAt }
      }
    }
    coordinated.defaults!.proxySecrets = mergeProxySecretBindings(
      defaults.proxySecrets,
      policy.proxySecrets?.map(({ ttlSeconds: _, ...binding }) => binding),
    )
    input.scope.signal.throwIfAborted()
  } else if (!protectedPath) env[credentialName] = authorization.slice(7)
  if (!host && protectedPath) {
    const turn = backend.promptOptions?.backend ?? {}
    coordinated.promptOptions = {
      ...backend.promptOptions,
      backend: {
        ...turn,
        runtimeSecrets: { ...turn.runtimeSecrets, [credentialName]: authorization.slice(7) },
        runtimeAttachments: {
          mcp: { ...turn.runtimeAttachments?.mcp, [coordinationMcpAlias]: attachment },
        },
      },
    }
  }
  if (review) review.coordinationReturnable = returnable
  return createExecutor(coordinated)
}
