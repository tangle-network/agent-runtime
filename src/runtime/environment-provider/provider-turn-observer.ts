import type { AgentEnvironmentEvent } from '@tangle-network/agent-interface/environment-provider'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { reportedServedModel } from '../model-identity'
import {
  sameModelId,
  sandboxEventProviderModels,
  sandboxEventServedBackend,
} from '../sandbox-events'
import { createSandboxToolPartState, sandboxProgressEvents } from '../sandbox-executor-output'
import {
  recordRuntimeOwnedProviderIdentityConflict,
  recordRuntimeOwnedProviderModel,
} from '../supervise/materialization'
import { concreteProfileModel } from '../supervise/model-policy'
import { decodeBoxPart } from '../supervise/trace-source'
import type { UsageEvent } from '../supervise/types'
import {
  createProviderFailureLedger,
  createTurnEventArchive,
  isTerminalEnvironmentEvent,
  sandboxEventFromEnvironmentEvent,
  textFromEnvironmentEvent,
  usageSandboxEvent,
} from './provider-event-projection'
import type { StreamProviderExecutorArgs } from './provider-invocation'
import type { RetainedAwaitingResult } from './provider-retained-observation'
import type { ProviderUsageAccount } from './provider-usage-account'

/** Reads one turn's provider events into archive, text, failures, trace steps, progress and usage. */
export class ProviderTurnObserver {
  readonly archive = createTurnEventArchive()
  readonly failures = createProviderFailureLedger()
  text = ''
  terminal = false
  private readonly seenTraceCalls = new Set<string>()

  constructor(
    private readonly args: StreamProviderExecutorArgs,
    private readonly usage: ProviderUsageAccount,
    private readonly retained: boolean,
    private readonly turnModel: string | undefined,
  ) {}

  /** The platform's `effectiveBackend` (on `execution.started` and the terminal event) is the
   *  attempt's provider evidence; a model other than the declared one is an identity conflict
   *  (the leaf's rule). Without one, retain a CLI Bridge provider's explicit `provider_models`.
   *  A matching name without an immutable revision leaves the attempt's snapshot unknown. */
  private recordServedModel(sandboxEvent: SandboxEvent): void {
    const executor = this.args.scope.executor()
    const declared = this.turnModel ?? concreteProfileModel(this.args.profile)
    const served = sandboxEventServedBackend(sandboxEvent)
    if (declared !== undefined) {
      for (const model of sandboxEventProviderModels(sandboxEvent)) {
        const verdict = reportedServedModel(model, declared)
        this.usage.recordServedModel(model)
        if (verdict === 'conflict') recordRuntimeOwnedProviderIdentityConflict(executor)
        else recordRuntimeOwnedProviderModel(executor, model, { reportedByProvider: true })
      }
    }
    if (served?.model === undefined) return
    if (served.source !== 'profile') this.usage.recordServedModel(served.model)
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
    for await (const event of events) {
      if ('awaitingResultSince' in event) {
        const since = event.awaitingResultSince
        yield { kind: 'progress', progress: { kind: 'awaiting-result', since } }
        continue
      }
      this.args.scope.state.lastEventAt = Date.now()
      this.archive.append(event)
      this.text += textFromEnvironmentEvent(event)
      const sandboxEvent = sandboxEventFromEnvironmentEvent(event)
      this.recordServedModel(sandboxEvent)
      this.recordTraceStep(sandboxEvent.data)
      this.failures.observe(event, sandboxEvent)
      // One projection for every sandbox-shaped stream: the provider event is adapted to the
      // sandbox wire the mappers already read, so live output needs no provider-specific parser.
      for (const progress of sandboxProgressEvents(sandboxEvent, toolParts)) {
        yield { kind: 'progress', progress }
      }
      const usageEvent = usageSandboxEvent(event)
      const metered = [
        ...(usageEvent ? this.usage.observe(usageEvent) : []),
        ...this.usage.observe(sandboxEvent),
      ]
      // The consumer may close this generator as soon as it sees the crossing.
      // Send the exact native stop first and retain the receipt even if cancellation fails.
      try {
        if (!isTerminalEnvironmentEvent(event)) await this.usage.stopAtSubscriptionLimit()
      } finally {
        yield* metered
      }
      const { eventStreamComplete, usdKnown } = event.data
      if (
        this.retained &&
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
