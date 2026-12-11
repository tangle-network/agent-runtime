/** Unreceipted work stays `usdKnown: false`. Native billing stays uncaptured. */

import { priceTokens, ROUTER_PRICE_SOURCE } from '../../pricing/router-prices'
import type { LoopTokenUsage } from '../types'
import { cloneTokenUsage, hasCompleteCacheBreakdown } from '../util'
import type { SubscriptionTurnPrice } from './contracts/accounting'
import type { UsageEvent } from './types'

export function priceSubscriptionTurn(
  model: string,
  modelSource: SubscriptionTurnPrice['modelSource'],
  usage: LoopTokenUsage,
  reasoningOutputTokens?: number,
  granularity: SubscriptionTurnPrice['granularity'] = 'unsegmented-turn',
): SubscriptionTurnPrice {
  const tokens = cloneTokenUsage(usage)
  // A partial terminal delta can classify output already accounted for by earlier requests.
  // It cannot assign those reasoning tokens to the unpriced remainder.
  const hasPriceInputs = tokens.tokensKnown !== false && hasCompleteCacheBreakdown(tokens)
  const unallocatedReasoning =
    granularity === 'unsegmented-turn' &&
    !hasPriceInputs &&
    reasoningOutputTokens !== undefined &&
    Number.isSafeInteger(reasoningOutputTokens) &&
    reasoningOutputTokens > tokens.output
  const usd = !hasPriceInputs
    ? undefined
    : priceTokens(
        {
          model,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          ...(tokens.cacheRead === undefined ? {} : { cacheReadTokens: tokens.cacheRead }),
          ...(tokens.cacheWrite === undefined ? {} : { cacheWriteTokens: tokens.cacheWrite }),
        },
        granularity,
      )
  return {
    model,
    modelSource,
    catalogRevision: ROUTER_PRICE_SOURCE.commit,
    granularity,
    ...(reasoningOutputTokens === undefined || unallocatedReasoning
      ? {}
      : { reasoningOutputTokens }),
    tokens,
    ...(usd === undefined ? {} : { usd }),
  }
}

interface UnreceiptedWork {
  /** Whole prompt total, cache reads and writes included. */
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** Absent or unpriced model yields no dollars. */
  model: string | undefined
  /** Subscription and free credential intent forbid a Router cost estimate. */
  credentialSource?: string
}

export function priceUnreceiptedWork(work: UnreceiptedWork): Extract<UsageEvent, { kind: 'cost' }> {
  const unknown = { kind: 'cost', usd: 0, usdKnown: false, provenance: 'uncaptured' } as const
  if (
    work.credentialSource === 'subscription' ||
    work.credentialSource === 'free' ||
    work.model === undefined
  )
    return unknown
  const usd = priceTokens({
    model: work.model,
    inputTokens: work.inputTokens,
    outputTokens: work.outputTokens,
    ...(work.cacheReadTokens === undefined ? {} : { cacheReadTokens: work.cacheReadTokens }),
    ...(work.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: work.cacheWriteTokens }),
  })
  if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return unknown
  return { kind: 'cost', usd, usdKnown: false, usdEstimated: usd, provenance: 'catalog-estimate' }
}
