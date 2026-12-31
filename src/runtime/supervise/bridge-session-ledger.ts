import { ValidationError } from '../../errors'
import {
  addHarnessUsage,
  type CodexRolloutStoreReader,
  type CodexRolloutStoreRef,
  type CodexStoreDelta,
  createCodexRolloutStoreReader,
  harnessUsageIsEmpty,
} from '../codex-rollout-store'
import { createSandboxUsageLedger } from '../sandbox-events'
import {
  addTokenUsage,
  budgetUsd,
  promptCacheTokenClasses,
  subscriptionTurnsCounted,
  zeroSpend,
  zeroTokenUsage,
} from '../util'
import type { BridgeHarnessStore } from './bridge-config'
import type { BridgeObservation } from './bridge-executor'
import type { BridgeInferenceUsage, BridgeStreamChunk } from './bridge-protocol'
import { markedTurnReceipt, priceSubscriptionTurn, priceUnreceiptedWork } from './cost-estimate'
import { contentRef } from './executor-outcome'
import type {
  ExecutorResult,
  ExecutorToolCall,
  Spend,
  TokenUsageProvenance,
  UsageEvent,
} from './types'

type TokensEvent = Extract<UsageEvent, { kind: 'tokens' }>

/** One turn's own accounting, kept apart from the run-wide totals. */
interface BridgeTurnTally {
  text: string
  finalOutput?: { readonly value: unknown }
  subscriptionStream: ReturnType<typeof createSandboxUsageLedger>
  sawTokenUsage: boolean
  tokensKnown: boolean
  sawCostStatus: boolean
  usdKnown: boolean
  knownCostSubtotal: number
  costProvenance: 'provider-receipt' | 'billing-receipt' | undefined
  // The producer's estimate for this turn; `undefined` when it sent none.
  estimatedCostSubtotal: number | undefined
  // This turn's own totals, so an unreceipted turn is priced on what IT presented.
  tokens: ReturnType<typeof zeroTokenUsage>
  servedModel?: string
}

function newTurnTally(): BridgeTurnTally {
  return {
    text: '',
    subscriptionStream: createSandboxUsageLedger(),
    sawTokenUsage: false,
    tokensKnown: true,
    sawCostStatus: false,
    usdKnown: true,
    knownCostSubtotal: 0,
    costProvenance: undefined,
    estimatedCostSubtotal: undefined,
    tokens: zeroTokenUsage(),
  }
}

/** Open the named harness store. No reader is a refusal, not a silent `{0, 0}`. */
export function openBridgeHarnessStore(
  store: BridgeHarnessStore | undefined,
): CodexRolloutStoreReader | undefined {
  if (store === undefined) return undefined
  if (store.harness !== 'codex') {
    throw new ValidationError(
      `bridgeExecutor: harnessStore.harness ${JSON.stringify(store.harness)} has no store reader; only "codex" is readable today`,
    )
  }
  const ref: CodexRolloutStoreRef = {
    root: store.root,
    ...(store.workspaceRoot === undefined ? {} : { workspaceRoot: store.workspaceRoot }),
  }
  return createCodexRolloutStoreReader(ref)
}

/** One turn of the harness store. A failed read is noted and returns nothing. */
export async function readHarnessStoreDelta(
  reader: CodexRolloutStoreReader,
  observation: BridgeObservation,
): Promise<CodexStoreDelta | undefined> {
  try {
    return await reader.read()
  } catch (err) {
    observation.activity.push({
      at: Date.now(),
      kind: 'note',
      label: 'harness-store-unreadable',
      detail: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
}

/** Receipt tokens, or why none. Both totals required; cache counters only classify.
 *  No per-harness bridge decoder. */
function readBridgeReceiptTokens(
  usage: BridgeInferenceUsage | undefined,
): { event: TokensEvent } | { reason: string } {
  if (usage === undefined) {
    return { reason: 'usage-unreadable: the turn receipt carried no bridge inference observation' }
  }
  const input = usage.inputTokens
  const output = usage.outputTokens
  if (input === undefined || output === undefined) {
    const missing = [
      ...(input === undefined ? ['prompt'] : []),
      ...(output === undefined ? ['completion'] : []),
    ].join(' and ')
    return { reason: `usage-unreadable: the turn receipt named no ${missing} total` }
  }
  const counts = [
    input,
    output,
    usage.freshInputTokens,
    usage.cacheReadInputTokens,
    usage.cacheWriteInputTokens,
  ]
  if (
    counts.some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
    (usage.cacheReadInputTokens ?? 0) + (usage.cacheWriteInputTokens ?? 0) > input
  ) {
    return { reason: 'usage-unreadable: invalid terminal bridge counters' }
  }
  const fresh = usage.freshInputTokens
  const classes = promptCacheTokenClasses(input, {
    ...(usage.cacheReadInputTokens === undefined ? {} : { readTokens: usage.cacheReadInputTokens }),
    ...(usage.cacheWriteInputTokens === undefined
      ? {}
      : { writeTokens: usage.cacheWriteInputTokens }),
  })
  // Carry a fresh count the cache split missed. A contradiction stays unclassified.
  const declaredFresh =
    classes.freshInput === undefined && fresh !== undefined && fresh <= input
      ? { freshInput: fresh, cacheBreakdownKnown: false as const }
      : {}
  const contradiction =
    classes.freshInput !== undefined && fresh !== undefined && fresh !== classes.freshInput
      ? { cacheBreakdownKnown: false as const }
      : {}
  return {
    event: {
      kind: 'tokens',
      input,
      output,
      ...classes,
      ...declaredFresh,
      ...contradiction,
    },
  }
}

/** One cli-bridge session: what each turn proved, what stayed unknown, and the settled artifact. */
export class BridgeSessionLedger {
  readonly tokens = zeroTokenUsage()
  readonly subscriptionTurns: ReturnType<typeof priceSubscriptionTurn>[] = []
  tokensKnown = true
  // Floor reason, under the key `sumSandboxUsage` reads.
  tokensUnknownReason: string | undefined
  usd = 0
  usdKnown = true
  // The part of `usd` this runtime priced from the catalog; the rest was billed by a provider.
  estimatedUsdCharged = 0
  estimatedUsd = 0
  sawEstimatedUsd = false
  turns = 0
  transportAttempts = 0
  lastText = ''
  lastFinalOutput: { readonly value: unknown } | undefined
  observedModel: string | undefined
  observedSystemFingerprint: string | undefined
  readonly toolCalls: ExecutorToolCall[] = []
  // `PromptCacheUsage` keys. A private dialect charges a re-read prefix in full.
  readonly promptCache: { freshInput?: number; readTokens?: number; writeTokens?: number } = {}
  // Which evidence the tokens came from; `undefined` until the first count lands.
  tokensProvenance: TokenUsageProvenance | undefined
  turn: BridgeTurnTally = newTurnTally()

  beginTurn(): void {
    this.turn = newTurnTally()
  }

  private creditPromptCache(event: TokensEvent): void {
    const { promptCache } = this
    if (event.freshInput !== undefined) {
      promptCache.freshInput = (promptCache.freshInput ?? 0) + event.freshInput
    }
    if (event.cacheRead !== undefined) {
      promptCache.readTokens = (promptCache.readTokens ?? 0) + event.cacheRead
    }
    if (event.cacheWrite !== undefined) {
      promptCache.writeTokens = (promptCache.writeTokens ?? 0) + event.cacheWrite
    }
  }

  private creditProvenance(source: TokenUsageProvenance): void {
    this.tokensProvenance =
      this.tokensProvenance === undefined || this.tokensProvenance === source ? source : 'mixed'
  }

  private creditTurnTokens(event: TokensEvent, source: TokenUsageProvenance): void {
    this.turn.sawTokenUsage = true
    this.creditProvenance(source)
    addTokenUsage(this.turn.tokens, event)
    addTokenUsage(this.tokens, event)
  }

  *creditStreamUsage(usage: NonNullable<BridgeStreamChunk['usage']>): Generator<UsageEvent> {
    const usageEvent: TokensEvent = {
      kind: 'tokens',
      input: usage.input,
      output: usage.output,
      ...(usage.known ? {} : { tokensKnown: false }),
      ...(usage.promptCache?.freshInput !== undefined
        ? { freshInput: usage.promptCache.freshInput }
        : {}),
      ...(usage.promptCache?.readInput !== undefined
        ? { cacheRead: usage.promptCache.readInput }
        : {}),
      ...(usage.promptCache?.writeInput !== undefined
        ? { cacheWrite: usage.promptCache.writeInput }
        : {}),
    }
    this.creditTurnTokens(usageEvent, 'stream-receipt')
    if (!usage.known) this.turn.tokensKnown = false
    yield usageEvent
    this.creditPromptCache(usageEvent)
  }

  *creditSubscriptionStream(
    chunk: BridgeStreamChunk,
    requestedModel: string,
  ): Generator<UsageEvent> {
    const usage = chunk.usage
    if (!usage) return
    const scope = chunk.costScope === 'total' ? 'cumulative' : 'delta'
    const call = this.turn.subscriptionStream.observe(
      {
        type: 'usage',
        data: {
          usageMode: scope,
          usage: {
            inputTokens: usage.input,
            outputTokens: usage.output,
            ...(usage.known ? {} : { tokensKnown: false }),
            cacheReadInputTokens: usage.promptCache?.readInput,
            cacheCreationInputTokens: usage.promptCache?.writeInput,
          },
        },
      },
      requestedModel,
    )
    if (!call || (!call.tokensIn && !call.tokensOut && call.tokensKnown !== false)) return
    const input = call.tokensIn ?? 0
    const event: TokensEvent = {
      kind: 'tokens',
      input,
      output: call.tokensOut ?? 0,
      ...promptCacheTokenClasses(input, call.promptCache),
      ...(call.tokensKnown === false ? { tokensKnown: false } : {}),
    }
    this.creditTurnTokens(event, 'stream-receipt')
    if (event.tokensKnown === false) this.turn.tokensKnown = false
    this.creditPromptCache(event)
    const receipt = markedTurnReceipt(
      priceSubscriptionTurn(
        this.turn.servedModel ?? requestedModel,
        this.turn.servedModel ? 'observed' : 'requested',
        event,
        undefined,
        usage.modelRequests === 1 ? 'request' : 'unsegmented-turn',
      ),
      // `settleTurn` says whether the whole turn reported nothing.
      { failed: false, reported: true },
    )
    this.subscriptionTurns.push(receipt)
    yield event
    yield { kind: 'subscription-turn', receipt }
  }

  subscriptionLimitReached(maxUsd: number | undefined): boolean {
    return (
      maxUsd !== undefined &&
      (!subscriptionTurnsCounted(this.subscriptionTurns) ||
        budgetUsd({ ...zeroSpend(), subscriptionTurns: this.subscriptionTurns }) >= maxUsd)
    )
  }

  *creditStreamCost(chunk: BridgeStreamChunk): Generator<UsageEvent> {
    const { turn } = this
    if (chunk.costProvenance !== undefined) turn.costProvenance = chunk.costProvenance
    if (chunk.costKnown !== undefined) {
      turn.sawCostStatus = true
      if (!chunk.costKnown) turn.usdKnown = false
      // A trusted total is the complete charge: it supersedes earlier incomplete subtotals.
      if (chunk.costKnown && chunk.costScope === 'total') turn.usdKnown = true
    }
    if (typeof chunk.cost === 'number') {
      const increment =
        chunk.costScope === 'total' ? chunk.cost - turn.knownCostSubtotal : chunk.cost
      if (increment < 0) {
        throw new ValidationError('bridgeExecutor: total billed cost decreased within a turn')
      }
      turn.knownCostSubtotal += increment
      if (increment > 0) {
        this.usd += increment
        yield {
          kind: 'cost',
          usdKnown: true,
          usd: increment,
          provenance: turn.costProvenance ?? 'provider-receipt',
        }
      }
    }
    if (typeof chunk.estimatedCost === 'number') {
      const subtotal = turn.estimatedCostSubtotal ?? 0
      const increment =
        chunk.costScope === 'total' ? chunk.estimatedCost - subtotal : chunk.estimatedCost
      if (increment < 0) {
        throw new ValidationError('bridgeExecutor: total estimated cost decreased within a turn')
      }
      turn.estimatedCostSubtotal = subtotal + increment
      this.estimatedUsd += increment
      this.sawEstimatedUsd = true
    }
  }

  /** Close the turn. Every unproven channel stays unknown, never zero. */
  async *settleTurn(
    receiptUsage: BridgeInferenceUsage | undefined,
    harnessStore: CodexRolloutStoreReader | undefined,
    observation: BridgeObservation,
    providerModel: string,
    credentialSource?: unknown,
    codexTerminalMatched?: boolean,
    failed = false,
  ): AsyncGenerator<UsageEvent> {
    // No usage frame is not free. Read the receipt after the stream so both are charged once.
    const receipt = readBridgeReceiptTokens(receiptUsage)
    const requiresTerminal =
      credentialSource === 'subscription' && codexTerminalMatched !== undefined
    const terminalKnown = codexTerminalMatched === true && 'event' in receipt
    if (requiresTerminal && this.turn.sawTokenUsage && 'event' in receipt) {
      // A terminal receipt can include work after the last streamed request. The
      // same cumulative ledger credits only that difference and detects regression.
      const { input, output, cacheRead, cacheWrite } = receipt.event
      yield* this.creditSubscriptionStream(
        {
          costScope: 'total',
          usage: {
            input,
            output,
            known: terminalKnown,
            promptCache: { readInput: cacheRead, writeInput: cacheWrite },
          },
        },
        providerModel,
      )
    } else if (!this.turn.sawTokenUsage) {
      if ('event' in receipt) {
        this.creditTurnTokens(receipt.event, 'stream-receipt')
        yield receipt.event
        this.creditPromptCache(receipt.event)
      } else {
        // The FIRST reason is kept.
        this.tokensUnknownReason ??= receipt.reason
      }
    }
    const streamedSubscription = this.turn.subscriptionStream.tokenUsage()
    const pricedStream = streamedSubscription.input > 0 || streamedSubscription.output > 0
    if (harnessStore) yield* this.creditHarnessStore(harnessStore, observation)
    const { turn } = this
    if (requiresTerminal && !terminalKnown) {
      turn.tokensKnown = false
      this.tokensUnknownReason ??=
        'reason' in receipt
          ? receipt.reason
          : 'usage-unreadable: incomplete terminal bridge accounting'
      yield { kind: 'tokens', input: 0, output: 0, tokensKnown: false }
    }
    if (!turn.sawTokenUsage || !turn.tokensKnown) this.tokensKnown = false
    if (credentialSource === 'subscription') {
      const tokens = { ...turn.tokens }
      if (pricedStream) {
        tokens.input -= streamedSubscription.input
        tokens.output -= streamedSubscription.output
        for (const key of ['freshInput', 'cacheRead', 'cacheWrite'] as const) {
          if (tokens[key] !== undefined) tokens[key] -= streamedSubscription[key] ?? 0
        }
        if (!tokens.input && !tokens.output && turn.tokensKnown) return
      }
      const valued = priceSubscriptionTurn(
        turn.servedModel ?? providerModel,
        turn.servedModel ? 'observed' : 'requested',
        { ...tokens, ...(turn.tokensKnown && turn.sawTokenUsage ? {} : { tokensKnown: false }) },
      )
      const receipt = markedTurnReceipt(valued, { failed, reported: pricedStream })
      this.subscriptionTurns.push(receipt)
      yield { kind: 'subscription-turn', receipt }
    } else if (!turn.sawCostStatus || !turn.usdKnown) {
      this.usdKnown = false
      yield this.priceUnreceiptedTurn(providerModel, credentialSource)
    }
  }

  // Every turn: a seat receipt still credits native children, never the same tokens twice.
  private async *creditHarnessStore(
    harnessStore: CodexRolloutStoreReader,
    observation: BridgeObservation,
  ): AsyncGenerator<UsageEvent> {
    const delta = await readHarnessStoreDelta(harnessStore, observation)
    if (!delta) return
    const charged = this.turn.sawTokenUsage
      ? delta.native
      : addHarnessUsage(delta.seat, delta.native)
    if (!harnessUsageIsEmpty(charged)) {
      const event: TokensEvent = {
        kind: 'tokens',
        input: charged.input,
        output: charged.output,
        ...promptCacheTokenClasses(charged.input, {
          ...(charged.cachedInput === undefined ? {} : { readTokens: charged.cachedInput }),
          ...(charged.cacheWriteInput === undefined
            ? {}
            : { writeTokens: charged.cacheWriteInput }),
        }),
        provenance: 'harness-store',
      }
      this.creditTurnTokens(event, 'harness-store')
      this.creditPromptCache(event)
      yield event
    }
    // A fork this reader cannot attribute is named, never charged and never silently zero.
    if (delta.unresolved.length > 0) {
      this.turn.tokensKnown = false
      this.tokensUnknownReason ??= `harness-store: ${delta.unresolved.length} forked rollout(s) could not be attributed to a turn; ${delta.unresolved[0]?.reason ?? 'no reason recorded'}`
    }
  }

  // The provider path's rule: a subscription seat stays unpriced, the producer's estimate wins,
  // and the catalog prices only a turn that billed nothing. The event stays `usdKnown: false`.
  private priceUnreceiptedTurn(providerModel: string, credentialSource?: unknown): UsageEvent {
    const { turn } = this
    const estimate = credentialSource === 'subscription' ? undefined : turn.estimatedCostSubtotal
    const priced: Extract<UsageEvent, { kind: 'cost' }> =
      estimate !== undefined
        ? {
            kind: 'cost',
            usd: estimate,
            usdKnown: false,
            usdEstimated: estimate,
            provenance: 'catalog-estimate',
          }
        : turn.knownCostSubtotal === 0
          ? priceUnreceiptedWork({
              inputTokens: turn.tokens.input,
              outputTokens: turn.tokens.output,
              model: this.observedModel ?? providerModel,
              ...(credentialSource === 'subscription' ? { credentialSource } : {}),
            })
          : { kind: 'cost', usd: 0, usdKnown: false, provenance: 'uncaptured' }
    if (priced.usdKnown === false && priced.usdEstimated !== undefined) {
      this.estimatedUsdCharged += priced.usdEstimated
    }
    this.usd += priced.usd
    return priced
  }

  artifact(sessionId: string, startedAt: number, outputFormat?: 'json'): ExecutorResult<unknown> {
    const spent: Spend = {
      iterations: this.turns,
      tokens: this.tokens,
      ...(this.tokensKnown ? {} : { tokensKnown: false }),
      usd: this.usd,
      ...(this.subscriptionTurns.length ? { subscriptionTurns: [...this.subscriptionTurns] } : {}),
      ...(this.usdKnown ? {} : { usdKnown: false }),
      ...(this.estimatedUsdCharged > 0 ? { usdEstimated: this.estimatedUsdCharged } : {}),
      ms: Date.now() - startedAt,
      // Only a provenance OTHER than the live stream is stated.
      ...(this.tokensProvenance === undefined || this.tokensProvenance === 'stream-receipt'
        ? {}
        : { tokensProvenance: this.tokensProvenance }),
    }
    const { observedModel, observedSystemFingerprint, promptCache, tokensUnknownReason } = this
    if (outputFormat === 'json' && this.lastFinalOutput === undefined)
      throw new ValidationError(
        'bridgeExecutor: successful graph turn omitted Bridge final_output JSON',
      )
    const out =
      outputFormat === 'json'
        ? this.lastFinalOutput!.value
        : ({
            content: this.lastText,
            ...(observedModel !== undefined ? { model: observedModel } : {}),
            ...(observedSystemFingerprint ? { system_fingerprint: observedSystemFingerprint } : {}),
            toolCalls: this.toolCalls,
            transportAttempts: this.transportAttempts,
            ...(Object.keys(promptCache).length > 0 ? { promptCache } : {}),
            ...(this.sawEstimatedUsd ? { estimatedCostUsd: this.estimatedUsd } : {}),
            ...(this.tokensKnown || tokensUnknownReason === undefined
              ? {}
              : { tokensUnknownReason }),
          } as unknown)
    return {
      outRef: contentRef('bridge', {
        model: observedModel ?? null,
        session: sessionId,
        output: out,
      }),
      out,
      spent,
    }
  }
}
