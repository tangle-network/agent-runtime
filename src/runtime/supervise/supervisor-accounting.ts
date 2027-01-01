import type { AgentProfile } from '@tangle-network/agent-interface'
import { closesCursorSlot } from '../../durable/spawn-journal/event-index'
import { aggregateProviderModelEvidence } from '../../durable/spawn-journal/provider-model-evidence'
import { loadSpawnForest, type SpawnForest } from '../../durable/spawn-journal/spawn-forest'
import { RuntimeRunStateError } from '../../errors'
import { addSpend, listedUsd, unreportedSpend, usdReported, zeroSpend } from '../util'
import { sumMeasuredSpendFromEvents } from './recover-executors'
import { withBudgetResources } from './resources'
import { type SettledUsage, settledUsage } from './settled-usage'
import { assertValidSpend } from './spend-validation'
import type { SpawnedEvent } from './supervisor-root-contract'
import type {
  FleetYield,
  LeftoverSecret,
  NodeId,
  NodeSnapshot,
  SpawnEvent,
  SpawnJournal,
  Spend,
  SpendChannel,
  SpendGap,
  TreeView,
} from './types'

type SeatWait = { readonly id: NodeId; readonly resumeAt: string; readonly detail: string }

/** What a settled result says about its run, to hold a later count of the journal against. */
interface SealedAccount {
  readonly tree: { readonly nodes?: ReadonlyArray<Pick<NodeSnapshot, 'id' | 'label'>> }
  readonly spentTotal: Spend
  readonly spentSplit?: { readonly root: Spend }
}

const UNREPORTED = { tokensKnown: false, usdKnown: false } as const

/** Terminal usage comes from receipts, never admission's conservative reservation charges.
 * Missing receipts stay named gaps; ms is wall time because parallel executor times overlap.
 * With `sealed`, what that result names and the journal no longer holds is a gap too. */
export async function terminalAccounting(
  journal: SpawnJournal,
  root: string,
  elapsedMs: number,
  profile?: AgentProfile,
  sealed?: SealedAccount,
): Promise<{
  tree: TreeView
  spentTotal: Spend
  usage: SettledUsage
  childWork: Spend
  driverInference: Spend
  spentSplit: { root: Spend; children: Spend }
  gaps: SpendGap[]
  secretsLeft: LeftoverSecret[]
  seatWaits: SeatWait[]
  providerModel: import('./types').ProviderModelExecutionEvidence
  fleetYield: FleetYield
}> {
  const forest = await loadSpawnForest(journal, root)
  const rootTree = forest.trees[0]!
  for (const event of rootTree.events) {
    const spend =
      event.kind === 'metered'
        ? event.spend
        : event.kind === 'settled' || event.kind === 'cancelled' || event.kind === 'reconciled'
          ? event.spent
          : undefined
    if (spend !== undefined) assertValidSpend(spend, `settlement ${event.id}/${event.kind}`)
  }
  const measured = sumMeasuredSpendFromEvents([...rootTree.events], root)
  // Forest-wide: a nested driver's children live in its owned tree, outside the root view (#1189).
  const recorded = spendGapsFromEvents(forest.events.map((entry) => entry.event))
  const lost = sealed === undefined ? [] : lostSinceSealed(sealed, forest, measured, recorded)
  const gaps = mergeGaps(recorded, lost)
  const rootLost = lost.find((gap) => gap.id === root)
  const withoutLost = (spend: Spend): Spend =>
    rootLost === undefined
      ? spend
      : {
          ...spend,
          ...(rootLost.channels.includes('tokens') ? { tokensKnown: false } : {}),
          usdKnown: false,
        }
  const childWork = lost.some((gap) => gap.id !== root)
    ? { ...measured.childWork, ...UNREPORTED }
    : measured.childWork
  const driverInference = withoutLost(measured.driverInference)
  const owner = rootLost ? withoutLost(measured.owner ?? zeroSpend()) : measured.owner
  const providerModel = aggregateProviderModelEvidence(forest)
  const fleetYield = fleetYieldFromForest(forest)
  const summed = addSpend(childWork, driverInference)
  const spentTotal: Spend = {
    ...summed,
    ms: Math.max(0, elapsedMs),
    tokensKnown:
      summed.tokensKnown !== false &&
      summed.tokens.tokensKnown !== false &&
      !gaps.some((gap) => gap.channels.includes('tokens')),
    usdKnown: summed.usdKnown !== false && !gaps.some((gap) => gap.channels.includes('usd')),
  }
  assertValidSpend(spentTotal, 'settlement total')
  const forestNodes = forest.nodes.filter((node) => node.id !== forest.root)
  const nodes = withOwnSpent(forestNodes.map(({ treeRoot: _treeRoot, ...node }) => node))
  return {
    tree: {
      root: forest.root,
      nodes,
      inFlight: forestNodes.filter((node) =>
        ['queued', 'acquiring', 'running'].includes(node.status),
      ).length,
    },
    spentTotal,
    usage: settledUsage(forest, spentTotal, providerModel, profile),
    childWork,
    driverInference,
    spentSplit: {
      root: owner ?? zeroSpend(),
      children: { ...unreportedSpend(spentTotal, owner ?? zeroSpend()), ms: summed.ms },
    },
    gaps,
    secretsLeft: leftoverSecrets(forest),
    seatWaits: openSeatWaits(forest),
    providerModel,
    fleetYield,
  }
}

/** The secrets no manager's end could delete. An attempt that failed before it stored one again
 *  says nothing about the one left before, so only a later row of the same provider and name ends
 *  it. */
function leftoverSecrets({ events }: SpawnForest): LeftoverSecret[] {
  const left = new Map<string, LeftoverSecret>()
  for (const { event } of events) {
    if (event.kind !== 'secret-left') continue
    const { id, provider, name, detail } = event
    const key = `${id} ${provider} ${name}`
    left.delete(key)
    if (detail !== undefined) left.set(key, { id, provider, name, detail })
  }
  return [...left.values()]
}

/** The managers that could not take a seat they were granted, and so never went on. */
function openSeatWaits({ events }: SpawnForest): SeatWait[] {
  const waits = new Map<string, SeatWait>()
  for (const { event } of events) {
    if (event.kind === 'seat-segment' && event.phase === 'started') waits.delete(event.id)
    if (event.kind !== 'seat-paused') continue
    const { id, resumeAt, detail } = event
    if (detail === undefined) waits.delete(id)
    else waits.set(id, { id, resumeAt, detail })
  }
  return [...waits.values()]
}

/** `spent` is a subtree; `ownSpent` drops the direct children's, so its sum counts each node once
 *  (summing `spent` read agent-learning-methods-20261109a's 46.2M input as 75.2M). */
function withOwnSpent(nodes: NodeSnapshot[]): NodeSnapshot[] {
  const children = new Map<NodeId, Spend>()
  for (const node of nodes) {
    if (node.parent === undefined) continue
    children.set(node.parent, addSpend(children.get(node.parent) ?? zeroSpend(), node.spent))
  }
  return nodes.map((node) => {
    const below = children.get(node.id) ?? zeroSpend()
    return { ...node, ownSpent: { ...unreportedSpend(node.spent, below), ms: node.spent.ms } }
  })
}

/** Count each child by its last terminal record across the owned forest; roots are exempt. */
function fleetYieldFromForest(forest: SpawnForest): FleetYield {
  const spawned = new Set<NodeId>()
  // Each id lands in exactly one bucket, by its last terminal record in journal order.
  const terminal = new Map<NodeId, 'done' | 'down' | 'cancelled'>()
  const released = new Set<NodeId>()
  const unconfirmed = new Set<NodeId>()
  for (const { event } of forest.events) {
    if (event.kind === 'spawned') {
      if (event.parent !== undefined) spawned.add(event.id)
    } else if (event.kind === 'settled' || event.kind === 'cancelled') {
      const bucket = event.kind === 'cancelled' ? 'cancelled' : event.status
      terminal.set(event.id, bucket)
      // `released` and `release-unconfirmed` are subsets of down + cancelled BY CONSTRUCTION here,
      // not by trust in the writer: only the release sweep and the final close write the markers
      // and they never write `done`, but a hand-built `done` record carrying one must not count
      // twice.
      released.delete(event.id)
      unconfirmed.delete(event.id)
      if (bucket !== 'done' && event.retainedExecution === 'released') released.add(event.id)
      if (bucket !== 'done' && event.retainedExecution === 'release-unconfirmed') {
        unconfirmed.add(event.id)
      }
    }
  }
  const count = (bucket: 'done' | 'down' | 'cancelled'): number =>
    [...terminal.values()].filter((value) => value === bucket).length
  const fleetYield: FleetYield = {
    spawned: spawned.size,
    done: count('done'),
    down: count('down'),
    cancelled: count('cancelled'),
    neverSettled: forest.inDoubt.length,
    releasedUnrecovered: released.size,
    releaseUnconfirmed: unconfirmed.size,
  }
  const accounted =
    fleetYield.done + fleetYield.down + fleetYield.cancelled + fleetYield.neverSettled
  if (accounted !== fleetYield.spawned) {
    throw new RuntimeRunStateError(
      `supervisor: fleet yield does not partition the spawned children of '${forest.root}' (${JSON.stringify(fleetYield)})`,
    )
  }
  if (
    fleetYield.releasedUnrecovered + fleetYield.releaseUnconfirmed >
    fleetYield.down + fleetYield.cancelled
  ) {
    throw new RuntimeRunStateError(
      `supervisor: released children exceed down + cancelled for '${forest.root}' (${JSON.stringify(fleetYield)})`,
    )
  }
  return fleetYield
}

/** Merge missing-receipt channels by node and cause; the root settles in result.json. */
function spendGapsFromEvents(events: SpawnEvent[]): SpendGap[] {
  const labels = new Map<NodeId, string>()
  const budgets = new Map<NodeId, SpawnedEvent['budget']>()
  const terminal = new Set<NodeId>()
  for (const ev of events) {
    if (ev.kind === 'spawned') {
      labels.set(ev.id, ev.label)
      budgets.set(ev.id, ev.budget)
    } else if (closesCursorSlot(ev)) terminal.add(ev.id)
  }
  const gaps = new Map<
    string,
    { id: NodeId; kind: SpendGap['kind']; channels: Set<SpendChannel> }
  >()
  const record = (
    id: NodeId,
    kind: SpendGap['kind'],
    channels: ReadonlyArray<SpendChannel>,
  ): void => {
    if (channels.length === 0) return
    const key = `${kind}:${id}`
    const existing = gaps.get(key)
    if (existing !== undefined) for (const channel of channels) existing.channels.add(channel)
    else gaps.set(key, { id, kind, channels: new Set(channels) })
  }
  for (const ev of events) {
    if (ev.kind === 'spawned' && ev.parent !== undefined && !terminal.has(ev.id)) {
      record(ev.id, 'never-settled', [
        'tokens',
        'usd',
        ...Object.keys(ev.budget.resources ?? {}).map((name): SpendChannel => `resource:${name}`),
      ])
    } else if (ev.kind === 'cancelled' && ev.spent === undefined) {
      record(ev.id, 'unreported', [
        'tokens',
        'usd',
        ...Object.keys(budgets.get(ev.id)?.resources ?? {}).map(
          (name): SpendChannel => `resource:${name}`,
        ),
      ])
    } else if (ev.kind === 'settled' || (ev.kind === 'cancelled' && ev.spent !== undefined)) {
      record(
        ev.id,
        'unreported',
        unknownChannels(withBudgetResources(ev.spent!, budgets.get(ev.id) ?? {})),
      )
    } else if (ev.kind === 'metered') {
      record(ev.id, 'unreported', unknownChannels(ev.spend))
    }
  }
  return [...gaps.values()].map((gap) => {
    const label = labels.get(gap.id)
    return {
      id: gap.id,
      ...(label !== undefined ? { label } : {}),
      kind: gap.kind,
      channels: [...gap.channels],
    }
  })
}

/**
 * The nodes whose usage a sealed result had and this journal has not: the file was cut or damaged
 * after the run settled. A smaller total proves that only against a total sealed as known, for
 * tokens and for dollars alike. One written before 7.0.0 can hold budgets nobody used, and then it
 * says `tokensKnown: false`. Every version that wrote a settle record (since 0.197.0) states both
 * flags, so an absent one proves nothing.
 */
function lostSinceSealed(
  sealed: SealedAccount,
  forest: SpawnForest,
  counted: ReturnType<typeof sumMeasuredSpendFromEvents>,
  recorded: ReadonlyArray<SpendGap>,
): SpendGap[] {
  const present = new Set(forest.nodes.map((node) => node.id))
  const lost: Array<Pick<SpendGap, 'id' | 'label'>> = (sealed.tree.nodes ?? [])
    .filter((node) => !present.has(node.id))
    .map(({ id, label }) => ({ id, label }))
  const own = counted.owner ?? zeroSpend()
  const sealedOwn = sealed.spentSplit?.root
  const total = addSpend(counted.childWork, counted.driverInference)
  const rootLost = (channel: 'tokens' | 'usd'): boolean => {
    const unmarked = (spend: Spend) => !unknownChannels(spend).includes(channel)
    const ownLost =
      sealedOwn !== undefined &&
      (exceeds(sealedOwn, own, channel) || (!unmarked(sealedOwn) && unmarked(own)))
    const sealedKnown = sealed.spentTotal[channel === 'tokens' ? 'tokensKnown' : 'usdKnown']
    const unexplained =
      lost.length === 0 &&
      !recorded.some((gap) => gap.channels.includes(channel)) &&
      sealedKnown === true &&
      exceeds(sealed.spentTotal, total, channel)
    return ownLost || unexplained
  }
  // A lost turn takes its price with it. A lost price alone leaves the tokens whole.
  const root: SpendChannel[] = rootLost('tokens')
    ? ['tokens', 'usd']
    : rootLost('usd')
      ? ['usd']
      : []
  const gaps: SpendGap[] = lost.map((node) => ({
    ...node,
    kind: 'unreported',
    channels: ['tokens', 'usd'],
  }))
  if (root.length > 0) gaps.push({ id: forest.root, kind: 'unreported', channels: root })
  return gaps
}

/** Whether `a` holds more of a channel than `b`, in dollars beyond rounding. */
function exceeds(a: Spend, b: Spend, channel: 'tokens' | 'usd'): boolean {
  if (channel === 'usd') return listedUsd(a) - listedUsd(b) > 1e-9
  return a.tokens.input + a.tokens.output > b.tokens.input + b.tokens.output
}

/** One gap for each node and cause, with every channel either list names. */
function mergeGaps(recorded: SpendGap[], lost: SpendGap[]): SpendGap[] {
  const merged = new Map(recorded.map((gap) => [`${gap.kind}:${gap.id}`, gap]))
  for (const gap of lost) {
    const key = `${gap.kind}:${gap.id}`
    const known = merged.get(key)
    const channels = [...new Set([...(known?.channels ?? []), ...gap.channels])]
    merged.set(key, { ...gap, ...known, channels })
  }
  return [...merged.values()]
}

/** The channels a single spend record explicitly marks incomplete. */
function unknownChannels(spend: Spend): SpendChannel[] {
  const channels: SpendChannel[] = []
  if (spend.tokensKnown === false || spend.tokens.tokensKnown === false) channels.push('tokens')
  if (!usdReported(spend)) channels.push('usd')
  for (const [name, resource] of Object.entries(spend.resources ?? {})) {
    if (!resource.known) channels.push(`resource:${name}`)
  }
  return channels
}

/** True when any driver metered inference this run (so the winner carries a `spentBreakdown`).
 *  Checks every channel `addSpend` sums — including `ms` — so the gate stays consistent with the
 *  total even though the coordination driver currently stamps `ms: 0`. */
export function isNonEmptySpend(s: Spend): boolean {
  return (
    s.iterations > 0 ||
    s.tokens.input > 0 ||
    s.tokens.output > 0 ||
    s.usd > 0 ||
    s.ms > 0 ||
    s.tokensKnown === false ||
    s.usdKnown === false ||
    Object.values(s.resources ?? {}).some((resource) => resource.amount > 0 || !resource.known)
  )
}
