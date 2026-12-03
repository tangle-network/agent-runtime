import type { SandboxEvent } from '@tangle-network/sandbox'
import { canonicalSandboxUsageMode, createSandboxUsageLedger } from '../sandbox-events'
import { priceSubscriptionTurn, priceUnreceiptedWork } from '../supervise/cost-estimate'
import { concreteProfileModel } from '../supervise/model-policy'
import { recordSubscriptionUsage } from '../supervise/subscription-usage'
import type { Spend, UsageEvent } from '../supervise/types'
import {
  addSpend,
  addTokenUsage,
  budgetUsd,
  cloneTokenUsage,
  promptCacheTokenClasses,
  zeroTokenUsage,
} from '../util'
import type { StreamProviderExecutorArgs } from './provider-invocation'

type UsageLedger = ReturnType<typeof createSandboxUsageLedger>
type UsageReceipt = ReturnType<UsageLedger['observe']>

/** What one provider invocation has spent, and what of that spend a receipt proves. */
export class ProviderUsageAccount {
  private readonly ledger: UsageLedger
  private readonly worker: string
  private readonly subscription: boolean
  private readonly subscriptionTurns: ReturnType<typeof priceSubscriptionTurn>[] = []
  private finalized = false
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
    const carried = this.args.carried ? budgetUsd(this.args.carried) : 0
    const measured = this.subscriptionTurns.reduce((sum, row) => sum + (row.usd ?? 0), carried)
    if (measured < maxUsd && this.subscriptionTurns.every((row) => row.usd !== undefined)) return
    this.stopRequested = true
    const stop = await this.args.scope.nativeControl.stopNativeExecution()
    if (!stop || (stop.effect !== 'cancelled' && stop.effect !== 'not_live'))
      throw new Error('subscription budget reached but the native stop was not confirmed')
  }
  private servedModel: string | undefined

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

  *observe(event: SandboxEvent): Iterable<UsageEvent> {
    if (this.streamedTokens === undefined && streamBroke(event))
      this.streamedTokens = cloneTokenUsage(this.tokens)
    yield* this.credit(this.ledger.observe(event, this.worker), event)
  }

  *settleTurn(capacityRefused = false): Iterable<UsageEvent> {
    yield* this.credit(this.ledger.settleTurn(this.worker))
    if (
      this.subscription &&
      !this.finalized &&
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
    }
    this.finalized = true
  }

  private creditSubscription(
    tokens: Spend['tokens'],
    reasoning?: number,
    request = false,
  ): UsageEvent {
    const model =
      this.servedModel ??
      this.turnModel ??
      concreteProfileModel(this.args.createProfile) ??
      concreteProfileModel(this.args.profile)
    if (!model) throw new Error('admitted subscription turn has no model')
    const receipt = priceSubscriptionTurn(
      model,
      this.servedModel ? 'observed' : 'requested',
      tokens,
      reasoning,
      request ? 'request' : 'unsegmented-turn',
    )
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
    this.sawUnknownCostReceipt = true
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
    if (this.nativeBilling()) return undefined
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

  private *credit(receipt: UsageReceipt, event?: SandboxEvent): Iterable<UsageEvent> {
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
        yield this.creditSubscription(
          {
            input,
            output,
            ...promptCacheTokenClasses(input, receipt.promptCache),
            ...(receipt.tokensKnown === false ? { tokensKnown: false } : {}),
          },
          receipt.reasoningTokens,
          event?.type === 'raw' || event?.type === 'llm_call',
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
