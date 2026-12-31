import type { TokenUsage } from '@tangle-network/agent-interface'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { recordValue } from '../../record-value'
import { decodeHarnessUsage } from '../harness-usage'
import {
  canonicalSandboxUsageMode,
  createSandboxUsageLedger,
  isSandboxTerminalEvent,
  sandboxTerminalUsageField,
} from '../sandbox-events'
import {
  markedTurnReceipt,
  priceSubscriptionTurn,
  priceUnreceiptedWork,
} from '../supervise/cost-estimate'
import { concreteProfileModel } from '../supervise/model-policy'
import { recordSubscriptionUsage } from '../supervise/subscription-usage'
import type { Spend, UsageEvent } from '../supervise/types'
import {
  addSpend,
  addTokenUsage,
  budgetUsd,
  cloneTokenUsage,
  promptCacheTokenClasses,
  subscriptionTurnsCounted,
  zeroSpend,
  zeroTokenUsage,
} from '../util'
import { sandboxEventFromEnvironmentEvent } from './provider-event-projection'
import type { StreamProviderExecutorArgs } from './provider-invocation'

type UsageLedger = ReturnType<typeof createSandboxUsageLedger>
type UsageReceipt = ReturnType<UsageLedger['observe']>

/** What one provider invocation has spent, and what of that spend a receipt proves. */
export class ProviderUsageAccount {
  private readonly ledger: UsageLedger
  private readonly worker: string
  private readonly subscription: boolean
  private readonly subscriptionTurns: ReturnType<typeof priceSubscriptionTurn>[] = []
  private sawTerminalUsage = false
  /** An event said that work went unreported. Its receipt waits for how the turn ends. */
  private emptyTail = false
  private finalized = false
  private turnFailed = false
  private stopRequested = false

  /** Interrupt the current native turn as soon as a completed request crosses the ceiling. */
  async stopAtSubscriptionLimit(): Promise<void> {
    const maxUsd = this.args.node?.maxUsd
    if (
      !this.subscription ||
      maxUsd === undefined ||
      this.stopRequested ||
      !this.subscriptionTurns.length
    )
      return
    const { subscriptionTurns } = this
    const own = budgetUsd({ ...zeroSpend(), subscriptionTurns })
    const spent = own + (this.args.carried ? budgetUsd(this.args.carried) : 0)
    if (spent < maxUsd && subscriptionTurnsCounted(subscriptionTurns)) return
    this.stopRequested = true
    const stop = await this.args.scope.nativeControl.stopNativeExecution()
    if (!stop || (stop.effect !== 'cancelled' && stop.effect !== 'not_live'))
      throw new Error('subscription budget reached but the native stop was not confirmed')
  }
  private selectedModel?: string
  private readonly earlierModels = new Set<string>()
  private servedModel: string | undefined

  selectModel(model: string): void {
    const before = this.selectedModel ?? this.requestedModel()
    if (before !== undefined) this.earlierModels.add(before)
    this.selectedModel = model
  }

  recordServedModel(model: string): void {
    this.servedModel = model
  }
  private tokens = zeroTokenUsage()
  /** Live-stream tokens captured at the first broken-stream event, before its exact result replaces them. */
  private streamedTokens: ReturnType<typeof cloneTokenUsage> | undefined
  private usd = 0
  private usdEstimated = 0
  private sawCompleteTokenReceipt = false
  private sawIncompleteTokenReceipt = false
  private sawCostReceipt = false
  private sawUnknownCostReceipt = false
  /** The stream itself carried the news that some cost is unknown. */
  private saidUnknownCost = false
  private sawCostEstimate = false
  private pendingUnpricedWork = false
  private pendingEstimate: number | undefined
  /** The model id a usage receipt reported: the only key a catalog can price an unbilled run by. */
  private observedModel: string | undefined

  constructor(
    private readonly args: StreamProviderExecutorArgs,
    private readonly turnModel: string | undefined,
  ) {
    this.ledger = createSandboxUsageLedger(args.profile.harness)
    this.subscription = [args.profile, args.createProfile].some(
      (profile) => profile.model?.metadata?.credentialSource === 'subscription',
    )
    this.worker = args.profile.name ?? 'agent'
  }

  /** Whether this invocation itself spent anything. */
  get madeProgress(): boolean {
    return this.tokens.input > 0 || this.tokens.output > 0 || this.usd > 0
  }

  /** A retained result whose stream broke before it could report dollars leaves them unknown. */
  markCostUnknown(): void {
    this.sawUnknownCostReceipt = true
  }

  /** The payer could not afford the turn's first call, so no model ran. With nothing used and
   *  nothing left open, that is a known zero: a missing bill would close the run's dollar limit. */
  refusedForMoney(): void {
    if (
      this.madeProgress ||
      this.pendingUnpricedWork ||
      this.streamedTokens !== undefined ||
      this.sawIncompleteTokenReceipt ||
      this.sawUnknownCostReceipt
    )
      return
    this.sawCompleteTokenReceipt = true
    this.sawCostReceipt = true
  }

  *observe(
    event: SandboxEvent,
    observeRequestModel?: (model: string) => void,
  ): Iterable<UsageEvent> {
    if (this.streamedTokens === undefined && streamBroke(event))
      this.streamedTokens = cloneTokenUsage(this.tokens)
    if (this.subscription && this.args.profile.harness === 'codex') {
      event = codexSettlementEvent(event)
    }
    const receipt = this.ledger.observe(event, this.worker)
    if (
      receipt?.tokensKnown !== false &&
      receipt?.tokensIn !== undefined &&
      receipt.tokensOut !== undefined &&
      (event.type === 'error' || isSandboxTerminalEvent(event.type)) &&
      canonicalSandboxUsageMode(event) === 'cumulative' &&
      (recordValue(event.data.tokenUsage) || recordValue(event.data.usage))
    ) {
      this.sawTerminalUsage = true
    }
    const request = event.type === 'raw' || event.type === 'llm_call'
    const requestModel =
      request && receipt && receipt.model !== this.worker ? receipt.model : undefined
    if (requestModel !== undefined) observeRequestModel?.(requestModel)
    yield* this.credit(receipt, event, request, requestModel)
  }

  private settleLedger(): Iterable<UsageEvent> {
    this.finalized = true
    return this.credit(this.ledger.settleTurn(this.worker))
  }

  *settleTurn(end: { failed?: boolean; capacityRefused?: boolean } = {}): Iterable<UsageEvent> {
    if (this.finalized) return
    const { capacityRefused = false } = end
    this.turnFailed = end.failed === true
    yield* this.settleLedger()
    if (
      this.subscription &&
      this.args.profile.harness === 'codex' &&
      !this.sawTerminalUsage &&
      (!capacityRefused || this.madeProgress || this.subscriptionTurns.length > 0)
    ) {
      // Raw request receipts establish a floor. An unobserved tail must neither erase
      // that floor nor charge the prefix a second time.
      this.sawIncompleteTokenReceipt = true
      this.tokens.tokensKnown = false
      yield {
        kind: 'tokens',
        mode: 'cumulative',
        ...this.executionTokens(this.tokens),
        tokensKnown: false,
      }
      if (!this.subscriptionTurns.some((turn) => turn.tokens.tokensKnown === false))
        yield this.creditSubscription({ input: 0, output: 0, tokensKnown: false })
      else yield* this.settleSilentTurn()
      return
    }
    if (
      this.subscription &&
      this.subscriptionTurns.length === 0 &&
      (!capacityRefused || this.madeProgress)
    ) {
      yield this.creditSubscription(
        {
          ...this.tokens,
          ...(this.sawCompleteTokenReceipt && !this.sawIncompleteTokenReceipt
            ? {}
            : { tokensKnown: false }),
        },
        this.ledger.settledUsage()?.reasoningTokens,
      )
    } else yield* this.settleEmptyTail()
  }

  private *settleEmptyTail(): Iterable<UsageEvent> {
    if (this.emptyTail) yield this.creditSubscription({ input: 0, output: 0, tokensKnown: false })
    else yield* this.settleSilentTurn()
  }

  /** Receipts without use arrived during the turn, and it ended with nothing else: say so once. */
  private *settleSilentTurn(): Iterable<UsageEvent> {
    const { subscriptionTurns } = this
    if (subscriptionTurns.length === 0 || this.reportedSubscriptionUse()) return
    if (subscriptionTurns.some((turn) => turn.failed || turn.unreported === 'turn')) return
    yield this.creditSubscription({ input: 0, output: 0, tokensKnown: false })
  }

  private reportedSubscriptionUse(): boolean {
    return this.subscriptionTurns.some(({ tokens }) => tokens.input > 0 || tokens.output > 0)
  }

  private requestedModel(): string | undefined {
    return (
      this.turnModel ??
      concreteProfileModel(this.args.createProfile) ??
      concreteProfileModel(this.args.profile)
    )
  }

  private creditSubscription(
    tokens: Spend['tokens'],
    reasoning?: number,
    request = false,
    requestModel?: string,
  ): UsageEvent {
    const observed =
      requestModel ?? (this.selectedModel === undefined ? this.servedModel : undefined)
    const model = observed ?? this.selectedModel ?? this.requestedModel()
    if (!model) throw new Error('admitted subscription turn has no model')
    const priced = priceSubscriptionTurn(
      model,
      observed ? 'observed' : 'requested',
      tokens,
      reasoning,
      request ? 'request' : 'unsegmented-turn',
    )
    // A cumulative/unnamed receipt can span the model boundary. Preserve its tokens without
    // assigning the whole turn the selected model's catalog price. A dollar limit counts the
    // dearest of the models.
    const { usd: _usd, ...unpriced } = priced
    const otherModels = [...this.earlierModels].filter((earlier) => earlier !== model)
    const valued =
      this.selectedModel !== undefined && requestModel === undefined
        ? { ...unpriced, ...(otherModels.length === 0 ? {} : { otherModels }) }
        : priced
    const receipt = markedTurnReceipt(valued, {
      failed: this.turnFailed,
      reported: !this.finalized || this.reportedSubscriptionUse(),
    })
    recordSubscriptionUsage(`${this.args.executionId}:${this.subscriptionTurns.length}`, receipt)
    this.subscriptionTurns.push(receipt)
    return { kind: 'subscription-turn', receipt }
  }

  /** Unresolved work stays unknown. Do not add a quote to a bill that already arrived. */
  *settleUnpricedWork(): Iterable<UsageEvent> {
    if (!this.pendingUnpricedWork) return
    // Native billing stays unpriced. Otherwise price only when no dollars arrived.
    const estimated = this.nativeBilling()
      ? undefined
      : (this.pendingEstimate ?? (this.usd === 0 ? this.catalogPrice() : undefined))
    const estimate = estimated ?? 0
    // Counted once: a turn that fails after this settles its work again.
    this.pendingUnpricedWork = false
    this.pendingEstimate = undefined
    this.sawUnknownCostReceipt = true
    this.saidUnknownCost = true
    this.usd += estimate
    if (estimated !== undefined) {
      this.sawCostEstimate = true
      this.usdEstimated += estimate
    }
    yield {
      kind: 'cost',
      usd: estimate,
      usdKnown: false,
      ...(estimated === undefined ? {} : { usdEstimated: estimate }),
      provenance: estimated === undefined ? 'uncaptured' : 'catalog-estimate',
    }
  }

  /** Say once that this execution's cost is unknown, when no event did. Its record is unchanged, so
   *  a late receipt still counts. */
  *reportUnknownCost(started: number): Iterable<UsageEvent> {
    if (this.saidUnknownCost || this.spend(started).usdKnown !== false) return
    this.saidUnknownCost = true
    yield { kind: 'cost', usd: 0, usdKnown: false, provenance: 'uncaptured' }
  }

  /** Keep a bound receipt already in hand when cleanup ends. The same ledger subtracts
   *  the streamed prefix from cumulative usage. No reader waits for a result. */
  interruptedSpend(started: number, usage: TokenUsage | undefined): Spend | undefined {
    if (!this.finalized && usage !== undefined) {
      const frame = sandboxEventFromEnvironmentEvent({
        type: 'result',
        data: { usageMode: 'cumulative' },
        usage,
      })
      Array.from(this.observe(frame))
    }
    // The ledger may hold the only positive receipt (a native turn.completed) until
    // settlement. Close it without synthesizing a turn when nothing was observed.
    if (!this.finalized) {
      this.turnFailed = true
      Array.from(this.settleLedger())
      Array.from(this.settleEmptyTail())
    }
    return this.madeProgress ? this.spend(started) : undefined
  }

  /** The execution's spend: this invocation's, plus its earlier invocations' for a continuation. */
  spend(started: number): Spend {
    const spent: Spend = {
      iterations: 1,
      tokens: this.tokens,
      // Distinct partial receipts cannot prove each other's missing counters.
      ...(this.sawCompleteTokenReceipt && !this.sawIncompleteTokenReceipt
        ? {}
        : { tokensKnown: false }),
      usd: this.usd,
      // Known only when a canonical receipt arrived and none was marked unknown.
      usdKnown: this.subscription || (this.sawCostReceipt && !this.sawUnknownCostReceipt),
      ...(this.subscriptionTurns.length ? { subscriptionTurns: [...this.subscriptionTurns] } : {}),
      // Only unverified amounts are estimates; a mixed run must retain its billed subtotal.
      ...(this.sawCostEstimate ? { usdEstimated: this.usdEstimated } : {}),
      ms: Date.now() - started,
      ...this.streamBreak(),
    }
    const { carried } = this.args
    return carried === undefined
      ? spent
      : {
          ...addSpend(carried, { ...spent, iterations: 0 }),
          ms: Date.now() - this.args.executionStartedAt,
        }
  }

  /** What the live stream carried, and the exact-result remainder when that result exceeded it. */
  private streamBreak(): Pick<Spend, 'streamedTokens' | 'unobservedTokens' | 'iterationsKnown'> {
    if (this.streamedTokens === undefined) return {}
    const streamedTokens = cloneTokenUsage(this.streamedTokens)
    const gap = tokenGap(streamedTokens, this.tokens)
    const unobservedTokens = gap === undefined ? undefined : cloneTokenUsage(gap)
    return {
      streamedTokens,
      ...(unobservedTokens === undefined ? {} : { unobservedTokens, iterationsKnown: false }),
    }
  }

  /** The Router catalog cannot price subscription or keyless native model usage. */
  private nativeBilling(): boolean {
    return [this.args.profile, this.args.createProfile].some(({ model }) => {
      const source = model?.metadata?.credentialSource
      return source === 'subscription' || source === 'free'
    })
  }

  /** Catalog price of the whole token total, or undefined when nothing could be priced. */
  private catalogPrice(): number | undefined {
    if (this.selectedModel !== undefined || this.nativeBilling()) return undefined
    const { tokens } = this
    for (const model of [
      this.observedModel,
      this.turnModel,
      concreteProfileModel(this.args.createProfile),
    ]) {
      if (model === undefined) continue
      const priced = priceUnreceiptedWork({
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        ...(tokens.cacheRead === undefined ? {} : { cacheReadTokens: tokens.cacheRead }),
        ...(tokens.cacheWrite === undefined ? {} : { cacheWriteTokens: tokens.cacheWrite }),
        model,
      })
      if (priced.usdKnown === false && priced.usdEstimated !== undefined) return priced.usdEstimated
    }
    return undefined
  }

  /** This invocation's tokens plus what a continuation already carried. */
  private executionTokens(own: ReturnType<UsageLedger['tokenUsage']>) {
    const { carried } = this.args
    if (carried === undefined) return own
    const total = cloneTokenUsage(carried.tokens)
    addTokenUsage(total, own)
    return total
  }

  private *credit(
    receipt: UsageReceipt,
    event?: SandboxEvent,
    request = false,
    requestModel?: string,
  ): Iterable<UsageEvent> {
    if (receipt === undefined) return
    // A receipt naming no model is stamped with the worker's name, which prices nothing.
    if (receipt.model !== this.worker) this.observedModel = receipt.model
    const hasTokens = receipt.tokensIn !== undefined || receipt.tokensOut !== undefined
    if (
      hasTokens &&
      receipt.tokensIn !== undefined &&
      receipt.tokensOut !== undefined &&
      receipt.tokensKnown !== false
    ) {
      this.sawCompleteTokenReceipt = true
    } else if (hasTokens || receipt.tokensKnown === false || receipt.tokensUnknownReason) {
      this.sawIncompleteTokenReceipt = true
    }
    const input = receipt.tokensIn ?? 0
    const output = receipt.tokensOut ?? 0
    if (input || output || receipt.tokensKnown === false || receipt.promptCache !== undefined) {
      this.tokens = this.ledger.tokenUsage()
      yield {
        kind: 'tokens',
        mode: 'cumulative',
        ...this.executionTokens(this.tokens),
        ...(receipt.tokensKnown === false ? { tokensKnown: false } : {}),
      }
    }
    if (this.subscription) {
      // The shared ledger has already removed replay and differenced terminal totals.
      if (input > 0 || output > 0 || receipt.tokensKnown === false) {
        // Result (or error) and done can both report the same unmeasured tail.
        // Keep the ledger's unknown flag above, but value that tail once, when the turn settles.
        if (
          !request &&
          input === 0 &&
          output === 0 &&
          event !== undefined &&
          canonicalSandboxUsageMode(event) === 'cumulative'
        ) {
          this.emptyTail = true
          return
        }
        yield this.creditSubscription(
          {
            input,
            output,
            ...promptCacheTokenClasses(input, receipt.promptCache),
            ...(receipt.tokensKnown === false ? { tokensKnown: false } : {}),
          },
          receipt.reasoningTokens,
          request,
          requestModel,
        )
      }
      return
    }
    const amount = receipt.costUsd
    if (amount !== undefined) {
      this.sawCostReceipt = true
      this.usd += amount
      if (receipt.usdKnown === false) {
        this.sawUnknownCostReceipt = true
        this.saidUnknownCost = true
        this.sawCostEstimate = true
        this.usdEstimated += amount
        yield {
          kind: 'cost',
          usdKnown: false,
          usd: amount,
          usdEstimated: amount,
          provenance: 'uncaptured',
        }
      } else {
        if (event && canonicalSandboxUsageMode(event) === 'cumulative') {
          // This receipt covers the bound execution's prior work, not just one new call.
          this.pendingUnpricedWork = false
          this.pendingEstimate = undefined
        }
        yield { kind: 'cost', usdKnown: true, usd: amount, provenance: 'provider-receipt' }
      }
    } else if (receipt.estimatedCostUsd !== undefined) {
      this.pendingUnpricedWork = true
      this.pendingEstimate = (this.pendingEstimate ?? 0) + receipt.estimatedCostUsd
    } else if (input > 0 || output > 0 || receipt.tokensKnown === false) {
      this.pendingUnpricedWork = true
    }
  }
}

/** Only a turn-wide receipt can close a Codex subscription prefix. The native CLI's
 * turn.completed is an independent terminal source and may follow canonical request rows. */
function codexSettlementEvent(event: SandboxEvent): SandboxEvent {
  if (event.type === 'raw') {
    try {
      const native = decodeHarnessUsage(event, 'codex')
      if (native)
        return {
          ...event,
          type: 'result',
          data: {
            usageMode: 'cumulative',
            tokenUsage: {
              inputTokens: native.input,
              outputTokens: native.output,
              cacheReadInputTokens: native.cachedInput,
              cacheCreationInputTokens: native.cacheWriteInput,
              reasoningTokens: native.reasoningOutput,
            },
          },
        }
    } catch {
      // The ledger records the existing decoder's error as an unknown receipt.
    }
    return event
  }
  if (event.type !== 'error' && !isSandboxTerminalEvent(event.type)) return event
  const field = event.type === 'error' ? 'tokenUsage' : sandboxTerminalUsageField(event.type)
  const usage =
    recordValue(event.data[field]) ??
    recordValue(event.data[field === 'usage' ? 'tokenUsage' : 'usage'])
  // Cost, timing and final text alone say nothing about terminal usage. A bare
  // error may be a capacity refusal before the first model request.
  if (!usage) return { ...event, data: {} }
  const fields = [
    'inputTokens',
    'outputTokens',
    'cacheReadInputTokens',
    'cacheCreationInputTokens',
    'reasoningTokens',
    'totalTokens',
  ]
  const invalid = fields.some(
    (k) =>
      usage[k] !== undefined &&
      (typeof usage[k] !== 'number' || !Number.isSafeInteger(usage[k]) || Number(usage[k]) < 0),
  )
  const cache =
    Number(usage.cacheReadInputTokens ?? 0) + Number(usage.cacheCreationInputTokens ?? 0)
  if (
    invalid ||
    (typeof usage.inputTokens === 'number' && cache > usage.inputTokens) ||
    (typeof usage.outputTokens === 'number' &&
      Number(usage.reasoningTokens ?? 0) > usage.outputTokens) ||
    (typeof usage.totalTokens === 'number' &&
      typeof usage.inputTokens === 'number' &&
      typeof usage.outputTokens === 'number' &&
      usage.totalTokens !== usage.inputTokens + usage.outputTokens)
  ) {
    return { ...event, data: { tokensKnown: false } }
  }
  return event
}

function streamBroke(event: SandboxEvent): boolean {
  return event.data.eventStreamComplete === false
}

/** Counters gained after `streamed`. A cache class past the input gap is omitted. */
function tokenGap(
  streamed: ReturnType<typeof cloneTokenUsage>,
  recorded: ReturnType<typeof cloneTokenUsage>,
): ReturnType<typeof cloneTokenUsage> | undefined {
  const input = Math.max(0, recorded.input - streamed.input)
  const output = Math.max(0, recorded.output - streamed.output)
  const gap: ReturnType<typeof cloneTokenUsage> = { input, output }
  for (const key of ['freshInput', 'cacheRead', 'cacheWrite'] as const) {
    const next = recorded[key]
    if (next === undefined) continue
    const delta = next - (streamed[key] ?? 0)
    if (delta > 0) gap[key] = delta
  }
  const classified = (gap.freshInput ?? 0) + (gap.cacheRead ?? 0) + (gap.cacheWrite ?? 0)
  if (classified > input) {
    delete gap.freshInput
    delete gap.cacheRead
    delete gap.cacheWrite
    gap.cacheBreakdownKnown = false
  }
  if (input === 0 && output === 0 && gap.cacheBreakdownKnown !== false) return undefined
  return gap
}
