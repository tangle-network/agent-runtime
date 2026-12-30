import { mulberry32 } from '@tangle-network/agent-eval/statistics'
import { contentAddress } from '../../durable/content-address'
import type { RouteMatch } from './coordination-route-contracts'

/** A match's selected value: the value a pointer resolved to or a counter's count, or nothing. */
export type RouteSelection =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false }

/** The tests a match may carry; exactly one per match. */
export const routeTestKeys = ['equals', 'in', 'exists', 'gt', 'gte', 'lt', 'lte'] as const

/**
 * Whether a match's one test holds over its selection. The flow's route conditions and a stored
 * graph's final check both judge with this, so a condition means the same in both places.
 */
export function routeTestHolds(match: RouteMatch, selected: RouteSelection): boolean {
  if ('exists' in match) return selected.found === match.exists
  if (!selected.found) return false
  const value = selected.value
  if ('equals' in match) return value === match.equals
  if ('in' in match) return match.in.some((candidate) => candidate === value)
  // A threshold never holds over a missing field, a string or a non-finite number.
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if ('gt' in match) return value > match.gt
  if ('gte' in match) return value >= match.gte
  if ('lt' in match) return value < match.lt
  return value <= match.lte
}

/**
 * The index a routes edge's seeded draw picks among `count` elements on one firing of the edge:
 * uniform over `0..count-1`, and a pure function of the seed, the edge id and which firing it is
 * (1-based), so a resumed or replayed run draws the same element. The stream is agent-eval's
 * `mulberry32`, seeded with the first 32 bits of the content address of `{ seed, edge, firing }`.
 */
export function routeDrawIndex(
  draw: { readonly seed: number; readonly edge: string; readonly firing: number },
  count: number,
): number {
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(`routeDrawIndex: count must be a positive integer, got ${count}`)
  }
  const address = contentAddress({ seed: draw.seed, edge: draw.edge, firing: draw.firing })
  const stream = mulberry32(
    Number.parseInt(address.slice('sha256:'.length, 'sha256:'.length + 8), 16),
  )
  return Math.min(count - 1, Math.floor(stream() * count))
}
