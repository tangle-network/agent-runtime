import {
  AgentRunModelChangeAcknowledgementSchema,
  AgentRunModelChangeRequestSchema,
  agentRunModelChangeAcknowledgementMatchesRequest,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import type { AgentEnvironmentEvent } from '@tangle-network/agent-interface/environment-provider'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { claudeAssistantUsageFrame, modelsCalled } from '../harness-usage'
import { observedModelMatchesDeclared, reportedServedModel } from '../model-identity'
import { stopRetainedNativeExecution } from '../retained-native-stop'
import { limitTimeoutSignal, runtimeLimitMs } from '../runtime-limits'
import {
  sameModelId,
  sandboxEventProviderModels,
  sandboxEventServedBackend,
} from '../sandbox-events'
import { createSandboxToolPartState, sandboxProgressEvents } from '../sandbox-executor-output'
import {
  recordRuntimeOwnedProviderAttemptStart,
  recordRuntimeOwnedProviderIdentityConflict,
  recordRuntimeOwnedProviderModel,
} from '../supervise/materialization'
import { concreteProfileModel } from '../supervise/model-policy'
import type { AcceptedModelChange } from '../supervise/retained-executor'
import { withToolBinaryStored } from '../supervise/stored-binary-text'
import { decodeBoxPart } from '../supervise/trace-source'
import type { UsageEvent } from '../supervise/types'
import {
  createProviderFailureLedger,
  createTurnEventArchive,
  isTerminalEnvironmentEvent,
  sandboxEventFromEnvironmentEvent,
  sandboxFramesFromEnvironmentEvent,
  textFromEnvironmentEvent,
} from './provider-event-projection'
import type { StreamProviderExecutorArgs } from './provider-invocation'
import { ProviderModelSilence } from './provider-model-silence'
import type { RetainedAwaitingResult, RetainedObservation } from './provider-retained-observation'
import type { ProviderUsageAccount } from './provider-usage-account'

/** Reads one turn's provider events into archive, text, failures, trace steps, progress and usage. */
export class ProviderTurnObserver {
  readonly archive: ReturnType<typeof createTurnEventArchive>
  readonly failures = createProviderFailureLedger()
  readonly silence: ProviderModelSilence
  text = ''
  terminal = false
  private readonly seenTraceCalls = new Set<string>()
  private readonly acceptedChanges = new Map<string, { model: string; digest: string }>()
  private readonly launchModel?: string
  private declaredModel?: string

  constructor(
    private readonly args: StreamProviderExecutorArgs,
    private readonly usage: ProviderUsageAccount,
    private readonly retained: RetainedObservation | undefined,
    turnModel: string | undefined,
  ) {
    // Read the limit here, in the run's own scope.
    this.silence = new ProviderModelSilence(
      retained &&
        (async () => {
          const stop = await stopRetainedNativeExecution({
            now: args.retention?.now,
            provider: args.provider,
            controlRef: retained.handle.controlRef,
            handle: retained.handle,
            signal: AbortSignal.any([
              args.signal,
              limitTimeoutSignal(runtimeLimitMs('native-stop-seconds')),
            ]),
          })
          if (stop.effect === 'not_live') retained.readResultAgain()
          return stop
        }),
      args.scope.state.toolCallReports,
    )
    this.archive = createTurnEventArchive(args.retention?.openList)
    this.launchModel = turnModel ?? concreteProfileModel(args.profile)
    this.declaredModel = this.launchModel
    // A reattached stream resumes after its recorded position and does not repeat these.
    for (const change of args.retention?.modelChanges ?? []) this.selectModel(change)
  }

  private selectModel({ request, acknowledgement }: AcceptedModelChange): void {
    const { model } = request.modelChange
    this.acceptedChanges.set(request.operationId, { model, digest: acknowledgement.requestDigest })
    this.usage.selectModel(model)
  }

  private acceptModelChange(event: AgentEnvironmentEvent): void {
    const request = AgentRunModelChangeRequestSchema.parse(event.data.request)
    const ack = AgentRunModelChangeAcknowledgementSchema.parse(event.data.acknowledgement)
    const run = this.args.scope.state.workspaceControlRef
    if (
      !run ||
      !sameAgentRunControlRef(run, request.run) ||
      event.data.sessionId !== run.sessionId ||
      event.data.executionId !== run.executionId ||
      !agentRunModelChangeAcknowledgementMatchesRequest(request, ack)
    )
      throw new Error('provider model change event does not match the retained execution')
    if (
      request.modelChange.boundary !== 'next_model_request' ||
      (ack.status !== 'queued' && ack.status !== 'replayed')
    )
      return
    const prior = this.acceptedChanges.get(request.operationId)
    if (prior !== undefined) {
      if (prior.digest !== ack.requestDigest)
        throw new Error('provider reused a model change operation for another request')
      return
    }
    const change = { request, acknowledgement: ack }
    this.selectModel(change)
    this.args.retention?.modelChanges?.push(change)
  }

  // A response for an already running call can follow a newer selection. Group observed
  // models in receipt order. Only the native or provider record establishes a boundary.
  private observeModelBoundary = (model: string): void => {
    if (!this.acceptedChanges.size) return
    let matching =
      this.launchModel && observedModelMatchesDeclared(model, this.launchModel)
        ? this.launchModel
        : undefined
    for (const selection of this.acceptedChanges.values()) {
      if (observedModelMatchesDeclared(model, selection.model)) matching = selection.model
    }
    if (matching === undefined || matching === this.declaredModel) return
    recordRuntimeOwnedProviderAttemptStart(this.args.scope.executor(), 'same-native-turn')
    this.declaredModel = matching
  }

  /** The platform's `effectiveBackend` (on `execution.started` and the terminal event) is the
   *  attempt's provider evidence; a model other than the declared one is an identity conflict
   *  (the leaf's rule). Without one, retain a CLI Bridge provider's explicit `provider_models`.
   *  A matching name without an immutable revision leaves the attempt's snapshot unknown. */
  private recordServedModel(sandboxEvent: SandboxEvent): void {
    const executor = this.args.scope.executor()
    const native =
      this.args.profile.harness === 'claude-code'
        ? claudeAssistantUsageFrame(sandboxEvent)
        : undefined
    if (
      typeof native?.message_id === 'string' &&
      native.message_id.length > 0 &&
      typeof native.model === 'string' &&
      native.model.trim().length > 0
    ) {
      this.observeModelBoundary(native.model)
      recordRuntimeOwnedProviderModel(executor, native.model, { reportedByNativeHarness: true })
    }
    for (const model of modelsCalled(sandboxEvent))
      recordRuntimeOwnedProviderModel(executor, model, { reportedByNativeHarness: true })
    const served = sandboxEventServedBackend(sandboxEvent)
    for (const model of sandboxEventProviderModels(sandboxEvent)) {
      this.observeModelBoundary(model)
      if (this.declaredModel === undefined) continue
      const verdict = reportedServedModel(model, this.declaredModel)
      this.usage.recordServedModel(model)
      if (verdict === 'conflict') recordRuntimeOwnedProviderIdentityConflict(executor)
      recordRuntimeOwnedProviderModel(executor, model, { reportedByProvider: true })
    }
    // Sidecar computes effectiveBackend from its resolved launch configuration. A repeated
    // launch echo cannot name which model served a request inside a subsequently changed turn.
    if (served?.model === undefined || this.acceptedChanges.size > 0) return
    if (served.source !== 'profile') {
      this.usage.recordServedModel(served.model)
    }
    const declared = this.declaredModel
    if (declared !== undefined && !sameModelId(served.model, declared, [served.provider])) {
      recordRuntimeOwnedProviderIdentityConflict(executor)
    } else {
      recordRuntimeOwnedProviderModel(executor, served.model)
    }
  }

  async *consume(
    events: AsyncIterable<AgentEnvironmentEvent | RetainedAwaitingResult>,
  ): AsyncGenerator<UsageEvent> {
    const toolParts = createSandboxToolPartState()
    const storeBinaryText = this.args.retention?.storeBinaryText
    for await (const arrived of this.silence.watch(events)) {
      if ('awaitingResultSince' in arrived) {
        const since = arrived.awaitingResultSince
        yield { kind: 'progress', progress: { kind: 'awaiting-result', since } }
        continue
      }
      this.args.scope.state.lastEventAt = Date.now()
      const event =
        storeBinaryText === undefined
          ? arrived
          : await withToolBinaryStored(arrived, storeBinaryText)
      this.archive.append(event)
      if (event.type === 'session.model_change') {
        this.acceptModelChange(event)
        continue
      }
      this.text += textFromEnvironmentEvent(event)
      const sandboxEvent = sandboxEventFromEnvironmentEvent(event)
      this.recordServedModel(sandboxEvent)
      this.recordTraceStep(sandboxEvent.data)
      this.failures.observe(event, sandboxEvent)
      // One projection for every sandbox-shaped stream: the provider event is adapted to the
      // sandbox wire the mappers already read, so live output needs no provider-specific parser.
      const reported = sandboxProgressEvents(sandboxEvent, toolParts)
      this.silence.observe(reported)
      for (const progress of reported) yield { kind: 'progress', progress }
      const metered = sandboxFramesFromEnvironmentEvent(event, sandboxEvent).flatMap((frame) => [
        ...this.usage.observe(frame, this.observeModelBoundary),
      ])
      // The consumer may close this generator as soon as it sees the crossing.
      // Send the exact native stop first and retain the receipt even if cancellation fails.
      try {
        if (!isTerminalEnvironmentEvent(event)) await this.usage.stopAtSubscriptionLimit()
      } finally {
        yield* metered
      }
      const { eventStreamComplete, usdKnown } = event.data
      if (
        this.retained !== undefined &&
        event.type === 'result' &&
        eventStreamComplete === false &&
        usdKnown === false
      )
        this.usage.markCostUnknown()
      if (isTerminalEnvironmentEvent(event)) this.terminal = true
    }
  }

  private recordTraceStep(eventData: unknown): void {
    const part = (eventData as { readonly part?: unknown } | null)?.part
    const step = part === undefined ? undefined : decodeBoxPart(part, this.args.profile.harness)
    if (step === undefined || (step.callId !== undefined && this.seenTraceCalls.has(step.callId)))
      return
    if (step.callId !== undefined) this.seenTraceCalls.add(step.callId)
    this.args.trace.record(step)
  }
}
