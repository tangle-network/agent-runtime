import { isRecord } from '@tangle-network/agent-core'
import {
  type AgentExactRunControlRef,
  AgentExactRunControlRefSchema,
  type AgentNativeContextContinuationResult,
  type AgentRunCancellationAcknowledgement,
  AgentRunCancellationAcknowledgementSchema,
  type AgentRunCancellationRequest,
  AgentRunCancellationRequestSchema,
  agentRunCancellationAcknowledgementMatchesRequest,
  agentRunCancellationRequestDigest,
  type InteractionResponseCommand,
  type NativeContextBoundaryProof,
  type StreamEvent,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentSession,
  AgentSessionStatus,
  AgentTurnResult,
} from '@tangle-network/agent-interface/environment-provider'
import { BackendTransportError } from '../errors'
import { runAbortable } from './supervise/abortable'
import { armDeadlineTimer } from './supervise/deadline'
import { abortError } from './util'

export function exactSession(
  environment: AgentEnvironment,
  controlRef: AgentExactRunControlRef,
): { session: AgentSession; controlRef: AgentExactRunControlRef } {
  if (environment.id !== controlRef.environmentId || environment.provider !== controlRef.provider) {
    throw new Error('provider reconstructed a different retained environment')
  }
  if (!environment.session || !controlRef.sessionId) {
    throw new Error('retained run control requires a provider session id')
  }
  const session = environment.session(controlRef.sessionId, { controlRef })
  if (session.id !== controlRef.sessionId) {
    throw new Error('provider reconstructed a different session')
  }
  if (session.controlRef === undefined) {
    throw new Error('provider session did not return its provider-owned run control reference')
  }
  const currentControlRef = AgentExactRunControlRefSchema.parse(session.controlRef)
  if (!sameAgentRunControlRef(currentControlRef, controlRef)) {
    throw new Error('provider session reconstructed a different retained session')
  }
  return { session, controlRef: currentControlRef }
}

/** The provider returned a different session than the one this execution admitted. A lost
 *  reply, which keeps the same coordinates and no session, is not this case. */
const replacedSessionMessage = new Set([
  'provider reconstructed a different retained environment',
  'provider reconstructed a different session',
  'provider session reconstructed a different retained session',
  'provider session returned a different exact run control reference',
])

export function retainedSessionReplaced(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current = error
  for (let depth = 0; depth < 8 && current !== undefined && !seen.has(current); depth += 1) {
    seen.add(current)
    if (current instanceof Error && replacedSessionMessage.has(current.message)) return true
    current = current instanceof Error ? current.cause : undefined
  }
  return false
}

export { sameAgentRunControlRef as sameControlCoordinates }

export function freezeControlRef(controlRef: AgentExactRunControlRef): AgentExactRunControlRef {
  return Object.freeze({ ...AgentExactRunControlRefSchema.parse(controlRef) })
}

export function copyControlRef(controlRef: AgentExactRunControlRef): AgentExactRunControlRef {
  return { ...controlRef }
}

export function exactControlRef(
  candidate: unknown,
  expected: { provider: string; environmentId: string; sessionId: string },
): AgentExactRunControlRef {
  if (!candidate) throw new Error('provider dispatch returned no durable run control reference')
  const controlRef = AgentExactRunControlRefSchema.parse(candidate)
  if (
    controlRef.provider !== expected.provider ||
    controlRef.environmentId !== expected.environmentId ||
    controlRef.sessionId !== expected.sessionId
  ) {
    throw new Error('provider dispatch returned control coordinates for another run')
  }
  return controlRef
}

export function exactContinuedControlRef(
  candidate: AgentExactRunControlRef,
  initial: AgentExactRunControlRef,
): AgentExactRunControlRef {
  const controlRef = AgentExactRunControlRefSchema.parse(candidate)
  if (
    controlRef.provider !== initial.provider ||
    controlRef.environmentId !== initial.environmentId ||
    controlRef.sessionId !== initial.sessionId
  ) {
    throw new Error('provider continuation advanced to another retained session')
  }
  if (controlRef.runId === initial.runId && controlRef.executionId === initial.executionId) {
    throw new Error('provider continuation did not return a new exact run execution')
  }
  return controlRef
}

export function assertInteractionBinding(
  controlRef: AgentExactRunControlRef,
  command: InteractionResponseCommand,
): void {
  // This digest identifies the interaction request, not the retained turn.
  // The inner provider can differ from the outer control provider. The provider validates
  // the unchanged binding against its durable interaction record.
  if (
    command.binding.runId !== controlRef.runId ||
    command.binding.environmentId !== controlRef.environmentId ||
    command.binding.sessionId !== controlRef.sessionId ||
    command.binding.executionId !== controlRef.executionId
  ) {
    throw new Error('interaction response command does not target this retained run')
  }
}

export function assertBoundaryBinding(
  controlRef: AgentExactRunControlRef,
  proof: NativeContextBoundaryProof,
): void {
  if (
    proof.runId !== controlRef.runId ||
    proof.provider !== controlRef.provider ||
    proof.environmentId !== controlRef.environmentId ||
    proof.sessionId !== controlRef.sessionId ||
    proof.executionId !== controlRef.executionId ||
    proof.requestDigest !== controlRef.requestDigest
  ) {
    throw new Error('native context proof does not identify this retained run')
  }
}

export function assertSequence(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`)
  }
}

export function assertResultBinding(
  controlRef: AgentExactRunControlRef,
  result: AgentTurnResult,
): void {
  if (result.sessionId !== controlRef.sessionId) {
    throw new Error('provider returned a result for another retained session')
  }
  const metadata = result.metadata
  if (controlRef.executionId !== undefined && metadata?.executionId !== controlRef.executionId) {
    throw new Error('provider returned a result for another retained execution')
  }
  if (metadata?.runId !== controlRef.runId) {
    throw new Error('provider returned a result for another retained run')
  }
  if (metadata?.requestDigest !== controlRef.requestDigest) {
    throw new Error('provider returned a result for another retained request')
  }
}

interface ExactCancelOptions {
  readonly signal?: AbortSignal
}

export class RetainedRunProviderContractError extends Error {
  readonly code: string
  /**
   * The provider's own answer when it refused a native continuation: its status (for example
   * `boundary_mismatch`), message and actual boundary. A refused operation is final for its
   * operation id; resending it returns the same refusal.
   */
  readonly acknowledgement?: AgentNativeContextContinuationResult['acknowledgement']

  constructor(
    message: string,
    options: {
      readonly code?: string
      readonly cause?: unknown
      readonly acknowledgement?: AgentNativeContextContinuationResult['acknowledgement']
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'RetainedRunProviderContractError'
    this.code = options.code ?? 'RETAINED_RUN_PROVIDER_CONTRACT_ERROR'
    if (options.acknowledgement !== undefined) {
      this.acknowledgement = structuredClone(options.acknowledgement)
    }
  }
}

const HTML_PAGE_START = /^<!doctype html|^<html|^<body/i

/** A gateway's HTML error page that reached a retained-run read as the failure text: a replay
 *  endpoint behind Cloudflare answers 5xx with markup, which is a transport failure (retry,
 *  outage window), never a contract violation inviting reconciliation of an execution that never
 *  started (#1203). Extracts the printed HTTP status and a bounded, tag-free excerpt. */
export function htmlTransportFailure(error: unknown): BackendTransportError | undefined {
  if (!(error instanceof Error)) return undefined
  const text = error.message ?? ''
  if (!HTML_PAGE_START.test(text.trim())) return undefined
  const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1]?.trim()
  const headline =
    title ??
    text
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const status = /\b([45]\d\d)\b/.exec(headline)?.[1]
  const excerpt = headline.slice(0, 200)
  return new BackendTransportError(
    'provider',
    `provider answered an HTML error page${status === undefined ? '' : ` (HTTP ${status})`}: ${excerpt}`,
    {
      ...(status === undefined ? {} : { status: Number(status) }),
      body: excerpt,
      cause: error,
    },
  )
}

export function cancellationRequest(
  controlRef: AgentExactRunControlRef,
  operationId: string,
  reason?: string,
): AgentRunCancellationRequest {
  const material = {
    operationId,
    run: AgentExactRunControlRefSchema.parse(controlRef),
    ...(reason === undefined ? {} : { reason }),
  }
  return AgentRunCancellationRequestSchema.parse({
    ...material,
    requestDigest: agentRunCancellationRequestDigest(material),
  })
}

export async function exactSessionCancel(
  session: AgentSession,
  request: AgentRunCancellationRequest,
  options: ExactCancelOptions,
): Promise<AgentRunCancellationAcknowledgement> {
  if (!session.cancelRun) {
    throw new Error('provider session does not expose durable cancellation operations')
  }
  const acknowledgement: unknown = await awaitAbortable(
    Promise.resolve().then(() => {
      if (options.signal?.aborted) throw abortError(options.signal.reason)
      return session.cancelRun!(request, options)
    }),
    options.signal,
  )
  let exactAcknowledgement: AgentRunCancellationAcknowledgement
  try {
    exactAcknowledgement = AgentRunCancellationAcknowledgementSchema.parse(acknowledgement)
  } catch {
    throw new RetainedRunProviderContractError(
      'provider returned an invalid retained cancellation acknowledgement',
    )
  }
  if (!agentRunCancellationAcknowledgementMatchesRequest(request, exactAcknowledgement)) {
    throw new RetainedRunProviderContractError(
      'provider returned a retained cancellation acknowledgement for another request',
    )
  }
  return exactAcknowledgement
}

export function hasDurableCancel(session: AgentSession): boolean {
  return typeof session.cancelRun === 'function'
}

export async function awaitAbortable<T>(
  work: PromiseLike<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return await work
  // Work already running stays observed when the signal fired first.
  if (signal.aborted) void Promise.resolve(work).catch(() => undefined)
  return await runAbortable(
    () => Promise.resolve(work),
    signal,
    () => abortError(signal.reason),
  )
}

export async function exactSessionResult(session: AgentSession): Promise<AgentTurnResult> {
  return session.result()
}

export function assertEventBinding(
  source: AgentEnvironmentEvent,
  controlRef: AgentExactRunControlRef,
): void {
  const transport = isRecord(source) ? source : undefined
  const payload = isRecord(source.data) ? source.data : undefined
  const providerEvent = isRecord(source.providerEvent) ? source.providerEvent : undefined
  const bindings = [
    { value: transport, checkSessionId: true },
    {
      value: payload,
      // The canonical session.updated payload identifies the harness-native chat.
      // It is event content, not the retained provider session coordinate.
      checkSessionId: source.type !== 'session.updated',
    },
    { value: providerEvent, checkSessionId: true },
  ]
  for (const { value, checkSessionId } of bindings) {
    if (value === undefined) continue
    if (value.runId !== undefined && value.runId !== controlRef.runId) {
      throw new Error('provider returned an event for another retained run')
    }
    if (value.executionId !== undefined && value.executionId !== controlRef.executionId) {
      throw new Error('provider returned an event for another retained execution')
    }
    if (
      checkSessionId &&
      value.sessionId !== undefined &&
      value.sessionId !== controlRef.sessionId
    ) {
      throw new Error('provider returned an event for another retained session')
    }
  }
}

/** Validate the retained coordinates. The nested provider names the inner adapter. */
export function assertCanonicalEventBinding(
  controlRef: AgentExactRunControlRef,
  event: StreamEvent,
): void {
  if (event.type !== 'interaction') return
  const binding = event.request.binding
  if (
    binding.runId !== controlRef.runId ||
    binding.environmentId !== controlRef.environmentId ||
    binding.sessionId !== controlRef.sessionId ||
    binding.executionId !== controlRef.executionId ||
    binding.interactionId !== event.request.id
  ) {
    throw new Error('provider returned an interaction for another retained execution')
  }
}

export function assertStableText(value: string, label: string): void {
  if (value.length === 0 || value.trim() !== value) {
    throw new Error(`${label} must be non-empty and have no outer whitespace`)
  }
}

export function assertWaitDuration(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`)
  }
}

/**
 * Whether a session can still change state.
 *
 * Exhaustive over `AgentSessionStatus` by construction: the map below is `satisfies
 * Record<AgentSessionStatus, boolean>`, so a member added upstream fails to compile here instead of
 * being silently classified as non-terminal. Written as a boolean chain, `stopped` was missing —
 * and a `status({ waitMs })` call on an already-stopped session then polled every 25 ms for the
 * whole wait before returning the answer it already had at the first snapshot.
 *
 * `unknown` is deliberately NOT terminal: it says the provider could not tell us, which is the one
 * state where continuing to poll is the point. That differs from
 * `sandboxSessionStatusFromAgentSessionStatus`, which projects `unknown` to `failed` because a run
 * RESULT must never claim success without proof — a different question about the same word.
 */
const sessionStatusIsTerminal = {
  pending: false,
  provisioning: false,
  running: false,
  unknown: false,
  stopped: true,
  completed: true,
  cancelled: true,
  failed: true,
  expired: true,
} satisfies Record<AgentSessionStatus, boolean>

export function isTerminalSessionStatus(status: AgentSessionStatus | null): boolean {
  return status !== null && sessionStatusIsTerminal[status]
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason))
  return new Promise((resolveDelay, rejectDelay) => {
    const clearTimer = armDeadlineTimer(ms, finish, true)
    function finish() {
      signal?.removeEventListener('abort', onAbort)
      resolveDelay()
    }
    function onAbort() {
      clearTimer()
      signal?.removeEventListener('abort', onAbort)
      rejectDelay(abortError(signal?.reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
