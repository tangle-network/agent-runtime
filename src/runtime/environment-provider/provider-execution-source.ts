import { type AgentProfile, AgentTurnInputSchema } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentTurnInput,
} from '@tangle-network/agent-interface/environment-provider'
import { recordValue } from '../../record-value'
import { environmentLookupDeadline } from '../retained-interactive-lifecycle'
import { exactSession, retainedSessionReplaced } from '../retained-run-binding'
import {
  modelSendBudgetDigest,
  rejectUnusedEnvironment,
  requireModelSendBudgetSupport,
  verifyModelSendBudget,
} from '../retained-run-intent'
import {
  assertRetainedRunReplayMaterial,
  mintRetainedIdentity,
  RetainedMaterializationTimeoutError,
  reconnectRetainedRun,
  recoverRetainedRun,
  startRetainedRun,
} from '../retained-run-start'
import type { RetainedRunHandle } from '../retained-run-types'
import { runAbortable } from '../supervise/abortable'
import { environmentPlaceOf } from '../supervise/environment-places'
import { causeChain, errMessage } from '../supervise/error-message'
import { executorObservation } from '../supervise/executor-observation'
import { hostRestartReconnect } from '../supervise/host-restart'
import {
  provesNothingCreated,
  RetainedExecutionPendingError,
  SeatCheckpointProofError,
  TurnNotStartedError,
} from '../supervise/retained-executor'
import { verifyWorkspaceMarker } from '../supervise/workspace-checkpoint'
import type { StreamProviderExecutorArgs } from './provider-invocation'
import { type RetainedAwaitingResult, RetainedObservation } from './provider-retained-observation'
import {
  assertRuntimeMcpAttachments,
  hasRuntimeMcpAttachments,
  nativeCredentialTurnProfile,
  profileOnModel,
} from './provider-turn-input'

type Retention = NonNullable<StreamProviderExecutorArgs['retention']>
type RetentionAdmission = Parameters<Retention['onAdmission']>[0]
type RetainedMaterial = ReturnType<typeof retainedDispatchMaterial>['material']

/** What the journal already proves about this dispatch, which decides how a failure classifies. */
interface AdmissionProof {
  admitted: boolean
  executionAdmitted: boolean
}

/** The environment, turn and identity a retained dispatch creates or replays. */
function retainedDispatchMaterial(
  args: StreamProviderExecutorArgs,
  retention: Retention,
  selectedTurn: AgentTurnInput,
  signal: AbortSignal,
) {
  const priorSession = retention.priorSession
  const environmentKey = priorSession?.idempotencyKey ?? `runtime:${args.executionId}`
  const turnId = `${args.executionId}:turn:0`
  // A new environment that replaces one the provider lost starts from its latest checkpoint, so
  // the re-entered manager keeps its files. An environment that is continued needs none.
  const restore = priorSession === undefined ? retention.restoreWorkspace : undefined
  // A provider reloads a continued environment by id, without the create input that carried its
  // MCP attachments, and a new session there mounts only what its turn names. Measured 2026-11-07
  // (setup-smoke-daff6bf7): the woken root's new session had no coordination tools.
  const attachments = priorSession && args.options.defaults?.runtimeAttachments?.mcp
  const backend = recordValue(selectedTurn.providerOptions?.backend)
  const mcp = { ...attachments, ...recordValue(recordValue(backend?.runtimeAttachments)?.mcp) }
  const providerOptions = {
    ...selectedTurn.providerOptions,
    backend: { ...backend, runtimeAttachments: { mcp } },
  }
  const material = {
    ...(args.options.outputFile === undefined ? {} : { outputFile: args.options.outputFile }),
    environment: {
      ...args.options.defaults,
      ...(restore === undefined
        ? {}
        : { workspace: { ...args.options.defaults?.workspace, checkpoint: restore.checkpoint } }),
      profile: args.createProfile,
      idempotencyKey: environmentKey,
      signal,
    },
    turn: { ...selectedTurn, turnId, ...(attachments ? { providerOptions } : {}) },
    preserveEnvironment: retention.preserveEnvironment,
    ...(priorSession === undefined
      ? retention.resumeSessionId === undefined
        ? {}
        : {
            // A resumed worker's environment is new, so its earlier one may already be torn
            // down; the conversation lives in the provider session, which this turn continues.
            identity: {
              sessionId: retention.resumeSessionId,
              executionId: mintRetainedIdentity(environmentKey, turnId).executionId,
            },
          }
      : {
          existingEnvironmentId: priorSession.environmentId,
          // A new session in the same environment is minted from this invocation's own keys,
          // exactly as a first invocation's is, so a recovery replays the same identity.
          identity: {
            sessionId: retention.newSession
              ? mintRetainedIdentity(environmentKey, turnId).sessionId
              : priorSession.sessionId,
            executionId: mintRetainedIdentity(environmentKey, turnId).executionId,
          },
        }),
  }
  return { material, restore, turnId }
}

/** The profile a turn binds: the create-time one when Runtime publishes the turn's output. */
function boundTurnProfile(
  args: StreamProviderExecutorArgs,
  from: Pick<StreamProviderExecutorArgs, 'profile' | 'createProfile'>,
): AgentProfile {
  return args.options.outputFile !== undefined || args.profile.outputText
    ? from.createProfile
    : from.profile
}

/**
 * A recovery replays only the intent's exact material; a new turn may carry the selected profile.
 * An admission an earlier release wrote replays as that release sent it, so an upgrade reattaches
 * the execution it names instead of refusing it.
 */
function assertReplayMaterial(
  args: StreamProviderExecutorArgs,
  material: RetainedMaterial,
  intent: Extract<RetentionAdmission, { phase: 'intent' }>,
  turn: AgentTurnInput,
  selectedTurn: AgentTurnInput,
  turnId: string,
): void {
  const { environment, turn: sent } = material
  const forms: Array<Pick<RetainedMaterial, 'environment' | 'turn'>> = [{ environment, turn: sent }]
  // An older admission may have relied on the create-time profile, with none on its turn.
  if (selectedTurn !== turn) forms.push({ environment, turn: { ...turn, turnId } })
  // Runtime 15.0.9 to 17.0.3 put a chosen model on the turn alone and kept the registered profile.
  if (args.retention?.modelSelection !== undefined)
    forms.push({
      environment: { ...environment, profile: args.scope.createProfile },
      turn:
        selectedTurn === turn
          ? sent
          : { ...sent, profile: turn.profile ?? boundTurnProfile(args, args.scope) },
    })
  const conflicts: unknown[] = []
  for (const form of forms) {
    try {
      assertRetainedRunReplayMaterial(args.provider, { ...material, ...form }, intent)
    } catch (error) {
      conflicts.push(error)
      continue
    }
    Object.assign(material, form)
    return
  }
  throw conflicts[0]
}

/** Reconnect, recover or start the retained run, whichever the journal's admissions call for. */
async function acquireRetainedHandle(
  args: StreamProviderExecutorArgs,
  retention: Retention,
  material: RetainedMaterial,
  onAdmission: (admission: RetentionAdmission) => Promise<void>,
  turnInputs: { turn: AgentTurnInput; selectedTurn: AgentTurnInput; turnId: string },
  restart: ReturnType<typeof hostRestartReconnect>,
): Promise<RetainedRunHandle> {
  const admissions = retention.admissions
  const dispatched = [...admissions].reverse().find((admission) => admission.phase === 'dispatched')
  const intent = admissions.find((admission) => admission.phase === 'intent')
  // A journaled execution input can precede the first provider admission. In that case
  // no provider call happened: onAdmission(intent) is awaited before create/dispatch.
  // Start with the original execution keys; once any admission exists, validate its intent.
  if (args.recovering && admissions.length > 0) {
    if (!intent) throw new Error('retained provider execution has no original intent')
    assertReplayMaterial(
      args,
      material,
      intent,
      turnInputs.turn,
      turnInputs.selectedTurn,
      turnInputs.turnId,
    )
  }
  if (args.recovering && dispatched?.phase === 'dispatched') {
    const reconnected = await restart.read(
      'reattach',
      dispatched.controlRef.executionId,
      retention.onEvidence,
      () => reconnectRetainedRun({ provider: args.provider, controlRef: dispatched.controlRef }),
    )
    if (!reconnected) throw new Error('retained provider environment is unavailable')
    return reconnected
  }
  // Without a dispatched reference, replay the validated intent with its original keys.
  // An environment admission alone does not require a selected backend or prove absence.
  if (args.recovering && intent?.phase === 'intent') {
    const recovered = await recoverRetainedRun({
      provider: args.provider,
      admission: intent,
      replay: material,
      onAdmission,
    })
    if (recovered.outcome !== 'recovered')
      throw new Error(`retained provider execution is ${recovered.outcome}`)
    return recovered.handle
  }
  if (args.recovering && admissions.length > 0)
    throw new Error('retained provider execution has no durable admission')
  return startRetainedRun({ provider: args.provider, ...material, onAdmission })
}

/** One retained dispatch owns creation, replay, result identity, and cancellation. */
async function retainedExecution(
  args: StreamProviderExecutorArgs,
  retention: Retention,
  turn: AgentTurnInput,
  selectedTurn: AgentTurnInput,
  signal: AbortSignal,
) {
  const proof: AdmissionProof = {
    admitted: args.recovering,
    executionAdmitted:
      args.recovering && retention.admissions.some((admission) => admission.phase === 'dispatched'),
  }
  // A reconnect after a planned host restart reattaches through what this attempt admitted.
  const admissions = [...retention.admissions]
  // Every dispatch awaits its environment's admission, so without one no turn was ever sent.
  const placing = () => admissions.every((admission) => admission.phase === 'intent')
  const { capacityRetryWindowMs } = args.options
  const restart = hostRestartReconnect(
    signal,
    retention.deadlineMs,
    capacityRetryWindowMs,
    (refusal, nextAttemptAt) =>
      executorObservation(args.scope.ctx)?.machine({ state: 'refused', refusal, nextAttemptAt }),
    // The first placement: no environment was ever admitted, here or by an earlier invocation.
    () =>
      args.options.firstPlacementWait === 'until-placed' &&
      retention.priorSession === undefined &&
      retention.restoreWorkspace === undefined &&
      placing(),
  )
  let reattach = false
  const onAdmission = async (admission: RetentionAdmission) => {
    if (admission.phase === 'dispatched') {
      proof.executionAdmitted = true
      // The provider runs this turn from here on, also when Runtime no longer admits it.
      const { state, nativeControl } = args.scope
      state.dispatchedRun = admission.controlRef
      state.harnessStopped = false
      if (signal.aborted) void nativeControl.stopEndedHarness(signal)
    }
    const unsent = placing()
    await retention.onAdmission(admission)
    admissions.push(admission)
    proof.admitted = true
    args.scope.state.pending = true
    // The create may have taken long: the last reading of the limit before the turn is sent.
    const dollarStop =
      unsent && admission.phase === 'environment' ? retention.dollarStop?.() : undefined
    if (dollarStop !== undefined)
      throw new TurnNotStartedError(`budget-exhausted: ${dollarStop}`, false)
    if (restore?.requireVerified && admission.phase === 'environment') {
      // Every fresh or replayed dispatch awaits its environment admission. Refuse here while
      // the old checkpoint is still the only authority to run the task on a new allocation.
      const id = admission.environmentId
      const bound = AbortSignal.any([signal, environmentLookupDeadline()])
      let evidence: Awaited<ReturnType<typeof verifyWorkspaceMarker>>
      try {
        evidence = await runAbortable(
          async () => {
            const env = await args.provider.get?.(id, { signal: bound })
            if (!env || env.id !== id || env.provider !== admission.provider)
              throw new Error('the provider did not confirm the exact replacement allocation')
            return verifyWorkspaceMarker(env, restore.marker, bound)
          },
          bound,
          'replacement checkpoint observation timed out',
        )
      } catch (error) {
        signal.throwIfAborted()
        throw new SeatCheckpointProofError(
          `cannot verify checkpoint ${restore.checkpoint.checkpointId} on replacement ${id}: ${errMessage(error)}`,
          error,
        )
      }
      signal.throwIfAborted()
      await retention.onWorkspaceRestored?.({
        environmentId: id,
        checkpoint: restore.checkpoint,
        ...evidence,
      })
      if (!evidence.verified)
        throw new SeatCheckpointProofError(
          `checkpoint ${restore.checkpoint.checkpointId} in ${id}: ${evidence.detail}`,
        )
    }
  }
  const { material, restore, turnId } = retainedDispatchMaterial(
    args,
    retention,
    selectedTurn,
    signal,
  )
  // Outside the create, whose own time limit would cut the wait.
  await environmentPlaceOf(args.scope.ctx)?.enter(material.environment.idempotencyKey, signal)
  // Sandbox proves one create at a time, and a recovered request may have sent others before.
  let nothingCreated = !args.recovering
  for (;;) {
    // A limit can close during each wait for a machine, so it is read before every create.
    const dollarStop = placing() ? retention.dollarStop?.() : undefined
    if (dollarStop !== undefined) {
      if (nothingCreated) args.scope.state.pending = false
      throw new TurnNotStartedError(`budget-exhausted: ${dollarStop}`, nothingCreated)
    }
    try {
      const recovering = args.recovering || (reattach && admissions.length > 0)
      const handle = await acquireRetainedHandle(
        { ...args, recovering },
        { ...retention, admissions },
        material,
        onAdmission,
        { turn, selectedTurn, turnId },
        restart,
      )
      proof.executionAdmitted = true
      args.onRetained(handle)
      executorObservation(args.scope.ctx)?.machine({ state: 'ready' })
      args.scope.state.pending = true
      const environment = await restart.read(
        'environment-get',
        handle.controlRef.executionId,
        retention.onEvidence,
        async () => args.provider.get?.(handle.controlRef.environmentId),
      )
      if (!environment) throw new Error('retained provider environment is unavailable')
      if (restore !== undefined && !restore.requireVerified && !args.recovering) {
        // The provider restores a checkpoint or fails the create; the marker Runtime wrote before
        // the checkpoint is the evidence it did, journaled before the turn's result is judged.
        const found = await verifyWorkspaceMarker(environment, restore.marker, signal)
        await retention.onWorkspaceRestored?.({
          environmentId: environment.id,
          checkpoint: restore.checkpoint,
          ...found,
        })
      }
      const session = exactSession(environment, handle.controlRef).session
      const retained = new RetainedObservation(
        handle,
        signal,
        retention,
        undefined,
        capacityRetryWindowMs,
      )
      return { environment, events: retained.observe(session), retained }
    } catch (thrown) {
      const refused = causeChain(thrown).find(
        (cause) =>
          cause instanceof SeatCheckpointProofError || cause instanceof TurnNotStartedError,
      )
      if (refused) {
        signal.throwIfAborted()
        throw refused
      }
      nothingCreated &&= provesNothingCreated(thrown)
      // The same execution id is resent or reattached, never a second run.
      reattach = await restart.retry(thrown, 'admission', placing())
      if (reattach) continue
      // A wait for room that the signal cut before any environment ends on the refusal it waited
      // for, not on the abort.
      const error = signal.aborted && placing() ? (restart.refused ?? thrown) : thrown
      // A durable dispatch or exact reattachment proves execution admission before observation starts.
      if (error instanceof RetainedMaterializationTimeoutError) throw error
      if (proof.admitted && !retainedSessionReplaced(error))
        throw new RetainedExecutionPendingError(
          error,
          proof.executionAdmitted ? 'execution' : 'admission',
          nothingCreated,
        )
      throw error
    }
  }
}

export async function providerExecutionSource(
  args: StreamProviderExecutorArgs,
  turn: AgentTurnInput,
  signal: AbortSignal,
): Promise<{
  environment: AgentEnvironment
  events: AsyncIterable<AgentEnvironmentEvent | RetainedAwaitingResult>
  retained?: RetainedObservation
}> {
  // A continued conversation, and an execution being recovered, already have their machine.
  if (args.retention?.priorSession === undefined && !args.recovering)
    executorObservation(args.scope.ctx)?.machine({ state: 'acquiring' })
  const model = args.retention?.modelSelection?.request.modelChange.model
  const selectedTurn = nativeCredentialTurnProfile(
    model === undefined || turn.profile === undefined
      ? turn
      : { ...turn, profile: profileOnModel(turn.profile, model) },
    boundTurnProfile(args, args),
  )
  AgentTurnInputSchema.parse(selectedTurn)
  const needsMcp = hasRuntimeMcpAttachments(args.options.defaults)
  const expectedBudget = modelSendBudgetDigest(args.options.defaults)
  const capabilities =
    args.retention || needsMcp || expectedBudget !== undefined
      ? await args.provider.capabilities()
      : undefined
  requireModelSendBudgetSupport(expectedBudget, capabilities)
  if (args.profile.outputText && (!args.retention || !capabilities?.retainedControl))
    throw new Error('outputText requires exact retained provider support')
  if (selectedTurn.toolChoice === 'none' && (!args.retention || !capabilities?.retainedControl))
    throw new Error('the provider cannot enforce a tool-free retained turn')
  if (
    args.profile.outputSchema !== undefined &&
    (capabilities?.retainedControl === undefined ||
      capabilities.structuredOutput?.jsonSchema !== true)
  ) {
    throw new Error('outputSchema requires exact retained native JSON-schema support')
  }
  if (
    args.options.outputFile !== undefined &&
    (capabilities?.retainedControl === undefined ||
      capabilities.workspace.retainFileOutput !== true)
  )
    throw new Error('file output requires a provider with exact retained-file publication support')
  assertRuntimeMcpAttachments(args.provider.name, args.options.defaults, capabilities)
  if (args.retention !== undefined && capabilities?.retainedControl !== undefined) {
    return retainedExecution(args, args.retention, turn, selectedTurn, signal)
  }
  if (
    args.node?.maxUsd !== undefined &&
    [args.profile, args.createProfile].some(
      (profile) => profile.model?.metadata?.credentialSource === 'subscription',
    )
  ) {
    throw new Error(
      `provider ${args.provider.name} cannot enforce this subscription dollar cap without exact native cancellation`,
    )
  }
  if (args.recovering)
    throw new Error(`provider ${args.provider.name} cannot recover retained executions`)
  // Only a retained create keeps its key, so only it can ask again for the same execution.
  if (args.options.firstPlacementWait === 'until-placed')
    throw new Error("firstPlacementWait 'until-placed' requires exact retained provider support")
  const environment = await args.provider.create({
    ...args.options.defaults,
    profile: args.createProfile,
    signal,
  })
  await verifyModelSendBudget(expectedBudget, environment)
  const dollarStop = args.retention?.dollarStop?.()
  if (dollarStop !== undefined)
    return rejectUnusedEnvironment(
      environment,
      new TurnNotStartedError(`budget-exhausted: ${dollarStop}`, true),
    )
  executorObservation(args.scope.ctx)?.machine({ state: 'ready' })
  return { environment, events: environment.stream(selectedTurn) }
}
