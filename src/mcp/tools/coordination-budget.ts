import type { BudgetViolation, SpawnRejection } from '../../runtime'
import type { ReservationShortfall } from '../../runtime/supervise/budget'
import type { CoordinationToolsOptions, SpawnRefusalCause } from './coordination-contracts'

/** Each channel spent beyond its budget, as spent of budget: `tokens 235,857 of 42,000` or
 *  `deadline 3,857 s of 2,400 s`. */
export function budgetOverspendText(violation: BudgetViolation): string {
  const count = (value: number) => value.toLocaleString('en-US')
  return violation.overspent
    .map((entry) =>
      entry.channel === 'deadline'
        ? `deadline ${count(Math.round(entry.spent / 1000))} s of ${count(Math.round(entry.reserved / 1000))} s`
        : `${entry.channel} ${count(entry.spent)} of ${count(entry.reserved)}`,
    )
    .join('; ')
}

/** What a manager can do with a keyed worker its budget stopped. */
export const BUDGET_STOP_NEXT =
  'spawn_worker with the same key and a larger budget continues this session where it stopped; ' +
  'cancel_worker releases it'

/** Every cause at zero — a pre-flight publishes its whole ledger from the first read. */
export function emptyPreflightCounts(): Record<SpawnRefusalCause, number> {
  return { 'model-route': 0, 'bridge-full': 0, 'unmountable-tool': 0, 'unprovisionable-profile': 0 }
}

/**
 * The optional per-spawn budget `spawn_worker` and `run_graph` take. A run whose budget declares
 * no `maxUsd` admits no child budget that names one, at any amount (`usd-unbudgeted`), so the
 * argument is not offered there. A scope whose readout does not say (a test double) counts as
 * capped, so every field stays offered.
 */
export function spawnBudgetArg(opts: CoordinationToolsOptions) {
  const usdCapped =
    (opts.scope.budget as { readonly usdCapped?: boolean } | undefined)?.usdCapped !== false
  return {
    type: 'object',
    description:
      'Optional per-spawn budget that merges over the per-worker default (per field). ' +
      'Only set the ceilings this sub-task needs raised; the conserved pool still fences, and a ' +
      'spawn is admitted only when what it asks fits in what is free now.' +
      (usdCapped
        ? ' This run has a dollar limit. It closes for good once a worker finishes whose cost ' +
          'nobody reported, and then no further worker starts.'
        : ' This run has no dollar limit, so a budget takes no maxUsd.'),
    properties: {
      maxIterations: { type: 'number', minimum: 0 },
      maxTokens: { type: 'number', minimum: 0 },
      ...(usdCapped ? { maxUsd: { type: 'number', minimum: 0 } } : {}),
      deadlineMs: { type: 'number', minimum: 0 },
      resources: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          properties: {
            unit: { type: 'string', minLength: 1 },
            limit: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          },
          required: ['unit', 'limit'],
        },
      },
    },
  }
}

function budgetField(channel: ReservationShortfall['channel']): string {
  return channel.startsWith('resource:')
    ? `resources.${channel.slice('resource:'.length)}.limit`
    : BUDGET_FIELD[channel as 'tokens' | 'iterations' | 'usd']
}

/**
 * The most a new spawn can reserve on a short channel: what the pool has free now. A fresh spawn
 * never waits for budget (only for a worker slot), so what running workers hold does not count
 * until each settles and returns its unspent share. This is the one sum the refusal states and the
 * default slice is lowered to.
 */
export function spawnRoom(shortfall: ReservationShortfall): number {
  return Math.max(0, shortfall.free)
}

/** One clause per short channel. Iterations can be requested at exactly the room: a driver's own
 *  turns charge none. Tokens and dollars cannot: the driver's next turn is metered from the same
 *  pool before its retry reaches admission, so the clause says to leave room. */
function shortfallClause(shortfall: ReservationShortfall): string {
  const { channel, requested } = shortfall
  const field = budgetField(channel)
  if (shortfall.closedByUnknownSpend === true) {
    return `${channel} is closed: work with unmeasured ${channel} usage ran under the run's enforced limit, so this run admits no further spawn at any budget`
  }
  const asked = `this spawn asked for budget.${field} ${requested}`
  const held = shortfall.held ?? 0
  const room = spawnRoom(shortfall)
  const returning =
    held > 0
      ? `; ${held} more is reserved by your workers and returns to the pool only as each settles`
      : ''
  if (room === 0) {
    return held > 0
      ? `${channel} has nothing free now (${asked})${returning}, so wait for a settlement before spawning`
      : `${channel} has nothing free and none reserved by your workers (${asked})`
  }
  if (channel === 'iterations' || channel.startsWith('resource:')) {
    return `${channel} has ${room} free (${asked}); budget.${field} at most ${room} fits now${returning}`
  }
  return `${channel} has ${room} free now (${asked}); your own turns draw ${channel} from this same pool before a retry is admitted, so ask for well under ${room}${returning}`
}

/** How a refused key says that its journaled spawn had another profile or task. */
export const keyConflictReason =
  "this key is already recorded for a different profile or task in this run's journal"

/**
 * The reason text `spawn_worker` returns for a refused spawn. Every rejection kind names its own
 * cause: a live-worker cap, a depth limit, or a key collision is not an empty budget, and telling a
 * driver "no allocation left" for those sends it after the wrong fix. A `budget-exhausted` refusal
 * names every channel that did not fit and the amounts, so the driver can size its next request.
 */
export function spawnRefusalReason(
  reason: SpawnRejection,
  shortfalls: readonly ReservationShortfall[] | undefined,
  pinned: {
    readonly usdUnbudgeted: string
    readonly inDoubt: string
    readonly scopeSettled: string
  },
): string {
  switch (reason) {
    case 'usd-unbudgeted':
      return pinned.usdUnbudgeted
    case 'in-doubt':
      return pinned.inDoubt
    case 'scope-settled':
      return pinned.scopeSettled
    case 'scope-aborted':
      return 'this run stopped admitting work (it was cancelled, passed its deadline, or too many children went down); no further worker can start'
    case 'depth-exceeded':
      return "this spawn would exceed the run's maxDepth; a worker at the deepest level cannot start children of its own"
    case 'duplicate-key':
      return 'a worker under this key is still live; wait for it to settle, or use a different key for different work'
    case 'key-conflict':
      return `${keyConflictReason}; use a new key for different work`
    case 'invalid-identity':
      return 'a keyed spawn needs a complete execution identity to journal, and this profile and task did not produce one; spawn again without a key'
    case 'budget-exhausted': {
      if (shortfalls === undefined || shortfalls.length === 0) {
        return "the conserved pool refused this spawn (budget-exhausted): the run's remaining budget cannot cover this worker's budget"
      }
      const closed = shortfalls.find((shortfall) => shortfall.closedByUnknownSpend === true)
      if (closed !== undefined) {
        const way =
          closed.channel === 'usd'
            ? 'without `maxUsd`, with `maxIterations` or `deadlineMs`, or `maxTokens` where the workers report tokens'
            : 'with a measurable or larger root budget'
        return `the run pool refused this spawn: ${shortfallClause(closed)}; the caller must re-run ${way}`
      }
      return `the run pool refused this spawn: ${shortfalls.map(shortfallClause).join('; ')}; or ask the caller for a larger root budget`
    }
  }
}

const BUDGET_FIELD: Readonly<Record<'tokens' | 'iterations' | 'usd', string>> = {
  tokens: 'maxTokens',
  iterations: 'maxIterations',
  usd: 'maxUsd',
}
