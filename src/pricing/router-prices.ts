/**
 * Model prices from the Router's catalog, the one source of model prices.
 *
 * `router-prices.generated.ts` is a copy of tangle-router `pricing/researched-provider-prices.json`
 * written by `scripts/sync-router-prices.mjs`; nothing here is maintained by hand. Runtime prices
 * every token a provider did not bill from it, so a run's API-equivalent cost and the Router's
 * charge for the same tokens use the same rates.
 */

import { ROUTER_PRICE_SOURCE, ROUTER_TOKEN_PRICES } from './router-prices.generated'

/** USD per token. A null cache rate means the Router lists none, so those tokens bill at `input`. */
export interface RouterTokenPrice {
  readonly provider: string
  readonly input: number
  readonly cachedInput: number | null
  readonly cacheWrite: number | null
  readonly output: number
  readonly tiers?: readonly {
    readonly inputTokensGreaterThan: number
    readonly inputMultiplier?: number
    readonly cachedInputMultiplier?: number
    readonly cacheWriteInputMultiplier?: number
    readonly outputMultiplier?: number
  }[]
}

export { ROUTER_PRICE_SOURCE }

/**
 * The Router's price for a model id as a harness or provider reports it: exact, then without a
 * `@snapshot` suffix, then its last path segment (`openai/gpt-6.1-sol` is `gpt-6.1-sol`), each
 * as written and lowercased. Undefined when the Router prices no such model.
 */
function routerTokenPrice(model: string): RouterTokenPrice | undefined {
  const bare = (model.split('@')[0] ?? model).trim()
  const last = bare.slice(bare.lastIndexOf('/') + 1)
  for (const id of [model, bare, bare.toLowerCase(), last, last.toLowerCase()]) {
    if (Object.hasOwn(ROUTER_TOKEN_PRICES, id)) return ROUTER_TOKEN_PRICES[id]
  }
  return undefined
}

/**
 * Why a subscription turn cannot take its seat for want of a catalog price, or undefined. A seat bills
 * no Router price, so only a caller that values the turn in catalog dollars needs one: a node's dollar
 * ceiling (`maxUsd`) or one above it, which counts each turn's catalog value and would close after
 * a turn it cannot price, and a search's subscription lane. A turn under no ceiling runs on any
 * model, and its receipt records the tokens with no dollar value.
 */
export function subscriptionPricingRefusal(model: string | undefined): string | undefined {
  if (model === undefined || !model.trim()) return 'subscription turn has no model to price'
  if (routerTokenPrice(model) === undefined) {
    return `subscription model ${JSON.stringify(model)} has no Router catalog price`
  }
  return undefined
}

export interface TokenWork {
  readonly model: string
  /** The whole prompt, cache reads and writes included. */
  readonly inputTokens: number
  readonly outputTokens: number
  /** Prompt tokens served from the provider's cache, part of `inputTokens`. */
  readonly cacheReadTokens?: number
  /** Prompt tokens written to the provider's cache, part of `inputTokens`. */
  readonly cacheWriteTokens?: number
}

const count = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0

/**
 * What the Router would charge for this work at the model's base rates, or undefined when it
 * prices no such model or a count is not a non-negative number. Cache reads and writes bill at
 * their own rates when the Router lists them. A request uses its prompt-size tier. Historical
 * run totals use base rates. A turn with unknown request boundaries cannot establish a tier.
 */
export function priceTokens(
  work: TokenWork,
  scope: 'aggregate' | 'request' | 'unsegmented-turn' = 'aggregate',
): number | undefined {
  const price = routerTokenPrice(work.model)
  if (price === undefined) return undefined
  const cacheRead = work.cacheReadTokens ?? 0
  const cacheWrite = work.cacheWriteTokens ?? 0
  if (![work.inputTokens, work.outputTokens, cacheRead, cacheWrite].every(count)) return undefined
  if (cacheRead + cacheWrite > work.inputTokens) return undefined
  const tier =
    scope === 'aggregate'
      ? undefined
      : price.tiers?.reduce<NonNullable<RouterTokenPrice['tiers']>[number] | undefined>(
          (applied, candidate) =>
            work.inputTokens > candidate.inputTokensGreaterThan &&
            (!applied || candidate.inputTokensGreaterThan > applied.inputTokensGreaterThan)
              ? candidate
              : applied,
          undefined,
        )
  if (scope === 'unsegmented-turn' && tier) return undefined
  const fresh = work.inputTokens - cacheRead - cacheWrite
  return (
    fresh * price.input * (tier?.inputMultiplier ?? 1) +
    cacheRead * (price.cachedInput ?? price.input) * (tier?.cachedInputMultiplier ?? 1) +
    cacheWrite * (price.cacheWrite ?? price.input) * (tier?.cacheWriteInputMultiplier ?? 1) +
    work.outputTokens * price.output * (tier?.outputMultiplier ?? 1)
  )
}
