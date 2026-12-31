import { randomUUID } from 'node:crypto'
import {
  AgentFileOutputPolicySchema,
  type AgentProfile,
  agentOutputSchema,
  canonicalAgentProfileDigest,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import type { HarnessTranscriptCapture } from '../harness-transcript'
import { exactSession, sameControlCoordinates } from '../retained-run-binding'
import { mintRetainedIdentity } from '../retained-run-start'
import type { RetainedRunHandle } from '../retained-run-types'
import { RunCancellationReason } from '../supervise/abortable'
import { bridgeStopSignalKey } from '../supervise/bridge-config'
import type { TeardownAnswer } from '../supervise/deadline'
import { environmentPlaceOf } from '../supervise/environment-places'
import { readOptionalAbortSignal } from '../supervise/executor-seams'
import {
  INBOX_RECEIPT_KEY,
  type InboxReceipt,
  parseInboxMessage,
  parseNotice,
  renderInboxMessages,
} from '../supervise/inbox'
import { LEAF_CONTINUATION_TASK } from '../supervise/leaf-continuation'
import { attestRuntimeOwnedPendingExecutor } from '../supervise/materialization'
import { providerEnvironmentCreateProfile } from '../supervise/provider-visible-profile'
import { type ContinuedEnvironment, retainedExecutorContext } from '../supervise/retained-executor'
import { detachedSnapshot } from '../supervise/snapshot'
import { createPushTraceSource, type TraceSource } from '../supervise/trace-source'
import { harnessTakesNotes } from '../supervise/turn-notes'
import type {
  Executor,
  ExecutorCancellation,
  ExecutorCancellationRequest,
  ExecutorContext,
  ExecutorResult,
  HeldEnvironment,
  HeldForContinuation,
  Runtime,
} from '../supervise/types'
import { KeptComputer } from './kept-computer'
import {
  admittedEnvironmentId,
  destroyExecutorEnvironment,
  releaseRetainedExecution,
} from './provider-environment-teardown'
import { runProviderExecution } from './provider-execution-loop'
import { type ProviderExecutorOptions, providerOutputOptions } from './provider-executor-admission'
import { type ProviderExecutorScope, ProviderExecutorState } from './provider-executor-state'
import { providerMaterialization } from './provider-materialization'
import { admittedControlRef, createProviderNativeControl } from './provider-retention-lifecycle'
import { ValidationError } from './provider-validation-error'

export function createProviderExecutor(
  provider: AgentEnvironmentProvider,
  profile: AgentProfile,
  ctx: ExecutorContext,
  options: ProviderExecutorOptions,
  placement?: { id: string; digest: string },
): Executor<unknown> {
  const place = environmentPlaceOf(ctx)
  if (place !== undefined) {
    place.expected = true
    provider = place.provider(provider)
  }
  const windowMs = options.capacityRetryWindowMs
  if (windowMs !== undefined && !(typeof windowMs === 'number' && windowMs >= 0))
    throw new ValidationError(
      'providerAsExecutor: capacityRetryWindowMs must be a non-negative number',
    )
  const placementWait = options.firstPlacementWait
  if (
    placementWait !== undefined &&
    placementWait !== 'bounded' &&
    placementWait !== 'until-placed'
  )
    throw new ValidationError(
      "providerAsExecutor: firstPlacementWait must be 'bounded' or 'until-placed'",
    )
  options = { ...options, ...providerOutputOptions(profile, options) }
  if (profile.outputText) {
    if (
      profile.outputSchema !== undefined ||
      options.outputFile !== undefined ||
      options.defaults?.providerOptions?.outputSchema !== undefined
    )
      throw new ValidationError('profile outputText conflicts with another provider output policy')
    options = { ...options, outputFormat: 'json' }
  }
  if (profile.outputSchema !== undefined) {
    if (
      options.outputFile !== undefined ||
      options.defaults?.providerOptions?.outputSchema !== undefined
    ) {
      throw new ValidationError(
        'profile outputSchema conflicts with another provider output policy',
      )
    }
    options = {
      ...options,
      outputFormat: 'json',
      defaults: {
        ...options.defaults,
        providerOptions: {
          ...options.defaults?.providerOptions,
          outputSchema: agentOutputSchema.parse(profile.outputSchema),
        },
      },
    }
  }
  const node = detachedSnapshot(ctx.node, 'provider executor node')
  const retention = retainedExecutorContext(ctx)
  if (
    (options.outputFormat !== undefined || options.outputFile !== undefined) &&
    ((options.outputFormat !== undefined && options.outputFormat !== 'json') ||
      retention?.onEvidence === undefined ||
      options.requireTerminalEvent === false)
  ) {
    throw new ValidationError(
      'providerAsExecutor: structured output requires Runtime-owned durable evidence and a native terminal receipt',
    )
  }
  if (options.outputFormat !== undefined && options.outputFile !== undefined)
    throw new ValidationError(
      'providerAsExecutor: file output is selected by outputFile alone and excludes JSON output',
    )
  if (options.outputFile !== undefined) {
    const policy = AgentFileOutputPolicySchema.parse(options.outputFile)
    options = {
      ...options,
      outputFile: policy,
      defaults: {
        ...options.defaults,
        retain: { paths: [...new Set([...(options.defaults?.retain?.paths ?? []), policy.path])] },
      },
    }
    if (!node || options.validator)
      throw new ValidationError(
        'providerAsExecutor: file output requires a Runtime node and a completion check over retained bytes, not a live-box validator',
      )
  }
  // A manager's stop (an accepted `submit_result`, `stop`, a stop rule) ends its turn: a retained
  // run asks its backend to cancel it, an accepted one only past ACCEPTED_RESULT_GRACE_MS. A run
  // with no retained control could only abort locally and skip the turn's reads, so it runs on.
  const managerStop = readOptionalAbortSignal(ctx, bridgeStopSignalKey, 'provider')
  // The exact bytes this executor hands to `provider.create`. A `profileForCreate` overlay changes
  // them, so the declaration carries the overlaid profile and exact turn execution refuses the run
  // rather than presenting the authored profile as what the provider received.
  const nativeProfile = providerEnvironmentCreateProfile(profile)
  const createProfile = options.profileForCreate?.(nativeProfile) ?? nativeProfile
  if (
    placement &&
    canonicalAgentProfileDigest(createProfile) !== canonicalAgentProfileDigest(nativeProfile)
  ) {
    throw new ValidationError(
      'provider placement: profileForCreate cannot change the selected profile',
    )
  }
  const executionId = retention?.executionId ?? node?.nodeId ?? `provider-run-${randomUUID()}`
  const state = new ProviderExecutorState(ctx.signal, executionId)
  state.fileOutputRequired = options.outputFile !== undefined
  state.pending = admittedEnvironmentId(retention) !== undefined
  const { continued, moneyWait, priorSession } = retention ?? {}
  const kept = moneyWait?.keptEnvironment
  if (continued?.environment !== undefined) {
    const { environment, computer } = continued
    state.environment = place?.environment(environment, provider.name) ?? environment
    state.kept = computer
  } else {
    const known = kept ?? (continued && priorSession)
    if (known !== undefined)
      state.kept = KeptComputer.named(
        provider,
        known,
        continued?.awake ? 'awake' : kept?.stopped ? 'stopped' : 'unsure',
        moneyWait?.files ?? continued?.files,
        (environment) => {
          state.environment = environment
        },
      )
  }
  // The node before it settled its own file.
  if (continued !== undefined) state.fileOutputRequired = false
  state.workspaceControlRef = admittedControlRef(retention)
  state.dispatchedRun = state.workspaceControlRef
  state.providerSessionId = state.workspaceControlRef?.sessionId ?? null
  let executor!: Executor<unknown>
  const scope: ProviderExecutorScope = {
    provider,
    profile,
    createProfile,
    options,
    ctx,
    retention,
    node,
    executionId,
    state,
    controller: new AbortController(),
    nativeControl: createProviderNativeControl(provider, retention, managerStop, state),
    trace: createPushTraceSource({ runId: executionId, openList: retention?.openList }),
    materialization: providerMaterialization(
      provider,
      profile,
      createProfile,
      node,
      executionId,
      retention,
      options,
      placement,
    ),
    continuationTask: LEAF_CONTINUATION_TASK,
    executor: () => executor,
  }
  const { materialization } = scope
  const run = (task: unknown, signal: AbortSignal, recovering = false) =>
    runProviderExecution(scope, task, signal, recovering)
  executor = {
    runtime: options.runtime ?? (provider.name as Runtime),
    ...(options.outputFile !== undefined
      ? {
          withFileOutput: (
            submission: unknown,
            accept: (output: unknown, onAccepted: () => void) => Promise<unknown>,
          ) => {
            const current = state.fileOutput
            if (!current)
              return Promise.reject(
                new ValidationError('file output has no active retained invocation'),
              )
            return current.withSubmission(submission, accept)
          },
        }
      : {}),
    progress: () => (state.waitingNote === undefined ? undefined : { note: state.waitingNote }),
    takesNotes: () => liveSteer(state) !== undefined && harnessTakesNotes(createProfile.harness),
    steersLive: () => liveSteer(state) !== undefined,
    deliver(message) {
      const steer = liveSteer(state)
      if (steer === undefined) return false
      const notice = parseNotice(message)
      const parsed = notice === undefined ? parseInboxMessage(message) : undefined
      if (parsed?.kind === 'mail') return false
      const input =
        notice ??
        (parsed === undefined
          ? undefined
          : { id: parsed.id, text: renderInboxMessages([parsed]), interrupt: parsed.interrupt })
      if (input === undefined) return false
      const callback = (message as Record<string, unknown>)[INBOX_RECEIPT_KEY]
      const messageId = input.id
      const report = (receipt: InboxReceipt) => {
        if (typeof callback === 'function') callback(receipt)
      }
      void steer(
        {
          operationId: messageId,
          message: input.text,
          interrupt: 'interrupt' in input && input.interrupt,
        },
        { signal: state.runSignal },
      )
        .then(
          (ack) => {
            if (ack.status === 'queued' || ack.status === 'replayed') {
              report({ status: 'queued', messageId, attemptId: ack.run.executionId })
            } else {
              report({
                status: 'failed',
                messageId,
                cause:
                  ack.status === 'unsupported' || ack.status === 'not_live'
                    ? 'unavailable'
                    : 'unconfirmed',
                reason: `provider steer returned ${ack.status}`,
              })
            }
          },
          () =>
            report({
              status: 'failed',
              cause: 'unconfirmed',
              messageId,
              reason: 'native steer delivery could not be confirmed',
            }),
        )
        .catch(() => undefined)
      return true
    },
    execute: run,
    recover: (task, signal) => run(task, signal, true),
    executionEnded: (signal) => executionEnded(scope, signal),
    cancel: (request) => cancelExecution(scope, request),
    teardown: (_grace) => teardownExecution(scope),
    heldEnvironments: () => heldEnvironments(scope),
    executionStopped: () => state.harnessStopped && state.currentRun !== undefined,
    heldForContinuation: () => heldForContinuation(scope),
    releaseRetained: scope.nativeControl.withoutRunningHarness((signal) =>
      releaseRetainedExecution(scope, signal),
    ),
    resultArtifact(): ExecutorResult<unknown> {
      if (!state.artifact) {
        throw new ValidationError(
          `providerAsExecutor(${provider.name}): resultArtifact() read before stream drained`,
        )
      }
      return state.artifact
    },
    traceSource: (): TraceSource => scope.trace.source,
    harnessTranscript: (): HarnessTranscriptCapture | undefined => state.harnessTranscript,
    harnessTranscriptSettled: (): Promise<void> => state.transcriptSettled,
  }
  return attestRuntimeOwnedPendingExecutor(
    executor,
    executor.runtime,
    materialization.plannedDeclaration,
    materialization.plannedBinding,
  )
}

/**
 * Whether the admitted execution a recovery would reattach ended by itself. A dispatch whose reply
 * was never journaled left no control reference, but its session was minted for that one turn, so
 * the session's status is the execution's. Nothing is dispatched before the environment admission.
 */
async function executionEnded(
  { provider, retention }: ProviderExecutorScope,
  signal: AbortSignal,
): Promise<boolean> {
  const admitted = retention?.admissions.find((admission) => admission.phase === 'environment')
  if (admitted?.phase !== 'environment') return false
  const controlRef = admittedControlRef(retention)
  const minted = mintRetainedIdentity(admitted.idempotencyKey, admitted.turnId)
  if (
    controlRef === undefined &&
    (minted.sessionId !== admitted.sessionId || minted.executionId !== admitted.executionId)
  )
    throw new Error('its dispatch was not confirmed, and its session also serves other turns')
  const environment = await provider.get?.(admitted.environmentId, { signal })
  if (!environment) throw new Error('retained provider environment is unavailable')
  const session = controlRef
    ? exactSession(environment, controlRef).session
    : environment.session?.(admitted.sessionId, { signal })
  const status = await session?.status({ signal })
  if (status === undefined || status === null || status === 'unknown')
    throw new Error('the provider could not report the execution status')
  return status === 'completed' || status === 'failed' || status === 'expired'
}

/** The steering call of the execution that runs now, or undefined while none can be reached. */
function liveSteer(state: ProviderExecutorState): RetainedRunHandle['steer'] {
  const retained = state.retained
  if (
    !retained?.steer ||
    state.computer !== 'awake' ||
    !state.workspaceRunActive ||
    !state.workspaceControlRef ||
    state.runSignal?.aborted ||
    !sameAgentRunControlRef(retained.controlRef, state.workspaceControlRef)
  )
    return undefined
  return retained.steer.bind(retained)
}

async function cancelExecution(
  scope: ProviderExecutorScope,
  request: ExecutorCancellationRequest,
): Promise<ExecutorCancellation> {
  const { state, provider } = scope
  if (state.computer !== 'awake') {
    scope.controller.abort(
      new RunCancellationReason('scope', request.reason ?? 'cancelled', request.operationId),
    )
    return {
      status: 'accepted',
      effect: 'not_live',
      observedAt: new Date().toISOString(),
      detail: `providerAsExecutor(${provider.name}): no turn runs while its computer sleeps`,
      evidence: {
        operationId: request.operationId,
        ...(state.environment ? { environmentId: state.environment.id } : {}),
      },
    }
  }
  // The handle of an earlier turn cannot stop the turn that is starting now.
  const retained = state.retainedSuperseded ? undefined : state.retained
  if (retained) {
    // A concurrent teardown must preserve the source while the exact stop is unresolved.
    if (!state.harnessStopped) state.workspacePreservationRequired = true
    const target = retained.controlRef
    const acknowledgement = await retained.cancel(request)
    if (
      state.retained === retained &&
      !state.retainedSuperseded &&
      sameControlCoordinates(retained.controlRef, target) &&
      acknowledgement.status !== 'conflict' &&
      (acknowledgement.effect === 'cancelled' || acknowledgement.effect === 'not_live')
    ) {
      state.harnessStopped = true
      state.workspacePreservationRequired = false
    }
    return {
      status:
        acknowledgement.status === 'conflict'
          ? 'rejected'
          : acknowledgement.status === 'replayed'
            ? 'accepted'
            : acknowledgement.status,
      effect: acknowledgement.effect,
      observedAt: acknowledgement.snapshot.observedAt,
      evidence: { operationId: request.operationId, controlRef: target },
      ...(acknowledgement.reason ? { detail: acknowledgement.reason } : {}),
    }
  }
  if (state.pending || state.retainedSuperseded) {
    // The reason marks an explicit cancel: with it, the run is stopped once it is named.
    scope.controller.abort(
      new RunCancellationReason('scope', request.reason ?? 'cancelled', request.operationId),
    )
    return {
      status: 'unknown',
      effect: 'cancel_requested',
      observedAt: new Date().toISOString(),
      detail: `providerAsExecutor(${provider.name}): the provider has not named this turn's run yet, so nothing was asked of it; Runtime stops the run as soon as it is named`,
      evidence: {
        operationId: request.operationId,
        ...(state.environment ? { environmentId: state.environment.id } : {}),
      },
    }
  }
  // The provider streams a turn rather than dispatching a durable run, so this executor holds
  // no exact control reference the provider could cancel against. Aborting the local stream is
  // all Runtime can prove; the environment stays alive for `teardown` to release.
  scope.controller.abort()
  return {
    status: 'unknown',
    effect: 'cancel_requested',
    observedAt: new Date().toISOString(),
    detail: `providerAsExecutor(${provider.name}): the streamed turn carries no durable run reference, so the provider acknowledged nothing`,
    evidence: {
      operationId: request.operationId,
      ...(state.environment ? { environmentId: state.environment.id } : {}),
    },
  }
}

async function teardownExecution(scope: ProviderExecutorScope): Promise<TeardownAnswer> {
  const { state } = scope
  scope.controller.abort()
  // Held for a continuation: the scope releases it (hold ceiling, cancel_worker, join barrier)
  // or hands it to the successor; an ordinary teardown must not destroy it underneath them.
  if (state.holdingForContinuation) {
    return {
      destroyed: false,
      detail: 'environment held for the worker that continues in it',
    }
  }
  // A cancelled execution is not kept for a resume to reconcile, so its harness stops now
  // rather than at root release. Not awaited: teardown acknowledges within a short window,
  // and the release awaits this same stop before it records what it kept.
  if (state.pending && state.computer === 'awake' && state.cancelledExplicitly())
    void scope.nativeControl.stopNativeExecution()
  if (state.pending) {
    return {
      destroyed: false,
      detail: 'retained execution requires reconciliation',
      permanent: true,
    }
  }
  // A failed or timed-out capture keeps the source alive. The shared cleanup promise also
  // means a stream-finally teardown and a caller teardown cannot race two provider deletes.
  return await destroyExecutorEnvironment(scope)
}

function heldEnvironments(scope: ProviderExecutorScope): ReadonlyArray<HeldEnvironment> {
  const { state } = scope
  if (state.destroyed) return []
  // The live handle first; a retained execution whose handle this process never received is
  // still named by its durable admission, which is the id a sweeper deletes.
  const environmentId =
    state.environment?.id ??
    state.retained?.controlRef.environmentId ??
    admittedEnvironmentId(scope.retention) ??
    state.kept?.at.environmentId
  if (environmentId === undefined) return []
  // A source that workspace retention preserved is evidence, kept on purpose.
  const preserved = state.sourcePreservationRequired
  return [
    {
      provider: scope.provider.name,
      environmentId,
      ...(preserved
        ? { keptFor: 'evidence' as const }
        : state.holdingForContinuation
          ? { keptFor: 'continuation' as const }
          : {}),
    },
  ]
}

function heldForContinuation(scope: ProviderExecutorScope): HeldForContinuation | undefined {
  const { state } = scope
  const held = state.environment
  if (!state.holdingForContinuation || held === undefined || state.destroyed) return undefined
  const { kept: computer, currentRun, heldModel } = state
  const released = new AbortController()
  // Only a provider that checks the turn before a new one accepts its name.
  const fenced = held.capabilities?.retainedControl?.previousRun === true
  return {
    provider: scope.provider.name,
    environmentId: held.id,
    continued: {
      environment: held,
      ...(computer === undefined ? {} : { computer }),
    } satisfies ContinuedEnvironment,
    ...(computer === undefined
      ? {}
      : {
          sleep: () => computer.sleep({ place: environmentPlaceOf(scope.ctx) }, released.signal),
          input: {
            ...(heldModel && { modelSelection: heldModel }),
            ...(fenced && currentRun && { previousRun: currentRun }),
          },
        }),
    release: async (signal) => {
      if (!state.holdingForContinuation) return { destroyed: true }
      state.holdingForContinuation = false
      released.abort()
      return await destroyExecutorEnvironment(scope, signal)
    },
    handOver: () => {
      // The successor's executor owns the environment now; this one never destroys it.
      state.holdingForContinuation = false
      state.environment = undefined
      state.destroyed = true
    },
  }
}
