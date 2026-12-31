import {
  type AgentExactRunControlRef,
  AgentExactRunControlRefSchema,
  AgentRunModelChangeAcknowledgementSchema,
  AgentRunModelChangeCapabilitySchema,
  AgentRunModelChangeRequestSchema,
  AgentRunSteerAcknowledgementSchema,
  AgentRunSteerRequestSchema,
  AgentTurnResultSchema,
  agentRunModelChangeAcknowledgementMatchesRequest,
  agentRunSteerAcknowledgementMatchesRequest,
  canonicalCandidateDigest,
  type InteractionAcknowledgement,
  InteractionAcknowledgementSchema,
  InteractionResponseCommandSchema,
  type NativeContextBoundaryProof,
  NativeContextBoundaryProofSchema,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentCapabilities,
  AgentSession,
  AgentSessionStatus,
  AgentTurnResult,
} from '@tangle-network/agent-interface/environment-provider'
import {
  assertBoundaryBinding,
  assertInteractionBinding,
  assertResultBinding,
  assertStableText,
  assertWaitDuration,
  awaitAbortable,
  cancellationRequest,
  copyControlRef,
  delay,
  exactSessionCancel,
  exactSessionResult,
  hasDurableCancel,
  htmlTransportFailure,
  isTerminalSessionStatus,
  RetainedRunProviderContractError,
  sameControlCoordinates,
} from './retained-run-binding'
import { RetainedRunControl } from './retained-run-control'
import { retainedRunEvents } from './retained-run-events'
import {
  beginNativeContinuation,
  executeNativeContinuation,
} from './retained-run-native-continuation'
import type {
  RetainedRunCancellation,
  RetainedRunEffect,
  RetainedRunHandle,
  RetainedRunSnapshot,
} from './retained-run-types'
import { limitTimeoutSignal, runtimeLimitMs } from './runtime-limits'
import { runAbortable } from './supervise/abortable'
import { boundaryAttempt } from './supervise/error-message'
import { cappedDoublingMs } from './supervise/upstream-unavailable'
import { abortError, isAbortError } from './util'

async function snapshot(
  control: RetainedRunControl,
  clock: () => number,
  reason?: string,
  signal?: AbortSignal,
): Promise<RetainedRunSnapshot> {
  if (signal?.aborted) throw abortError(signal.reason)
  control.sync()
  let status: AgentSessionStatus | null
  try {
    status = await awaitAbortable(
      Promise.resolve().then(() => control.session.status({ signal })),
      signal,
    )
  } catch {
    if (signal?.aborted) throw abortError(signal.reason)
    status = 'unknown'
  }
  control.sync()
  const effect: RetainedRunEffect =
    status === 'cancelled'
      ? 'cancelled'
      : status === 'completed' || status === 'failed' || status === 'expired'
        ? 'not_live'
        : 'unknown'
  return {
    runId: control.current.runId,
    controlRef: copyControlRef(control.current),
    status,
    effect,
    observedAt: new Date(clock()).toISOString(),
    ...(reason === undefined ? {} : { reason }),
    ...(signal?.aborted ? { signal: String(signal.reason ?? 'aborted') } : {}),
  }
}

async function retainedStatus(
  control: RetainedRunControl,
  clock: () => number,
  options: Parameters<RetainedRunHandle['status']>[0],
): Promise<RetainedRunSnapshot> {
  const waitMs = options?.waitMs ?? 0
  assertWaitDuration(waitMs, 'retained status wait')
  const initial = await snapshot(control, clock, undefined, options?.signal)
  if (waitMs === 0 || isTerminalSessionStatus(initial.status)) return initial
  const deadline = Date.now() + waitMs
  let current = initial
  while (Date.now() < deadline) {
    await delay(Math.min(25, Math.max(1, deadline - Date.now())), options?.signal)
    current = await snapshot(control, clock, undefined, options?.signal)
    if (current.status !== initial.status || isTerminalSessionStatus(current.status)) {
      return current
    }
  }
  return current
}

async function retainedResult(control: RetainedRunControl) {
  control.sync()
  let candidate: unknown
  try {
    candidate = await exactSessionResult(control.session)
  } catch (error) {
    if (error instanceof RetainedRunProviderContractError) throw error
    // A gateway's HTML error page is a transport failure, not a contract violation (#1203).
    const html = htmlTransportFailure(error)
    if (html) throw html
    throw new RetainedRunProviderContractError(
      error instanceof Error ? error.message : 'provider retained result read failed',
      { code: 'RETAINED_RESULT_READ_FAILED', cause: error },
    )
  }
  const parsed = AgentTurnResultSchema.safeParse(candidate)
  if (!parsed.success) {
    throw new RetainedRunProviderContractError('provider returned an invalid retained result', {
      code: 'RETAINED_RESULT_SCHEMA_INVALID',
      cause: parsed.error,
    })
  }
  control.sync()
  try {
    assertResultBinding(control.current, parsed.data)
  } catch (error) {
    throw new RetainedRunProviderContractError(
      error instanceof Error ? error.message : 'provider returned an unbound retained result',
      { code: 'RETAINED_RESULT_BINDING_INVALID', cause: error },
    )
  }
  return structuredClone(parsed.data)
}

/** The result, or the end of the run once the caller stops waiting for it. */
async function retainedResultOrCancel(
  control: RetainedRunControl,
  clock: () => number,
  { signal, cancelOperationId }: NonNullable<Parameters<RetainedRunHandle['result']>[0]>,
): Promise<AgentTurnResult> {
  assertStableText(cancelOperationId, 'retained cancellation operation id')
  try {
    return await runAbortable(
      () => retainedResult(control),
      signal,
      () => signal.reason,
    )
  } catch (error) {
    if (!signal.aborted) throw error
  }
  let unconfirmed: unknown
  try {
    const limit = limitTimeoutSignal(runtimeLimitMs('native-stop-seconds'))
    const run = copyControlRef(control.current)
    const cancellation = await cancelRetainedRun(control, clock, {
      operationId: cancelOperationId,
      signal: limit,
    })
    const read = () => retainedStatus(control, clock, { signal: limit })
    const effect = await confirmedStop(cancellation, run, read, limit)
    if (effect !== 'cancelled' && effect !== 'not_live')
      unconfirmed = new Error(
        `the provider answered the cancellation ${cancellation.status}, with its effect ${effect}`,
      )
  } catch (cause) {
    unconfirmed = cause
  }
  if (unconfirmed === undefined) throw signal.reason
  throw new AggregateError(
    [signal.reason, unconfirmed],
    'the wait for the retained result was aborted and the end of its run was not confirmed',
  )
}

async function respondToRetainedInteraction(
  environment: AgentEnvironment,
  control: RetainedRunControl,
  capabilities: AgentEnvironmentCapabilities,
  command: Parameters<RetainedRunHandle['respondToInteraction']>[0],
  options: Parameters<RetainedRunHandle['respondToInteraction']>[1],
): Promise<InteractionAcknowledgement> {
  const { session } = control
  control.sync()
  const exactCommand = InteractionResponseCommandSchema.parse(command)
  assertInteractionBinding(control.current, exactCommand)
  if (
    capabilities.interactions?.replay !== true ||
    capabilities.interactions.responseIdempotency !== true
  ) {
    throw new Error(
      `provider "${control.current.provider}" does not promise retry-safe interaction responses`,
    )
  }
  const respond = session.respondToInteraction ?? environment.respondToInteraction
  if (!respond) {
    throw new Error(`provider "${control.current.provider}" does not support interaction responses`)
  }
  const acknowledgement = InteractionAcknowledgementSchema.parse(
    await awaitAbortable(
      Promise.resolve().then(() =>
        respond.call(session.respondToInteraction ? session : environment, exactCommand, options),
      ),
      options?.signal,
    ),
  )
  control.sync()
  if (
    acknowledgement.operationId !== exactCommand.operationId ||
    acknowledgement.commandDigest !== exactCommand.commandDigest ||
    canonicalCandidateDigest(acknowledgement.binding) !==
      canonicalCandidateDigest(exactCommand.binding)
  ) {
    throw new Error('provider returned an interaction acknowledgement for another command')
  }
  return structuredClone(acknowledgement)
}

async function retainedContextBoundary(
  control: RetainedRunControl,
  options: Parameters<RetainedRunHandle['contextBoundary']>[0],
): Promise<NativeContextBoundaryProof | null> {
  const { session } = control
  control.sync()
  if (!session.contextBoundary) return null
  const proof = await awaitAbortable(
    Promise.resolve().then(() => session.contextBoundary!(options)),
    options?.signal,
  )
  control.sync()
  if (proof === null) return null
  const exactProof = NativeContextBoundaryProofSchema.parse(proof)
  assertBoundaryBinding(control.current, exactProof)
  return structuredClone(exactProof)
}

async function cancelRetainedRun(
  control: RetainedRunControl,
  clock: () => number,
  options: Parameters<RetainedRunHandle['cancel']>[0],
): Promise<RetainedRunCancellation> {
  control.sync()
  assertStableText(options.operationId, 'retained cancellation operation id')
  if (options.reason !== undefined) assertStableText(options.reason, 'retained cancellation reason')
  if (options.signal?.aborted) throw abortError(options.signal.reason)
  if (!hasDurableCancel(control.session)) {
    throw new Error(
      `provider "${control.current.provider}" does not expose durable cancellation operations`,
    )
  }
  const request = cancellationRequest(control.current, options.operationId, options.reason)
  let effect: RetainedRunEffect = 'unknown'
  let providerStatus: RetainedRunCancellation['status'] = 'unknown'
  let signal = options.signal
  let current: RetainedRunSnapshot
  let refusals = 0
  for (;;) {
    try {
      const acknowledgement = await exactSessionCancel(control.session, request, { signal })
      effect = acknowledgement.effect
      providerStatus = acknowledgement.status
      current = await snapshot(control, clock, options.reason, signal)
      break
    } catch (error) {
      if (error instanceof RetainedRunProviderContractError || isAbortError(error)) throw error
      const refusal = boundaryAttempt(++refusals, 'refused', 0, error)
      const restarting = refusal.status === 503 || refusal.code === 'HOST_AGENT_RESTARTING'
      // The provider can fail before accepting the request or while returning its answer.
      // Only a provider acknowledgement establishes the operation's acceptance.
      if (restarting && refusals === 1) {
        const timeout = limitTimeoutSignal(runtimeLimitMs('native-stop-seconds'))
        signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
      }
      current = await snapshot(control, clock, options.reason, signal)
      if (!sameControlCoordinates(request.run, current.controlRef)) break
      if (restarting && !isTerminalSessionStatus(current.status)) {
        await delay(
          Math.max(refusal.retryAfterMs ?? 0, cappedDoublingMs(refusals, 1_000, 30_000)),
          signal,
        )
        current = await snapshot(control, clock, options.reason, signal)
        if (!sameControlCoordinates(request.run, current.controlRef)) break
        if (
          current.status === 'running' ||
          current.status === 'pending' ||
          current.status === 'provisioning'
        ) {
          continue
        }
      }
      if (isTerminalSessionStatus(current.status)) {
        effect =
          current.status === 'cancelled' || current.status === 'stopped' ? 'cancelled' : 'not_live'
      }
      break
    }
  }
  return structuredClone({
    operationId: options.operationId,
    requestDigest: request.requestDigest,
    status: providerStatus,
    effect,
    snapshot: { ...current, effect },
    ...(options.reason === undefined ? {} : { reason: options.reason }),
    ...(options.signal?.aborted ? { signal: String(options.signal.reason ?? 'aborted') } : {}),
  })
}

/** How often a stop the provider accepted asynchronously reads the run's status. */
const STOP_STATUS_POLL_MS = 1_000

/** What a cancellation came to. An asynchronous provider acknowledges the request before the process
 *  ends, and only a terminal status proves it stopped, so wait for one until `signal`. */
export async function confirmedStop(
  { status, effect }: Pick<RetainedRunCancellation, 'status' | 'effect'>,
  run: AgentExactRunControlRef,
  read: () => Promise<RetainedRunSnapshot>,
  signal: AbortSignal,
): Promise<RetainedRunEffect> {
  if (status === 'conflict') return 'unknown'
  if (effect !== 'cancel_requested') return effect
  for (;;) {
    await delay(STOP_STATUS_POLL_MS, signal)
    const current = await read()
    if (!sameControlCoordinates(run, current.controlRef)) return 'unknown'
    // Any terminal status ends the run. After an accepted stop, `cancelled` or `stopped` is that
    // stop; `completed`, `failed` and `expired` say the run ended on its own first.
    if (isTerminalSessionStatus(current.status))
      return current.status === 'cancelled' || current.status === 'stopped'
        ? 'cancelled'
        : 'not_live'
  }
}

export function createRetainedRunHandle(
  environment: AgentEnvironment,
  session: AgentSession,
  initialControlRef: AgentExactRunControlRef,
  capabilities: AgentEnvironmentCapabilities,
  now: (() => number) | undefined,
): RetainedRunHandle {
  const clock = now ?? Date.now
  const measuredCapabilities = structuredClone(capabilities)
  const control = new RetainedRunControl(session, initialControlRef)
  const steerRun = session.steerRun?.bind(session)
  return {
    get controlRef() {
      control.sync()
      return copyControlRef(control.current)
    },
    get capabilities() {
      return structuredClone(measuredCapabilities)
    },
    ...(environment.retainFileOutput && measuredCapabilities.workspace?.retainFileOutput === true
      ? {
          retainFileOutput: async (
            ...args: Parameters<NonNullable<AgentEnvironment['retainFileOutput']>>
          ) => {
            control.sync()
            if (!sameControlCoordinates(control.current, args[0].controlRef))
              return {
                status: 'unavailable' as const,
                reason: 'original retained execution is no longer current',
              }
            return environment.retainFileOutput!(...args)
          },
        }
      : {}),
    async modelChangeCapability(run, options) {
      const expected = AgentExactRunControlRefSchema.parse(run)
      options?.signal?.throwIfAborted()
      control.sync()
      if (!sameControlCoordinates(expected, control.current)) return undefined
      const observed = await session.modelChangeCapability?.(expected, options)
      options?.signal?.throwIfAborted()
      control.sync()
      if (observed === undefined || !sameControlCoordinates(expected, control.current))
        return undefined
      const capability = AgentRunModelChangeCapabilitySchema.parse(observed)
      if (!sameControlCoordinates(expected, capability.run))
        throw new RetainedRunProviderContractError(
          'provider returned a model capability for another execution',
          {
            code: 'RETAINED_MODEL_CAPABILITY_MISMATCH',
          },
        )
      return capability
    },
    async changeModel(input, options) {
      const request = AgentRunModelChangeRequestSchema.parse(input)
      options?.signal?.throwIfAborted()
      control.sync()
      const current = sameControlCoordinates(request.run, control.current)
      if (!current || !session.changeRunModel) {
        return {
          operationId: request.operationId,
          run: request.run,
          requestDigest: canonicalCandidateDigest(request),
          status: current ? 'unsupported' : 'not_live',
          modelChange: { model: request.modelChange.model, boundary: 'unsupported' },
        }
      }
      const ack = AgentRunModelChangeAcknowledgementSchema.parse(
        await session.changeRunModel(request, options),
      )
      if (!agentRunModelChangeAcknowledgementMatchesRequest(request, ack))
        throw new RetainedRunProviderContractError(
          'provider returned an unrelated model change receipt',
          {
            code: 'RETAINED_MODEL_CHANGE_RECEIPT_MISMATCH',
          },
        )
      return ack
    },
    ...(steerRun
      ? ({
          async steer(input, options) {
            control.sync()
            const request = AgentRunSteerRequestSchema.parse({ ...input, run: control.current })
            const ack = AgentRunSteerAcknowledgementSchema.parse(await steerRun(request, options))
            if (!agentRunSteerAcknowledgementMatchesRequest(request, ack))
              throw new RetainedRunProviderContractError(
                'provider returned an unrelated steer receipt',
                {
                  code: 'RETAINED_STEER_RECEIPT_MISMATCH',
                },
              )
            return ack
          },
        } satisfies Pick<RetainedRunHandle, 'steer'>)
      : {}),
    status: (options) => retainedStatus(control, clock, options),
    events: (options) => {
      control.sync()
      return retainedRunEvents(session, copyControlRef(control.current), options, clock)
    },
    result: (options) =>
      options === undefined
        ? retainedResult(control)
        : retainedResultOrCancel(control, clock, options),
    respondToInteraction: (command, options) =>
      respondToRetainedInteraction(environment, control, measuredCapabilities, command, options),
    contextBoundary: (options) => retainedContextBoundary(control, options),
    beginNativeContinuation: (request, turn) =>
      beginNativeContinuation(control, measuredCapabilities, request, turn),
    continueNative: (request, turn) =>
      executeNativeContinuation(control, measuredCapabilities, request, turn),
    cancel: (options) => cancelRetainedRun(control, clock, options),
  }
}
