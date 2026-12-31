/**
 * The balances of one conserved budget pool, and the arithmetic that moves them. `createBudgetPool`
 * (`./budget`) owns tickets, the wait queue and the public contract; this module owns the numbers:
 * `total ≡ free + reserved + committed` per channel, the taint flags that say a balance is a
 * ceiling rather than a measurement, and the named-resource states.
 */

import {
  addSpend,
  budgetUsd,
  budgetUsdKnown,
  chargedTokens,
  hasCompleteCacheBreakdown,
  listedUsd,
  usdLimitHolds,
  zeroTokenUsage,
} from '../util'
import type {
  BudgetPoolRestore,
  ReservationFloor,
  ReservationShortfall,
  ReservationTicket,
} from './budget'
import { withBudgetResources } from './resources'
import { assertValidBudget, assertValidSpend } from './spend-validation'
import type { Budget, BudgetOverspend, Spend } from './types'

interface ResourceBalance {
  unit: string
  limit: number
  remaining: number
  reserved: number
  committed: number
  known: boolean
}

export interface BudgetLedger {
  readonly tokensCapped: boolean
  readonly iterationsCapped: boolean
  readonly usdCapped: boolean
  absoluteDeadlineMs: number
  readonly resources: Map<string, ResourceBalance>
  freeTokens: number
  reservedTokens: number
  /** Measured by the active driver but not yet journaled as a completed turn. */
  ownerTurn?: TokenMeasurement
  activeCharge: number
  activeFunded: number
  activeUnknown: number
  activeUnclassified: number
  parent?: { ledger: BudgetLedger; refresh: () => void }
  readonly drivers: Set<AbortController>
  committedTokens: number
  // Set once the pool records work with an unreported token count, never cleared. Unlike
  // `usdTainted` it does NOT close admission (refusing every
  // later reservation would turn one skipped usage report into a dead run): the cap is enforced on
  // what is known and `readout().tokensKnown` reports an under-count.
  tokensTainted: boolean
  // Set once the pool charges a spend whose cache split it could not read, never cleared: it was
  // charged at its rolled-up prompt total, an upper bound on newly-presented tokens. Same treatment
  // as `tokensTainted`. A restored uncertain reservation does NOT set it (a declared ceiling has no
  // cache composition to misread; `tokensTainted` already reports it).
  cacheBreakdownTainted: boolean
  freeUsd: number
  reservedUsd: number
  committedUsd: number
  /** This pool's own dollar limit; absent without one. */
  readonly maxUsd?: number
  /** Dollars spent below open tickets and not settled here yet, and how many of those tickets
   *  already hold work nobody can price. Read by `ledgerDollarStop` only. */
  activeUsd: number
  activeUsdUnknown: number
  /** The part of `committedUsd` and `activeUsd` that counts turns without an exact price at their
   *  highest one (`budgetUsd`). A refusal names it; no report calls it a cost. */
  highestUsd: number
  activeHighestUsd: number
  // Set once work here had no known dollar cost, with or without a limit here: `ledgerDollarStop`
  // reads it for every limit above, and it closes this pool's own limit.
  usdTainted: boolean
  // Reporting only: set whenever ANY recorded work carried `usdKnown: false`, capped or not, so
  // the readout never presents a lower bound as a measured dollar total.
  usdMeasured: boolean
  freeIterations: number
  reservedIterations: number
  committedIterations: number
  /** The owner's own observed work. It spends the owner's kept share (`ReservationFloor`) first. */
  ownerSpent: Spend
}

// An unsettled receipt consumes its ticket first. Only the excess can reduce
// unallocated backing. It must disappear as the same spend is committed or rebased.
interface TokenMeasurement {
  committedTokens: number
  tokensKnown: boolean
  cacheBreakdownKnown: boolean
}

export interface TrackedTicket {
  ticket: ReservationTicket
  keep?: ReservationFloor
  child?: BudgetLedger
  stream?: TokenMeasurement
  streamUsd?: { readonly usd: number; readonly highest: number; readonly unknown: boolean }
  applied?: TokenMeasurement
  appliedUsd?: { readonly usd: number; readonly highest: number; readonly unknown: boolean }
  funded?: number
}

export function measuredTokens(tokens: Spend['tokens'], known = true): TokenMeasurement {
  return {
    committedTokens: chargedTokens(tokens),
    tokensKnown: known && tokens.tokensKnown !== false,
    cacheBreakdownKnown: hasCompleteCacheBreakdown(tokens),
  }
}

export function ledgerTokenReadout(l: BudgetLedger) {
  const pending = l.ownerTurn?.committedTokens ?? 0
  return {
    tokensLeft: l.freeTokens - (l.tokensCapped ? pending + l.activeCharge - l.activeFunded : 0),
    reservedTokens: l.reservedTokens - l.activeFunded,
    committedTokens: l.committedTokens + pending + l.activeCharge,
    tokensKnown: !l.tokensTainted && !l.activeUnknown && l.ownerTurn?.tokensKnown !== false,
    cacheBreakdownKnown:
      !l.cacheBreakdownTainted &&
      !l.activeUnclassified &&
      l.ownerTurn?.cacheBreakdownKnown !== false,
  }
}

// Public backing survives a pause or remount at face value until reconciliation.
// Keep its measured portion visible so callers can distinguish spent and refundable
// tokens while free + reserved + committed still equals the original grant.
export function ledgerPublicTokens(l: BudgetLedger) {
  const balance = ledgerTokenReadout(l)
  const pendingTokens = balance.committedTokens - l.committedTokens
  if (!pendingTokens) return balance
  return {
    ...balance,
    committedTokens: l.committedTokens,
    reservedTokens: l.tokensCapped ? balance.reservedTokens + pendingTokens : 0,
    pendingTokens,
  }
}

// Replace the previous contribution in O(1) even with thousands of siblings. A
// mounted scope owns its entire subtree; its executor stream is a second view.
export function ledgerProjectTicket(
  l: BudgetLedger,
  tracked: TrackedTicket,
  held: number,
  settled?: Spend,
): void {
  const previous = tracked.applied
  const usage = tracked.child ? ledgerTokenReadout(tracked.child) : tracked.stream
  const settledTokens = settled ? chargedTokens(settled.tokens) : 0
  const charge = Math.max(0, (usage?.committedTokens ?? 0) - settledTokens)
  const funded = Math.min(held, charge)
  l.activeCharge += charge - (previous?.committedTokens ?? 0)
  l.activeFunded += funded - (tracked.funded ?? 0)
  l.activeUnknown += Number(usage?.tokensKnown === false) - Number(previous?.tokensKnown === false)
  l.activeUnclassified +=
    Number(usage?.cacheBreakdownKnown === false) - Number(previous?.cacheBreakdownKnown === false)
  tracked.applied = usage && { ...usage, committedTokens: charge }
  tracked.funded = funded
  const { child } = tracked
  const live = child
    ? {
        usd: child.committedUsd + child.activeUsd,
        highest: child.highestUsd + child.activeHighestUsd,
        unknown: child.usdTainted || child.activeUsdUnknown > 0,
      }
    : tracked.streamUsd
  const dollars = {
    usd: Math.max(0, (live?.usd ?? 0) - (settled ? budgetUsd(settled) : 0)),
    highest: Math.max(0, (live?.highest ?? 0) - (settled ? highestPricedUsd(settled) : 0)),
    unknown: live?.unknown === true,
  }
  l.activeUsd += dollars.usd - (tracked.appliedUsd?.usd ?? 0)
  l.activeHighestUsd += dollars.highest - (tracked.appliedUsd?.highest ?? 0)
  l.activeUsdUnknown += Number(dollars.unknown) - Number(tracked.appliedUsd?.unknown === true)
  tracked.appliedUsd = dollars
}

const inDollars = (usd: number): string => `$${Number(usd.toPrecision(6))}`

/** What a limit counts for `spend` beyond its exact prices. */
export const highestPricedUsd = (spend: Spend): number => budgetUsd(spend) - listedUsd(spend)

/** What to set instead of a dollar limit whose work reports no cost. */
export const UNPRICED_WAY_OUT =
  'without `maxUsd`, with `maxIterations` or `deadlineMs`, or `maxTokens` where the workers report tokens'

/**
 * The one dollar rule: why nothing below a limit may start paid work any more. The limit is this
 * pool's own or any above it, closed once its dollars are used up or can't be known. Work that is
 * running below it counts as it is metered. A limit of $0 closes with the first dollar spent.
 */
export function ledgerDollarStop(
  l: BudgetLedger,
): { readonly reason: string; readonly unknown: boolean } | undefined {
  for (let pool: BudgetLedger | undefined = l; pool; pool = pool.parent?.ledger) {
    if (pool.maxUsd === undefined) continue
    const used = pool.committedUsd + pool.activeUsd
    const unknown = pool.usdTainted || pool.activeUsdUnknown > 0
    if (!unknown && (used <= 0 || used < pool.maxUsd)) continue
    const whose = pool.parent === undefined ? "the run's" : pool === l ? 'its own' : "a lead's"
    const highest = pool.highestUsd + pool.activeHighestUsd
    const part = `, ${inDollars(highest)} of it the highest price of turns without an exact one`
    const why = unknown
      ? `work under it has no known dollar cost, so the limit cannot be kept. To go on, run again ${UNPRICED_WAY_OUT}`
      : `${inDollars(used)} is spent${highest > 0 ? part : ''}`
    return { reason: `${whose} dollar limit of $${pool.maxUsd} is closed: ${why}`, unknown }
  }
  return undefined
}

/** Whether a dollar limit here or above covers this pool's work. */
export function ledgerUnderDollarLimit(l: BudgetLedger): boolean {
  for (let pool: BudgetLedger | undefined = l; pool; pool = pool.parent?.ledger)
    if (pool.usdCapped) return true
  return false
}

// Use below an open ticket moved: carry it to every pool above, tokens and dollars alike.
// A grant may be shared by multiple live drivers. Only measured usage exhausts it,
// never another driver's idle reservation. Observe the very receipt that crosses it,
// even if the other drivers never send another usage event.
export function ledgerUseChanged(l: BudgetLedger): void {
  l.parent?.refresh()
  if (!l.tokensCapped || !l.drivers.size) return
  const { tokensLeft, reservedTokens } = ledgerTokenReadout(l)
  const left = tokensLeft + reservedTokens
  if (left <= 0) {
    for (const stop of l.drivers)
      stop.abort(`supervise: budget exhausted (tokens: ${-left} over the cap)`)
  }
}

export function ledgerRemainingTokens(l: BudgetLedger | undefined): number {
  let left = Infinity
  for (let pool = l; pool; pool = pool.parent?.ledger) {
    if (!pool.tokensCapped) continue
    const balance = ledgerTokenReadout(pool)
    left = Math.min(left, balance.tokensLeft + balance.reservedTokens)
  }
  return left
}

export function ledgerGuardDriver(l: BudgetLedger, stop: AbortController): () => void {
  const pools: BudgetLedger[] = []
  for (let pool: BudgetLedger | undefined = l; pool; pool = pool.parent?.ledger) {
    if (pool.tokensCapped) {
      pool.drivers.add(stop)
      pools.push(pool)
    }
  }
  return () => {
    for (const pool of pools) pool.drivers.delete(stop)
  }
}

export interface ResourceSettlement {
  fault?: string
  overspent: BudgetOverspend[]
  rootExceeded?: string
}

export function openBudgetLedger(root: Budget, runStartedAtMs: number): BudgetLedger {
  return {
    tokensCapped: root.maxTokens !== undefined,
    iterationsCapped: root.maxIterations !== undefined,
    usdCapped: root.maxUsd !== undefined,
    ...(root.maxUsd === undefined ? {} : { maxUsd: root.maxUsd }),
    absoluteDeadlineMs: root.deadlineMs === undefined ? 0 : runStartedAtMs + root.deadlineMs,
    resources: new Map(
      Object.entries(root.resources ?? {}).map(
        ([name, value]) =>
          [
            name,
            { ...value, remaining: value.limit, reserved: 0, committed: 0, known: true },
          ] as const,
      ),
    ),
    freeTokens: root.maxTokens ?? 0,
    reservedTokens: 0,
    activeCharge: 0,
    activeFunded: 0,
    activeUnknown: 0,
    activeUnclassified: 0,
    drivers: new Set(),
    committedTokens: 0,
    tokensTainted: false,
    cacheBreakdownTainted: false,
    freeUsd: root.maxUsd ?? 0,
    reservedUsd: 0,
    committedUsd: 0,
    activeUsd: 0,
    activeUsdUnknown: 0,
    highestUsd: 0,
    activeHighestUsd: 0,
    usdTainted: false,
    usdMeasured: true,
    freeIterations: root.maxIterations ?? 0,
    reservedIterations: 0,
    committedIterations: 0,
    ownerSpent: { iterations: 0, tokens: zeroTokenUsage(), usd: 0, ms: 0 },
  }
}

export function ledgerValidateUnits(l: BudgetLedger, spend: Spend): void {
  for (const [name, value] of Object.entries(spend.resources ?? {})) {
    const limit = l.resources.get(name)
    if (limit && limit.unit !== value.unit) throw new Error(`resource ${name}: unit mismatch`)
  }
}

/** Record that `spend` carried an unreported or unclassified channel. */
function noteUnknowns(l: BudgetLedger, spend: Spend): void {
  if (spend.tokensKnown === false) l.tokensTainted = true
  if (!hasCompleteCacheBreakdown(spend.tokens)) l.cacheBreakdownTainted = true
  if (!budgetUsdKnown(spend)) l.usdMeasured = false
  l.highestUsd += highestPricedUsd(spend)
  // A capped pool decides this where it also consumes its balance.
  if (!l.usdCapped && !usdLimitHolds(spend)) l.usdTainted = true
}

/**
 * Commit named-resource spend and classify it. `allocations` is the settling reservation's own
 * allocations, or `undefined` for spend holding no reservation (`observe`, restore). Unverifiable
 * usage is a `fault` (the remaining balance is consumed so admission closes); measured usage above
 * an allocation is `overspent`; without allocations, usage leaving a root limit overdrawn is
 * `rootExceeded`. A reservation within its own allocation is never charged with a root overdraw:
 * a negative balance at its settlement was caused, and reported, by earlier spend.
 */
export function ledgerCommitResources(
  l: BudgetLedger,
  spend: Spend,
  allocations?: Budget['resources'],
  requireAll = true,
): ResourceSettlement {
  let fault: string | undefined
  let rootExceeded: string | undefined
  const overspent: BudgetOverspend[] = []
  for (const [name, state] of l.resources) {
    const value = spend.resources?.[name]
    if (!requireAll && value === undefined) continue
    const allocation = allocations?.[name]?.limit ?? 0
    const amount = value?.amount ?? 0
    state.reserved -= allocation
    const committed = state.committed + amount
    const overflow = !Number.isSafeInteger(committed)
    state.committed = Math.min(committed, Number.MAX_SAFE_INTEGER)
    // Subtract reserved capacity first so every intermediate balance stays a safe integer.
    state.remaining = state.limit - state.reserved - state.committed
    if (value?.known !== true || overflow) {
      state.known = false
      // The remaining balance cannot fund another invocation without a complete receipt.
      // Consume free capacity conservatively; later known refunds do not reopen admission.
      const retained = Math.max(0, state.remaining)
      state.committed += retained
      state.remaining -= retained
      fault ??= overflow
        ? `resource ${name}: amount overflow under an enforced limit`
        : `resource ${name}: unknown usage under an enforced limit`
    } else if (allocations !== undefined) {
      if (amount > allocation) {
        overspent.push({ channel: `resource:${name}`, reserved: allocation, spent: amount })
      }
    } else if (state.remaining < 0) {
      rootExceeded ??= `resource ${name}: exceeded root limit ${state.limit}`
    }
  }
  return { ...(fault ? { fault } : {}), overspent, ...(rootExceeded ? { rootExceeded } : {}) }
}

/** Every channel `b` does not fit, measured against the free balance less `keep`. */
export function ledgerShortfalls(
  l: BudgetLedger,
  b: Budget,
  keep: ReservationFloor | undefined,
): ReservationShortfall[] {
  const wantTokens = b.maxTokens ?? 0
  const wantUsd = b.maxUsd ?? 0
  const wantIterations = b.maxIterations ?? 0
  const shortfalls: ReservationShortfall[] = []
  const short = (
    channel: ReservationShortfall['channel'],
    requested: number,
    free: number,
    held: number,
    closedByUnknownSpend = false,
  ): void => {
    shortfalls.push({
      channel,
      requested,
      free: closedByUnknownSpend ? 0 : Math.max(0, free),
      ...(closedByUnknownSpend || held <= 0 ? {} : { held }),
      ...(closedByUnknownSpend ? { closedByUnknownSpend: true as const } : {}),
    })
  }
  for (const [name, state] of l.resources) {
    const limit = b.resources![name]!.limit
    if (!state.known) short(`resource:${name}`, limit, 0, 0, true)
    else if (limit > state.remaining)
      short(`resource:${name}`, limit, state.remaining, state.reserved)
  }
  const closed = ledgerDollarStop(l)
  if (closed !== undefined) short('usd', wantUsd, 0, 0, closed.unknown)
  const kept = (share = 0, spent: number) => Math.max(0, share - spent)
  // The active turn consumes the owner's kept share before it consumes unallocated funds.
  const tokensFree =
    l.freeTokens -
    (l.activeCharge - l.activeFunded) -
    Math.max(
      l.ownerTurn?.committedTokens ?? 0,
      kept(keep?.tokens, chargedTokens(l.ownerSpent.tokens)),
    )
  const iterationsFree = l.freeIterations - kept(keep?.iterations, l.ownerSpent.iterations)
  if (l.tokensCapped && wantTokens > tokensFree)
    short('tokens', wantTokens, tokensFree, l.reservedTokens - l.activeFunded)
  if (l.iterationsCapped && wantIterations > iterationsFree)
    short('iterations', wantIterations, iterationsFree, l.reservedIterations)
  const usdFree = l.freeUsd - kept(keep?.usd, l.ownerSpent.usd)
  if (l.usdCapped && closed === undefined && wantUsd > usdFree)
    short('usd', wantUsd, usdFree, l.reservedUsd)
  return shortfalls
}

/** Move `b` from free to reserved. The caller has checked that it fits. */
export function ledgerTake(l: BudgetLedger, b: Budget): void {
  for (const [name, state] of l.resources) {
    const amount = b.resources![name]!.limit
    state.remaining -= amount
    state.reserved += amount
  }
  if (l.tokensCapped) {
    l.freeTokens -= b.maxTokens ?? 0
    l.reservedTokens += b.maxTokens ?? 0
  }
  if (l.iterationsCapped) {
    l.freeIterations -= b.maxIterations ?? 0
    l.reservedIterations += b.maxIterations ?? 0
  }
  l.freeUsd -= b.maxUsd ?? 0
  l.reservedUsd += b.maxUsd ?? 0
}

/**
 * The overspends a settlement of `spent` against `held` decides, before any balance moves. An
 * OVERSPEND is measured spend above the reservation; unknown dollars under a dollar cap are flagged
 * `unknownUnderCap`, on which `ledgerSettle` closes dollar admission. `usdBudgeted` is whether the
 * child declared a dollar ceiling: without `maxUsd` it reserved NO dollars, so under a capped root
 * its dollars are OBSERVED spend, committed and debited from `free` like `observe`d inference.
 */
export function ledgerClassifyOverspend(
  l: BudgetLedger,
  held: { tokens: number; usd: number; iterations: number; resources?: Budget['resources'] },
  usdBudgeted: boolean,
  spent: Spend,
  limits?: Pick<Budget, 'maxTokens' | 'maxIterations'>,
): { overspent: BudgetOverspend[]; unknownUnderCap: boolean } {
  const unknownUnderCap = l.usdCapped && !usdLimitHolds(spent)
  const spentTokens = chargedTokens(spent.tokens)
  const overspent: BudgetOverspend[] = []
  const tokens = limits === undefined ? held.tokens : limits.maxTokens
  const iterations = limits === undefined ? held.iterations : limits.maxIterations
  if (tokens !== undefined && spentTokens > tokens) {
    overspent.push({ channel: 'tokens', reserved: tokens, spent: spentTokens })
  }
  if (iterations !== undefined && spent.iterations > iterations) {
    overspent.push({ channel: 'iterations', reserved: iterations, spent: spent.iterations })
  }
  // Unmeasured dollars may not be compared against a reservation as if billed (a catalog-priced
  // turn could exceed the ceiling and report an overspend the child never made): the known
  // channels settle, then the dollar channel is tainted and admission closes.
  // USD is conserved ONLY when the root AND the child declared a ceiling (`maxUsd` is optional on
  // both); otherwise it is an OBSERVED quantity, and an unset ceiling must not act as a hard $0.
  if (!unknownUnderCap && l.usdCapped && usdBudgeted && budgetUsd(spent) > held.usd) {
    overspent.push({
      channel: 'usd',
      reserved: held.usd,
      spent: budgetUsd(spent),
      ...(highestPricedUsd(spent) > 0 ? { highestPrice: true } : {}),
    })
  }
  for (const name of l.resources.keys()) {
    const value = spent.resources?.[name]
    const limit = held.resources?.[name]?.limit ?? 0
    if (value?.known && value.amount > limit)
      overspent.push({ channel: `resource:${name}`, reserved: limit, spent: value.amount })
  }
  return { overspent, unknownUnderCap }
}

/**
 * Release the whole reservation `held`, then commit actual spend; the difference is the refund
 * that flows back to `free`. Unconditional arithmetic: nothing here throws on spend it can read.
 */
export function ledgerSettle(
  l: BudgetLedger,
  held: { tokens: number; usd: number; iterations: number; resources?: Budget['resources'] },
  spent: Spend,
  unknownUnderCap: boolean,
): ResourceSettlement {
  noteUnknowns(l, spent)
  const spentTokens = chargedTokens(spent.tokens)
  l.committedTokens += spentTokens
  if (l.tokensCapped) {
    l.reservedTokens -= held.tokens
    l.freeTokens += held.tokens - spentTokens
  }
  l.committedIterations += spent.iterations
  if (l.iterationsCapped) {
    l.reservedIterations -= held.iterations
    l.freeIterations += held.iterations - spent.iterations
  }

  if (l.usdCapped) {
    l.reservedUsd -= held.usd
    l.committedUsd += budgetUsd(spent)
    if (unknownUnderCap) {
      l.usdTainted = true
      l.freeUsd = 0
    } else {
      // `held.usd` is 0 for a child that declared no ceiling, so this debits its observed
      // dollars straight out of the capped root's free balance — the root's `usdLeft`
      // shrinks by what the child really spent and admission closes when it runs out.
      l.freeUsd += held.usd - budgetUsd(spent)
    }
  } else {
    // With no root dollar limit, record observed spend without a reservation channel.
    l.committedUsd += budgetUsd(spent)
  }
  return ledgerCommitResources(l, spent, held.resources ?? {})
}

/**
 * Direct free → committed debit (no ticket). `free` may go negative on overspend: the readout then
 * reports exhaustion and the in-loop guard halts the driver. Work with an unreported token count
 * still debits what IS known and marks the balance incomplete; refusing to record it is the "free
 * turn" the pool must never see.
 */
export function ledgerObserve(
  l: BudgetLedger,
  spend: Spend,
  unknownUnderCap: boolean,
  requireAllResources: boolean,
): ResourceSettlement {
  debit(l, spend)
  l.ownerSpent = addSpend(l.ownerSpent, spend)
  if (unknownUnderCap) l.usdTainted = true
  return ledgerCommitResources(l, spend, undefined, requireAllResources)
}

/** Move measured `spend` from free to committed on the token, iteration and dollar channels. */
function debit(l: BudgetLedger, spend: Spend): void {
  noteUnknowns(l, spend)
  const tokens = chargedTokens(spend.tokens)
  if (l.tokensCapped) l.freeTokens -= tokens
  l.committedTokens += tokens
  if (l.iterationsCapped) l.freeIterations -= spend.iterations
  l.committedIterations += spend.iterations
  l.committedUsd += budgetUsd(spend)
  if (l.usdCapped) l.freeUsd -= budgetUsd(spend)
}

/**
 * Reconstruct the balances from a prior process's durable record. Measured prior spend is debited
 * exactly once; a started-without-terminal child is charged at its entire reservation, so restart
 * never mints capacity and the false known flags stay visible. Direct arithmetic, not `observe`:
 * the prior spend ALREADY happened, and refusing to record it would be a zero-cost restart.
 */
export function ledgerRestore(l: BudgetLedger, root: Budget, restore: BudgetPoolRestore): void {
  for (const held of restore.heldReservations ?? []) {
    assertValidBudget(held, 'restored remaining reservation')
    const tokens = held.maxTokens ?? 0
    const iterations = held.maxIterations ?? 0
    const usd = held.maxUsd ?? 0
    l.committedTokens += tokens
    l.committedIterations += iterations
    l.committedUsd += usd
    if (l.tokensCapped) l.freeTokens -= tokens
    if (l.iterationsCapped) l.freeIterations -= iterations
    if (l.usdCapped) l.freeUsd -= usd
    if (tokens > 0) l.tokensTainted = true
    if (usd > 0) l.usdMeasured = false
    for (const [name, value] of Object.entries(held.resources ?? {})) {
      const resource = l.resources.get(name)
      if (!resource || resource.unit !== value.unit)
        throw new Error(`restored reservation resource ${name}: unit mismatch`)
      resource.committed += value.limit
      resource.remaining -= value.limit
      if (value.limit > 0) resource.known = false
    }
  }
  if (restore.owner) l.ownerSpent = addSpend(l.ownerSpent, restore.owner)
  if (restore.committed !== undefined) {
    const committed = restore.committed
    assertValidSpend(committed, 'budget restore committed')
    ledgerValidateUnits(l, committed)
    ledgerCommitResources(l, committed)
    debit(l, committed)
    if (l.usdCapped && !usdLimitHolds(committed)) {
      // The prior process spent dollars it could not measure under a dollar cap: the remaining
      // balance is not a sound bound, so consume it and close dollar admission.
      l.usdTainted = true
      if (l.freeUsd > 0) l.committedUsd += l.freeUsd
      l.freeUsd = 0
    }
  }
  for (const [index, uncertain] of (restore.uncertainReservations ?? []).entries()) {
    assertValidBudget(uncertain, `budget restore uncertainReservations[${index}]`)
    // The child ran (or may have run) without a settle record: its telemetry is unknown, so the
    // pool charges the full declared ceiling and reports the balance as a ceiling, never a
    // measurement.
    ledgerCommitResources(
      l,
      withBudgetResources({ iterations: 0, tokens: zeroTokenUsage(), usd: 0, ms: 0 }, root),
    )
    l.tokensTainted = true
    l.usdMeasured = false
    const tokens = uncertain.maxTokens ?? (l.tokensCapped ? Math.max(0, l.freeTokens) : 0)
    const iterations =
      uncertain.maxIterations ?? (l.iterationsCapped ? Math.max(0, l.freeIterations) : 0)
    l.committedTokens += tokens
    l.committedIterations += iterations
    if (l.tokensCapped) l.freeTokens -= tokens
    if (l.iterationsCapped) l.freeIterations -= iterations
    // No child dollar ceiling existed, so no remaining dollar capacity here or above is safe.
    if (uncertain.maxUsd === undefined) l.usdTainted = true
    if (!l.usdCapped) continue
    if (uncertain.maxUsd === undefined) {
      l.committedUsd += Math.max(0, l.freeUsd)
      l.freeUsd = 0
    } else {
      l.freeUsd -= uncertain.maxUsd
      l.committedUsd += uncertain.maxUsd
    }
  }
}
