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
import { environmentPlaceSeamKey, scopeEnvironmentPlace } from './environment-places'
import { executorObservationSeamKey } from './executor-observation'
import { seatProviderProfile } from './manager-drive-session'
import { runtimeOwnedPendingExecutorMaterialization } from './materialization'
import { assertExecutableAgentProfile } from './model-policy'
import { retainedExecutorSeamKey } from './retained-executor'
import { assertRetainedOwnerCoordinationRekey } from './retained-owner-environment-recovery'
import { scopeOwnerTurnBudget, scopeOwnerTurnDispatched } from './retained-owner-state'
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
import { recordScopeOwnerSecretLeft, scopeOwnerMeter } from './scope-capabilities'
import {
  holdScopeOwnerTranscript,
  recordScopeOwnerHarnessTranscript,
  scopeOwnerExecutionObservation,
} from './scope-owner-materialization'
import type { ActiveSeat } from './seat-chain'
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
  coordinationSecretLost,
  leaveOtherProviders,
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
  readonly retainedOwner: ReturnType<typeof scopeRetainedOwnerContext>
  readonly originalTask: unknown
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
  const localDeadline = scopeOwnerTurnBudget(scope).deadlineMs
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
  const peerMailAttachment = peerMailRuntimeAttachment(input.authoredProfile, state.boundBackend, {
    peerMailUrl: input.peerMailUrl,
  })
  const factory =
    reusedAttemptFactory(input) ??
    (await providerAttemptFactory(input, identity.providerProfile.harness))
  const credentialLost = coordinationSecretLost(state.coordinationSecrets)
  const stopSignal = AbortSignal.any(
    [input.stopSignal, turnStop?.signal, budgetStop.signal, credentialLost].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    ),
  )
  const observation = scopeOwnerExecutionObservation(scope, (event) => {
    input.rootStream?.append(event)
    input.noteDriveProgress(event)
  })
  // A retained provider turn journals its own capture through the owner seam; the driver writes
  // one only for an attempt that seam did not record, so each attempt has exactly one receipt.
  let transcriptRecorded = false
  const executor = factory(spec, {
    signal: scope.signal,
    node: {
      ...scopeOwnerExecutorNodeContext(scope),
      ...(scope.budget.usdCapped || !scopeOwnerMeter(scope).underDollarLimit()
        ? {}
        : { underDollarLimit: true as const }),
    },
    seams: {
      [executorObservationSeamKey]: observation,
      ...(scopeEnvironmentPlace(scope) === undefined
        ? {}
        : { [environmentPlaceSeamKey]: scopeEnvironmentPlace(scope) }),
      ...retainedOwnerSeam(
        retainedOwner && { ...retainedOwner, deadlineMs: retainedDeadline },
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
  let unrecorded: RuntimeRunStateError | undefined
  try {
    await attempt.admit(pending)
    attempt.started = true
    if (retainedOwner?.admissions.length && !executor.recover) {
      throw new ValidationError('retained owner executor does not support recovery')
    }
    const recovers = Boolean(retainedOwner?.admissions.length)
    await input.rootStream?.beginAttempt({ recovers })
    assertTokenAllowance(scope)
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
      unrecorded = await recordAttemptTranscript(input, executor, attempt, () => transcriptRecorded)
      input.keepTranscript(executor.harnessTranscript?.())
    } finally {
      if (state.activeExecutor === executor) state.activeExecutor = undefined
      unguard?.()
      endDrive()
      releaseTranscriptHold()
    }
  }
  // A missing receipt is terminal even when the original turn failed transiently: retrying could
  // spend again while nothing says what became of the previous attempt's transcript. A receipt that
  // names a transcript which could not be saved is enough: the lead's turn and its answer stand.
  if (unrecorded !== undefined) throw unrecorded
  // Its turn had no coordination tools. The cause decides the retry, as if the turn never started.
  if (credentialLost.aborted) throw credentialLost.reason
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

/** A driver starts no turn under a closed dollar limit. Once another budget channel is spent it
 *  starts none while it has no child in flight. */
function assertDriverBudget({ scope, now }: DriverAttemptInput): void {
  assertTokenAllowance(scope)
  const { usdStop, ...budget } = scopeOwnerTurnBudget(scope)
  if (usdStop !== undefined && !scopeOwnerTurnDispatched(scope))
    throw new ValidationError(
      `driveHarnessFromBackend: supervisor budget exhausted (usd: ${usdStop})`,
    )
  if (scope.view.inFlight > 0) return
  const spent =
    exhaustedBudgetChannels(budget, now()) ??
    (scope.budget.iterationsCapped !== false && scope.budget.iterationsLeft <= 0
      ? 'iterations: none left'
      : undefined)
  if (spent)
    throw new ValidationError(`driveHarnessFromBackend: supervisor budget exhausted (${spent})`)
}

/**
 * A continuation may start a new native session. Keep each completed bridge or provider attempt
 * before the next drive replaces its executor, including explicit capture failures and exact
 * inputs, unless the retained owner seam already journaled it. Returns why it could not.
 */
async function recordAttemptTranscript(
  input: DriverAttemptInput,
  executor: Executor<unknown>,
  attempt: DriverExecutionAttempt,
  recorded: () => boolean,
): Promise<RuntimeRunStateError | undefined> {
  const { backend } = input.state.boundBackend
  if (backend !== 'bridge' && backend !== 'provider') return undefined
  await settleHarnessTranscript(executor)
  if (recorded()) return undefined
  try {
    await recordScopeOwnerHarnessTranscript(
      input.scope,
      input.originalTask,
      readHarnessTranscript(executor),
      attempt.terminalArtifact,
    )
    return undefined
  } catch (cause) {
    return new RuntimeRunStateError('manager transcript evidence could not be persisted', { cause })
  }
}

/** The retained owner seam for one attempt, reporting when it journaled the attempt's capture. */
function retainedOwnerSeam(
  retainedOwner: DriverAttemptInput['retainedOwner'],
  commitResult: (result: ExecutorResult<unknown>) => Promise<void>,
  onRecorded: () => void,
) {
  if (!retainedOwner) return {}
  const record = retainedOwner.onHarnessTranscript
  return {
    [retainedExecutorSeamKey]: {
      ...retainedOwner,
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
  providerHarness: AgentProfile['harness'],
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
  const protectedPath = Boolean(
    (host || (host === undefined && ['opencode', 'codex'].includes(providerHarness ?? ''))) &&
      (address.protocol === 'https:' || !host) &&
      provider.secrets?.update &&
      provider.secrets.list,
  )
  const suffix = canonicalCandidateDigest([input.executionId, provider.name, host ?? 'isolated'])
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
  await leaveOtherProviders(input.scope, input.state.coordinationSecrets, provider.name)
  const attachment = coordinationRuntimeAttachment(coordinationMcpUrl, credentialName)
  const coordinated: Extract<typeof backend, { backend: 'provider' }> = {
    ...backend,
    defaults: {
      ...defaults,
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
    const secrets = input.state.coordinationSecrets
    const row = { provider: provider.name, name: credentialName }
    // Named first: a process that dies here cannot, and the next one may start at another provider.
    const record = (detail?: string) =>
      recordScopeOwnerSecretLeft(input.scope, { ...row, ...(detail && { detail }) }).catch(
        () => undefined,
      )
    const held = secrets.has(credentialName)
    const earlier = held ? undefined : await record('no end of its manager has deleted it yet')
    const policy = await storeCoordinationSecret(
      provider,
      secrets,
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
    ).catch(async (error: unknown) => {
      // Not stored by this attempt, which then says nothing about one that was left before.
      if (!held && !secrets.has(credentialName)) await record(earlier)
      throw error
    })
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
  return createExecutor(coordinated)
}
