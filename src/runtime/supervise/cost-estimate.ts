/** Unreceipted work stays `usdKnown: false`. Native billing stays uncaptured. */

import type { AgentProfile } from '@tangle-network/agent-interface'
import { priceTokens, ROUTER_PRICE_SOURCE } from '../../pricing/router-prices'
import type { LoopTokenUsage } from '../types'
import { cloneTokenUsage, hasCompleteCacheBreakdown } from '../util'
import type { SubscriptionTurnPrice } from './contracts/accounting'
import { concreteProfileModel } from './model-policy'
import type { Spend, UsageEvent } from './types'

export function priceSubscriptionTurn(
  model: string,
  modelSource: SubscriptionTurnPrice['modelSource'],
  usage: LoopTokenUsage,
  reasoningOutputTokens?: number,
  granularity: SubscriptionTurnPrice['granularity'] = 'unsegmented-turn',
): SubscriptionTurnPrice {
  const tokens = cloneTokenUsage(usage)
  // A terminal delta can refine the reasoning split of earlier requests. Its own output
  // and catalog value remain valid when that split cannot be assigned to the remainder.
  const hasPriceInputs = tokens.tokensKnown !== false && hasCompleteCacheBreakdown(tokens)
  const unallocatedReasoning =
    granularity === 'unsegmented-turn' &&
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

/** A receipt of a turn, marked when it holds no use: the turn failed, or it finished and reported
 *  nothing at all, or (`reported`) other receipts of the turn hold what it did report. */
export function markedTurnReceipt(
  receipt: SubscriptionTurnPrice,
  turn: { readonly failed: boolean; readonly reported: boolean },
): SubscriptionTurnPrice {
  const { tokens } = receipt
  if (tokens.tokensKnown !== false || tokens.input !== 0 || tokens.output !== 0) return receipt
  if (turn.failed) return { ...receipt, failed: true }
  return { ...receipt, unreported: turn.reported ? 'rest' : 'turn' }
}

/** `spend` with the rest of its turn unreported, because the turn failed or was cut off. On a
 *  subscription that rest bills nothing and stays an unpriced receipt; any other bill is unknown. */
export function unreportedUse(spend: Spend, profile: Pick<AgentProfile, 'model'>): Spend {
  const model =
    profile.model?.metadata?.credentialSource === 'subscription'
      ? concreteProfileModel(profile)
      : undefined
  if (model === undefined) return { ...spend, tokensKnown: false, usdKnown: false }
  const turns = spend.subscriptionTurns ?? []
  return {
    ...spend,
    tokensKnown: false,
    subscriptionTurns: turns.some((turn) => turn.failed === true)
      ? turns
      : [
          ...turns,
          markedTurnReceipt(
            priceSubscriptionTurn(model, 'requested', { input: 0, output: 0, tokensKnown: false }),
            { failed: true, reported: false },
          ),
        ],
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
