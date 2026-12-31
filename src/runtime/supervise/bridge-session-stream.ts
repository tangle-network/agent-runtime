import { randomUUID } from 'node:crypto'
import type { AgentProfile, AgentProfileMcpServer } from '@tangle-network/agent-interface'
import { BackendTransportError, ValidationError } from '../../errors'
import { dollarLimitPricingRefusal } from '../../pricing/router-prices'
import { defaultRedactor } from '../../redact'
import { NATIVE_STOP_UNCONFIRMED } from '../environment-close-answer'
import { mergeObservedModelIdentity, reportedServedModel } from '../model-identity'
import { runtimeLimitCount, runtimeLimitMs } from '../runtime-limits'
import { linkAbort, runAbortable } from './abortable'
import {
  type ResolvedBridgeModelCredential,
  type ResolvedBridgeSeam,
  resolveBridgeModelCredential,
} from './bridge-config'
import type { BridgeObservation } from './bridge-executor'
import type { BridgeProfileMaterializationReceipt, BridgeStreamChunk } from './bridge-protocol'
import {
  BridgeSessionLedger,
  openBridgeHarnessStore,
  readHarnessStoreDelta,
} from './bridge-session-ledger'
import {
  type ActiveBridgeRun,
  assertBridgeExecutionCapabilities,
  type BridgeRunEnding,
  cancelBridgeRunToTerminal,
  reconnectBackoff,
  requestBridgeRunCancellation,
  streamDurableBridgeRun,
} from './bridge-transport'
import { BridgeTurnSignals } from './bridge-turn-signals'
import { armSilenceTimer } from './deadline'
import { HarnessTurnFailedError } from './driver-attempt-evidence'
import type { Inbox, InboxLease } from './inbox'
import { LEAF_CONTINUATION_TASK } from './leaf-continuation'
import { describeToolArgs } from './progress'
import { RetainedExecutionPendingError } from './retained-executor'
import { recordSubscriptionUsage } from './subscription-usage'
import { taskToPrompt } from './task-prompt'
import type { createToolTraceRecorder } from './trace-source'
import type { ExecutorResult, UsageEvent } from './types'

interface StreamBridgeArgs {
  task: unknown
  signal: AbortSignal
  /** Completion request from a Runtime-owned driver. It stops future turns after the current one. */
  stopSignal?: AbortSignal
  /** Runtime-owned MCP servers mounted for the run, outside the bound AgentProfile. */
  runtimeAttachments?: Readonly<Record<string, AgentProfileMcpServer>>
  /** Secrets those attachments reference; the bridge keeps them in memory, out of its run record. */
  runtimeEnv?: Readonly<Record<string, string>>
  profile: AgentProfile
  seam: ResolvedBridgeSeam
  sessionId: string
  maxTurns: number
  maxUsd?: number
  /** A dollar limit above this node covers its turns. */
  underDollarLimit?: boolean
  maxReconnects: number
  /** Trace request headers ({@link workerTraceHeaders}); empty when the run records no spans. */
  traceHeaders: Readonly<Record<string, string>>
  inbox: Inbox
  controller: AbortController
  activeRuns: Map<string, ActiveBridgeRun>
  /** The live read-model `progress()` answers from; the turn loop is its only writer. */
  observation: BridgeObservation
  openTraceTurn: ReturnType<typeof createToolTraceRecorder>['openTurn']
  onProviderAttemptStart: () => void
  onProviderDispatchNotStarted: () => void
  onProviderModel: (model: string) => void
  onProviderIdentityConflict: () => void
  onArtifact: (a: ExecutorResult<unknown>) => void
  onProfileMaterialization: (receipt: BridgeProfileMaterializationReceipt) => void
}

/** Resumable cli-bridge loop. Later turns fire only for a folded steer, on the same session. */
export async function* streamBridgeSession(args: StreamBridgeArgs): AsyncIterable<UsageEvent> {
  const { seam, inbox, observation } = args
  const started = Date.now()
  const external = linkAbort(args.signal, args.controller.signal).signal
  const ledger = new BridgeSessionLedger()
  // Opened before turn 0 and baselined, so rows this run did not write credit nothing.
  const harnessStore = openBridgeHarnessStore(seam.harnessStore)
  if (harnessStore) await readHarnessStoreDelta(harnessStore, observation)

  // Turn 0 is the task; later turns carry the folded steer/answer on the SAME session.
  const task = taskToPrompt(args.task)
  let nextPrompt: string | undefined = task
  // Committed once the bridge streams the run; a turn that fails before then returns them.
  let lease: InboxLease | undefined
  let silencesInARow = 0
  // The failure of a turn that ended on a silent model, until a later turn answers for it.
  let unanswered: HarnessTurnFailedError | undefined
  // Whether the harness has streamed anything, so its session holds the task.
  let taskTaken = false
  for (let t = 0; args.maxTurns === 0 || t < args.maxTurns; ) {
    lease?.release()
    if (args.stopSignal?.aborted) {
      observation.note = 'settled after completion request'
      break
    }
    if (
      args.profile.model?.metadata?.credentialSource === 'subscription' &&
      ledger.subscriptionLimitReached(args.maxUsd)
    ) {
      observation.note = 'subscription dollar budget exhausted'
      break
    }
    // Take queued down-messages; on turns > 0 they ARE the prompt (resume content).
    const turnLease = inbox.take()
    lease = turnLease
    const folded = foldTurnMessages(turnLease, inbox, observation)
    if (folded !== undefined) {
      nextPrompt = nextPrompt ? `${nextPrompt}\n\n${folded}` : folded
    }
    if (nextPrompt === undefined) break
    observation.note = `turn ${t}`

    // Only the new task or steer. The standing prompt is materialized once.
    const messages: Array<{ role: string; content: string }> = []
    messages.push({ role: 'user', content: nextPrompt })
    nextPrompt = undefined

    // Per-turn signal: external teardown/abort OR a forceful interrupt steer.
    const signals = new BridgeTurnSignals(external, inbox.freshInterrupt(), seam)
    const preflight = await preflightBridgeTurn(args, signals, ledger.turns)
    if (preflight.kind === 'stopped') break
    if (preflight.kind === 'interrupted') continue
    args.onProviderAttemptStart()

    const callsBefore = ledger.toolCalls.length
    const { activeRun, interrupted, silence } = yield* streamBridgeTurn(args, {
      ledger,
      signals,
      turnLease,
      harnessStore,
      messages,
      initialModelCredential: preflight.credential,
      external,
    })
    unanswered = silence
    taskTaken ||= activeRun.lastEventId > 0
    ledger.turns += 1
    t += 1
    observation.turns = ledger.turns
    observation.activity.push({ at: Date.now(), kind: 'turn', label: `turn ${ledger.turns}` })
    yield* settleBridgeUsage(args, ledger, activeRun, harnessStore)
    yield { kind: 'iteration' }
    if (!interrupted && silence === undefined) {
      if (ledger.turn.text) ledger.lastText = ledger.turn.text
      ledger.lastFinalOutput = ledger.turn.finalOutput
    }

    if (silence !== undefined) {
      // Counted as the other executors count refusals: a turn that did work starts the count again.
      const worked = ledger.turn.text !== '' || ledger.toolCalls.length > callsBefore
      silencesInARow = worked ? 1 : silencesInARow + 1
      if (silencesInARow >= runtimeLimitCount('same-cause-attempts')) break
      nextPrompt = taskTaken ? LEAF_CONTINUATION_TASK : task
      observation.note = `turn ${ledger.turns} ended on a silent model, continuing`
      continue
    }
    silencesInARow = 0
    if (interrupted) {
      observation.note = `turn ${ledger.turns} interrupted, resuming`
      continue
    }

    if (args.stopSignal?.aborted) {
      observation.note = 'settled after completion request'
      break
    }

    // An unread authority steer becomes the next turn. Peer mail must not hold the worker open.
    if (inbox.pendingAuthority() === 0) break
  }

  // The turn, dollar or silence limit left no turn to go on in, so the work is not done.
  if (unanswered !== undefined) throw unanswered
  observation.note = 'settled'
  args.onArtifact(ledger.artifact(args.sessionId, started, seam.outputFormat))
}

/** The folded text of the messages this turn took, noted on the activity log; none when empty. */
function foldTurnMessages(
  turnLease: InboxLease,
  inbox: Inbox,
  observation: BridgeObservation,
): string | undefined {
  const pending = turnLease.messages
  if (!pending.length) return undefined
  const folded = inbox.fold(pending)
  for (const m of pending) {
    observation.activity.push({
      at: Date.now(),
      kind: 'note',
      // A peer message must not read as a supervisor steer in `observe_agent`'s activity.
      label: m.kind === 'mail' ? 'peer-mail' : m.interrupt ? 'steer' : 'follow-up',
      detail: m.text.length > 80 ? `${m.text.slice(0, 77)}...` : m.text,
    })
  }
  return folded
}

type BridgePreflight =
  | { readonly kind: 'ready'; readonly credential: ResolvedBridgeModelCredential | undefined }
  | { readonly kind: 'stopped' }
  | { readonly kind: 'interrupted' }

/** Prove the bridge can accept the turn before a remote run id. A refusal dispatches nothing. */
async function preflightBridgeTurn(
  args: StreamBridgeArgs,
  signals: BridgeTurnSignals,
  turns: number,
): Promise<BridgePreflight> {
  const { seam, observation } = args
  let initialModelCredential: ResolvedBridgeModelCredential | undefined
  const preflightSignal =
    args.stopSignal === undefined
      ? signals.controller.signal
      : AbortSignal.any([signals.controller.signal, args.stopSignal])
  try {
    if (
      (args.maxUsd !== undefined || args.underDollarLimit) &&
      args.profile.model?.metadata?.credentialSource === 'subscription'
    ) {
      const refusal = dollarLimitPricingRefusal(seam.providerModel)
      if (refusal) throw new ValidationError(refusal)
    }
    const route = await assertBridgeExecutionCapabilities(
      seam,
      preflightSignal,
      args.runtimeAttachments !== undefined,
    )
    if (route.toolCallSpans) signals.boundSilence(runtimeLimitMs('model-silence-seconds'))
    if (preflightSignal.aborted) {
      throw new DOMException('bridgeExecutor: aborted before bridge dispatch', 'AbortError')
    }
    initialModelCredential = await runAbortable(
      () => resolveBridgeModelCredential(seam.modelCredential, 'bridgeExecutor'),
      preflightSignal,
      'bridgeExecutor: credential preflight aborted',
    )
    if (preflightSignal.aborted) {
      throw new DOMException('bridgeExecutor: aborted before bridge dispatch', 'AbortError')
    }
  } catch (error) {
    if (args.stopSignal?.aborted) {
      signals.cleanup()
      observation.note = 'settled after completion request'
      return { kind: 'stopped' }
    }
    const interruptedBeforeDispatch =
      signals.interrupt.aborted && !args.signal.aborted && !args.controller.signal.aborted
    try {
      args.onProviderAttemptStart()
      args.onProviderDispatchNotStarted()
    } finally {
      signals.cleanup()
    }
    if (interruptedBeforeDispatch) {
      observation.note = `turn ${turns + 1} interrupted before dispatch, resuming`
      return { kind: 'interrupted' }
    }
    throw error
  }
  if (args.stopSignal?.aborted) {
    observation.note = 'settled after completion request'
    signals.cleanup()
    return { kind: 'stopped' }
  }
  return { kind: 'ready', credential: initialModelCredential }
}

/** Preserve partial accounting on the error path as well as normal completion. */
async function* settleBridgeUsage(
  args: StreamBridgeArgs,
  ledger: BridgeSessionLedger,
  activeRun: ActiveBridgeRun,
  harnessStore: ReturnType<typeof openBridgeHarnessStore>,
  failed = false,
): AsyncGenerator<UsageEvent> {
  const inference = activeRun.profileMaterialization?.inference?.observation
  const credentialSource = args.profile.model?.metadata?.credentialSource
  const codexTerminalMatched =
    args.profile.harness === 'codex' && credentialSource === 'subscription'
      ? activeRun.terminal &&
        inference !== undefined &&
        inference.accountingMatched &&
        inference.inFlightRequests === 0 &&
        inference.usageReceipts >= inference.generationRequests
      : undefined
  let receiptIndex = ledger.subscriptionTurns.length
  for await (const event of ledger.settleTurn(
    inference?.usage,
    harnessStore,
    args.observation,
    args.seam.providerModel,
    credentialSource,
    codexTerminalMatched,
    failed,
  )) {
    if (event.kind === 'subscription-turn') {
      receiptIndex += 1
      recordSubscriptionUsage(`${args.sessionId}:usage:${receiptIndex}`, event.receipt)
    }
    yield event
  }
}

interface BridgeTurn {
  readonly ledger: BridgeSessionLedger
  readonly harnessStore: ReturnType<typeof openBridgeHarnessStore>
  readonly signals: BridgeTurnSignals
  readonly turnLease: InboxLease
  readonly messages: Array<{ role: string; content: string }>
  readonly initialModelCredential: ResolvedBridgeModelCredential | undefined
  readonly external: AbortSignal
}

/** Stream one durable bridge run for this turn. Say whether a forceful steer interrupted it, and give
 *  the failure of a silent model that the same session can go on from. A run that had already ended
 *  when its silence was noticed is read to its end instead. */
async function* streamBridgeTurn(
  args: StreamBridgeArgs,
  turn: BridgeTurn,
): AsyncGenerator<
  UsageEvent,
  { activeRun: ActiveBridgeRun; interrupted: boolean; silence?: HarnessTurnFailedError }
> {
  const { seam } = args
  const { ledger, signals, turnLease } = turn
  const activeRun: ActiveBridgeRun = {
    id: `bridge-run-${randomUUID()}`,
    transportAttempts: 0,
    lastEventId: 0,
    terminal: false,
  }
  args.activeRuns.set(activeRun.id, activeRun)
  const trace = args.openTraceTurn()
  // A streamed frame is the bridge's word that the harness took this prompt into its session.
  const accept = (): void => {
    for (const message of turnLease.messages) turnLease.commit(activeRun.id, message.id)
  }
  const requestBody = {
    model: seam.model,
    stream: true,
    ...(seam.outputFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
    run_id: activeRun.id,
    session_id: args.sessionId,
    ...(seam.cwd ? { cwd: seam.cwd } : {}),
    ...(seam.maxTokens !== undefined ? { max_tokens: seam.maxTokens } : {}),
    execution: {
      kind: 'host' as const,
      ...(seam.timeoutMs !== undefined ? { timeoutMs: seam.timeoutMs } : {}),
    },
    agent_profile: args.profile,
    ...(args.runtimeAttachments === undefined
      ? {}
      : { runtime_attachments: { mcp: args.runtimeAttachments } }),
    ...(args.runtimeEnv === undefined ? {} : { env: args.runtimeEnv }),
    messages: turn.messages,
  }
  ledger.beginTurn()
  let interrupted = false
  let silence: HarnessTurnFailedError | undefined
  let profileMaterializationPublished = false
  const publishProfileMaterialization = (): void => {
    // A receipt is terminal evidence only after the durable bridge run reached [DONE].
    // A provider error may follow that acknowledgement, so publish it before rethrowing.
    if (
      !profileMaterializationPublished &&
      activeRun.terminal &&
      activeRun.profileMaterialization !== undefined
    ) {
      args.onProfileMaterialization(activeRun.profileMaterialization)
      profileMaterializationPublished = true
    }
  }
  const read = async function* (
    signal: AbortSignal,
    heard: (chunk: BridgeStreamChunk) => void,
  ): AsyncGenerator<UsageEvent> {
    for await (const chunk of streamDurableBridgeRun({
      seam,
      initialModelCredential: turn.initialModelCredential,
      profile: args.profile,
      sessionId: args.sessionId,
      body: requestBody,
      signal,
      run: activeRun,
      maxReconnects: args.maxReconnects,
      traceHeaders: args.traceHeaders,
    })) {
      accept()
      heard(chunk)
      observeChunkIdentity(chunk, ledger, args)
      yield* chunkProgress(chunk, ledger, args, trace)
      if (args.profile.model?.metadata?.credentialSource === 'subscription') {
        for (const event of ledger.creditSubscriptionStream(chunk, seam.providerModel)) {
          if (event.kind === 'subscription-turn') {
            recordSubscriptionUsage(
              `${args.sessionId}:usage:${ledger.subscriptionTurns.length}`,
              event.receipt,
            )
            if (ledger.subscriptionLimitReached(args.maxUsd) && !activeRun.terminal) {
              await requestBridgeRunCancellation(seam, activeRun, 0)
            }
          }
          yield event
        }
      } else {
        if (chunk.usage) yield* ledger.creditStreamUsage(chunk.usage)
        yield* ledger.creditStreamCost(chunk)
      }
    }
    accept()
    publishProfileMaterialization()
  }
  // The same run id after the last frame read: the bridge sends the rest and starts nothing.
  const readEnd = async function* (): AsyncGenerator<UsageEvent> {
    const tail = linkAbort(turn.external)
    let heardAt = Date.now()
    const clearSilence = armSilenceTimer(
      runtimeLimitMs('retained-tail-replay-silence-seconds'),
      () => heardAt,
      () => tail.abort(new Error('the replay sent no frame within its silence bound')),
    )
    try {
      yield* read(tail.signal, () => {
        heardAt = Date.now()
      })
    } catch (failure) {
      publishProfileMaterialization()
      const ownFailure = activeRun.endedAs === 'error' && failure === activeRun.upstreamError
      if (ownFailure || turn.external.aborted) throw failure
      // A manager's workers must not end with it. The run has ended, so its session is free for the
      // next turn, which reads the team's state from the coordinator. The price is one turn paid
      // twice. A worker's answer has no other copy, so it waits for a decision.
      if (args.stopSignal !== undefined) {
        throw new HarnessTurnFailedError('bridge', {
          error: `the model went silent and bridge run ${activeRun.id} had ended as ${activeRun.endedAs}, but its result could not be read`,
          errorCode: 'timeout',
        })
      }
      throw pendingBridgeRun(activeRun, 'its result could not be read', failure)
    } finally {
      clearSilence()
      tail.release()
    }
  }
  try {
    yield* read(signals.controller.signal, (chunk) => signals.noteChunk(chunk))
  } catch (error) {
    publishProfileMaterialization()
    if (isTrustedPreProviderRejection(error)) {
      args.onProviderDispatchNotStarted()
    }
    try {
      const failed = await settleFailedTurn(error, args, signals, activeRun, turn.external)
      if (failed.kind === 'ended') yield* readEnd()
      else if (failed.kind === 'silent') silence = failed.silence
      else interrupted = true
    } catch (failure) {
      if (
        args.profile.harness === 'codex' &&
        args.profile.model?.metadata?.credentialSource === 'subscription' &&
        (!isTrustedPreProviderRejection(error) || ledger.turn.sawTokenUsage)
      ) {
        yield* settleBridgeUsage(args, ledger, activeRun, turn.harnessStore, true)
      }
      throw failure
    }
  } finally {
    ledger.transportAttempts += activeRun.transportAttempts
    signals.cleanup()
  }
  // A buffered body after the signal still loses to a forceful steer.
  if (signals.interrupt.aborted && !args.signal.aborted && !args.controller.signal.aborted) {
    interrupted = true
  }
  return { activeRun, interrupted, ...(silence === undefined ? {} : { silence }) }
}

type FailedBridgeTurn =
  /** A forceful steer cancelled the run. */
  | { readonly kind: 'interrupted' }
  /** The run was cancelled for its silent model, and its worker goes on in the same session. */
  | { readonly kind: 'silent'; readonly silence: HarnessTurnFailedError }
  /** The run had ended by itself; what it still has to say settles the turn. */
  | { readonly kind: 'ended' }

/** Return once the run is terminal and say how the turn goes on. Anything else throws. */
async function settleFailedTurn(
  error: unknown,
  args: StreamBridgeArgs,
  signals: BridgeTurnSignals,
  activeRun: ActiveBridgeRun,
  external: AbortSignal,
): Promise<FailedBridgeTurn> {
  const { seam } = args
  // Wait for proof that the agent stopped before resume, or two processes share one session.
  const interruptAbort =
    signals.interrupt.aborted && !args.signal.aborted && !args.controller.signal.aborted
  if (interruptAbort) {
    const ending = await cancelBridgeRunToTerminal(seam, activeRun, 'infinity', external)
    if (ending !== 'stopped') {
      throw new ValidationError(
        ending === 'unknown'
          ? `bridgeExecutor: the Bridge closed interrupted run ${activeRun.id} without proof that its agent stopped, so its session was not continued; ${NATIVE_STOP_UNCONFIRMED}`
          : `bridgeExecutor: interrupted run ${activeRun.id} did not reach terminal state`,
      )
    }
    return { kind: 'interrupted' }
  }
  // A per-turn timeout is owned here, not by the socket: request cancellation before surfacing it.
  if (signals.silent && !signals.timedOut && error !== activeRun.upstreamError) {
    // Silence is the same accident as a deadline, found sooner. The next turn uses this session, so
    // this one must have ended first: only the run's own end stops this wait.
    let ending: BridgeRunEnding
    try {
      ending = await cancelSilentRun(args, activeRun, external)
    } catch (failure) {
      if (external.aborted) throw failure
      throw pendingBridgeRun(activeRun, 'its cancellation could not be confirmed', failure)
    }
    // The run can end between its last frame and the cancel. Its work is paid: never run it again.
    if (ending !== 'live' && activeRun.endedAs !== 'cancelled') {
      if (activeRun.endedAs === 'done' || activeRun.endedAs === 'error') return { kind: 'ended' }
      const end = activeRun.endedAs ?? 'none'
      throw pendingBridgeRun(activeRun, `the bridge gives its end as ${end}`)
    }
    const terminal = ending === 'stopped'
    const silence = new HarnessTurnFailedError('bridge', {
      error: `the model sent nothing for ${signals.silenceMs} ms with no tool call open; bridge run ${activeRun.id} ${terminal ? 'was cancelled' : 'did not confirm its cancellation'}`,
      errorCode: 'timeout',
    })
    // A driver counts its own attempts. A worker has nobody to run it again.
    const isWorker = args.stopSignal === undefined
    if (terminal && isWorker && !external.aborted) return { kind: 'silent', silence }
    throw silence
  }
  if (signals.timedOut) {
    if (!activeRun.terminal) await requestBridgeRunCancellation(seam, activeRun, 0)
    // A deadline fails the turn and the driver re-enters it. It does not stop the run.
    throw new HarnessTurnFailedError('bridge', {
      error: `the turn ran out its ${seam.timeoutMs} ms deadline; cancellation of bridge run ${activeRun.id} requested`,
      errorCode: 'timeout',
    })
  }
  throw error
}

/** Cancel a silent run and wait for its end. A lost connection is asked again, as a stream is. */
async function cancelSilentRun(
  args: StreamBridgeArgs,
  run: ActiveBridgeRun,
  external: AbortSignal,
): Promise<BridgeRunEnding> {
  for (let reconnects = 1; ; reconnects += 1) {
    try {
      return await cancelBridgeRunToTerminal(args.seam, run, 'infinity', external)
    } catch (failure) {
      // The bridge's own answer is no lost connection.
      const answered = failure instanceof ValidationError
      if (answered || external.aborted || reconnects > args.maxReconnects) throw failure
      await reconnectBackoff(reconnects, external)
    }
  }
}

/** A run whose end is not known here. Not retryable: a driver that enters again runs it twice. */
function pendingBridgeRun(
  run: ActiveBridgeRun,
  why: string,
  cause?: unknown,
): RetainedExecutionPendingError {
  const unread = new Error(
    `bridgeExecutor: the model went silent and bridge run ${run.id} may have finished: ${why}`,
    { cause },
  )
  return new RetainedExecutionPendingError(Object.assign(unread, { retryable: false }))
}

/** Hold the served model and system fingerprint a chunk names to the profile and to each other. */
function observeChunkIdentity(
  chunk: BridgeStreamChunk,
  ledger: BridgeSessionLedger,
  args: StreamBridgeArgs,
): void {
  const { seam } = args
  if (chunk.model !== undefined) {
    try {
      const verdict = reportedServedModel(chunk.model, seam.providerModel, seam.model)
      if (verdict === 'conflict') {
        args.onProviderIdentityConflict()
        throw new ValidationError(
          `bridgeExecutor: bridge reported model ${JSON.stringify(chunk.model)} but the profile requires ${JSON.stringify(seam.providerModel)}`,
        )
      }
      // Record each snapshot before merging so a later conflict stays visible (fail-closed).
      if (verdict === 'record') {
        args.onProviderModel(chunk.model)
        ledger.turn.servedModel = chunk.model
      }
      // The exact request id is transport metadata: never served identity.
      if (chunk.model !== seam.model) {
        ledger.observedModel = mergeBridgeObservedModel(ledger.observedModel, chunk.model)
      }
    } catch (error) {
      args.onProviderIdentityConflict()
      throw error
    }
  }
  if (chunk.systemFingerprint !== undefined) {
    if (
      ledger.observedSystemFingerprint !== undefined &&
      ledger.observedSystemFingerprint !== chunk.systemFingerprint
    ) {
      args.onProviderIdentityConflict()
      throw new ValidationError(
        `bridgeExecutor: bridge changed system fingerprint from ${JSON.stringify(ledger.observedSystemFingerprint)} to ${JSON.stringify(chunk.systemFingerprint)}`,
      )
    }
    ledger.observedSystemFingerprint = chunk.systemFingerprint
  }
}

/** The model output and tool steps a chunk carried, mirrored locally before each is published. */
function* chunkProgress(
  chunk: BridgeStreamChunk,
  ledger: BridgeSessionLedger,
  args: StreamBridgeArgs,
  trace: ReturnType<StreamBridgeArgs['openTraceTurn']>,
): Generator<UsageEvent> {
  const { observation } = args
  if (chunk.finalOutput) {
    if (ledger.turn.finalOutput !== undefined)
      throw new ValidationError('bridgeExecutor: multiple final_output values in one turn')
    ledger.turn.finalOutput = chunk.finalOutput
  }
  if (chunk.content) {
    ledger.turn.text += chunk.content
    yield { kind: 'progress', progress: { kind: 'text_delta', text: chunk.content } }
  }
  // Reasoning is the model's own record of why; it is never part of the turn's text.
  if (chunk.reasoning) {
    yield { kind: 'progress', progress: { kind: 'reasoning_delta', text: chunk.reasoning } }
  }
  for (const step of chunk.toolCalls ?? []) {
    ledger.toolCalls.push({
      ...(step.callId === undefined ? {} : { id: step.callId }),
      name: step.toolName,
      arguments: step.args,
    })
    observation.activity.push({
      at: Date.now(),
      kind: 'tool',
      label: step.toolName,
      // No `status`: the wire reports the DECISION to call, never the finish.
      ...(describeToolArgs(step.args) ? { detail: describeToolArgs(step.args) } : {}),
    })
    trace.call(step)
    // Published after the mirrors update, so `progress()` readers see the same call.
    yield {
      kind: 'progress',
      progress: {
        kind: 'tool_call',
        toolName: step.toolName,
        ...(step.callId === undefined ? {} : { toolCallId: step.callId }),
        args: step.args,
      },
    }
  }
  for (const result of chunk.toolResults ?? []) {
    trace.result({
      toolName: result.name,
      status: result.status === 'completed' ? 'ok' : 'error',
      ...(result.id === undefined ? {} : { callId: result.id }),
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      ...(result.output === undefined ? {} : { result: defaultRedactor(result.output) }),
      ...(result.error === undefined ? {} : { error: String(defaultRedactor(result.error)) }),
    })
    observation.activity.push({
      at: Date.now(),
      kind: 'tool',
      label: result.name,
      status: result.status === 'completed' ? 'ok' : 'error',
      ...(result.status === 'error' && result.error !== undefined ? { detail: result.error } : {}),
    })
    yield {
      kind: 'progress',
      progress: {
        kind: 'tool_result',
        toolName: result.name,
        status: result.status === 'completed' ? 'ok' : 'error',
        ...(result.status === 'error'
          ? { error: { type: 'bridge-tool-error', message: result.error ?? 'tool failed' } }
          : {}),
        ...(result.id === undefined ? {} : { toolCallId: result.id }),
        ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
        result: result.status === 'completed' ? result.output : { error: result.error },
      },
    }
  }
}

/** Only Router's exact one-sided fact proves that provider dispatch did not start. */
function isTrustedPreProviderRejection(error: unknown): error is BackendTransportError {
  return error instanceof BackendTransportError && error.providerDispatch === 'not_started'
}

function mergeBridgeObservedModel(current: string | undefined, next: string): string {
  if (current === undefined || current === next) return next
  const merged = mergeObservedModelIdentity(current, next)
  if (merged === undefined) {
    throw new ValidationError(
      `bridgeExecutor: bridge changed response model from ${JSON.stringify(current)} to ${JSON.stringify(next)}`,
    )
  }
  return merged
}
