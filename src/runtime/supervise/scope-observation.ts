import { ValidationError } from '../../errors'
import type { Iteration } from '../types'
import { cloneTokenUsage } from '../util'
import { machineWaitOf } from './machine-wait'
import { isLiveNodeStatus, isTerminalNodeStatus } from './node-status'
import type { TeamProgress } from './progress'
import {
  type LiveTeam,
  liveTeamReaders,
  ownerMachineReleased,
  ownerStopped,
  SUBTREE_RESULT_LIMIT,
} from './scope-capabilities'
import type { LiveChild, ScopeArgs } from './scope-contract'
import type {
  Handle,
  NodeId,
  NodeSnapshot,
  ReenteredWorkers,
  Scope,
  Settled,
  SubtreeResult,
  SubtreeSummary,
  TreeView,
  WorkerInteractiveSession,
  WorkerInteractiveUnavailableReason,
} from './types'

/**
 * The direct workers of `parentId` that a resumed journal holds open, and which of them this
 * process re-places through a retained recovery. One function, so the root's `root-reentered`
 * record and its first re-entered drive cannot disagree.
 */
export function reenteredWorkers(
  resumeFrom: NonNullable<ScopeArgs['resumeFrom']>,
  parentId: NodeId,
): ReenteredWorkers {
  const live = resumeFrom.view.nodes
    .filter((node) => node.parent === parentId && isLiveNodeStatus(node.status))
    .map((node) => node.id)
  const recovering = new Set((resumeFrom.recoveries ?? []).map((recovery) => recovery.spawned.id))
  return { live, replaced: live.filter((id) => recovering.has(id)) }
}

/**
 * The step-8 merge-boundary adapter (M4): rehydrate a `Settled.done` into the kernel's
 * `Iteration` shape so `defaultSelectWinner` stays single-sourced — the supervisor selects
 * across settled children with the SAME argmax the loop kernel uses, not a forked copy.
 *
 * `index` is the cursor `seq` (the recorded, replay-stable order); `output`/`verdict`/
 * `tokenUsage`/`costUsd` are read straight off the settlement (already rehydrated from the
 * `outRef` blob by `next()`). Events are empty — a settled child is an opaque leaf result,
 * not a sandbox event stream — and the timing/cost fields project its conserved `Spend`.
 * Fail loud on a `down` settlement: only a `done` child is an iteration.
 */
export function settledToIteration<Out>(settled: Settled<Out>): Iteration<unknown, Out> {
  if (settled.kind === 'down') {
    throw new ValidationError(
      `settledToIteration: cannot adapt a 'down' settlement (node '${settled.handle.id}', seq ${settled.seq}) to an Iteration`,
    )
  }
  return {
    index: settled.seq,
    task: undefined,
    agentRunName: settled.handle.label,
    output: settled.out,
    ...(settled.verdict ? { verdict: settled.verdict } : {}),
    events: [],
    startedAt: 0,
    endedAt: settled.spent.ms,
    costUsd: settled.spent.usd,
    tokenUsage: cloneTokenUsage(settled.spent.tokens),
  }
}

/** The live team a child manager leads, read through the nested scope it owns. */
export function liveTeamOf(child: LiveChild): LiveTeam | undefined {
  let nested: Scope<unknown> | undefined
  try {
    nested = child.readNestedScope?.()
  } catch {
    return undefined
  }
  return nested === undefined ? undefined : liveTeamReaders.get(nested)?.()
}

export function teamProgress(team: LiveTeam): TeamProgress {
  const { lastActivityAt: _lastActivityAt, ownerTurns: _ownerTurns, ...counts } = team
  return Object.freeze(counts)
}

/** Latest activity an executor names, or 0. A throwing read is no evidence of activity. */
function executorActivityAt(child: LiveChild): number {
  try {
    const recent = child.readProgress?.()?.recentActivity
    return recent?.length ? (recent[recent.length - 1]?.at ?? 0) : 0
  } catch {
    return 0
  }
}

/** Count a scope's team at every depth and find its newest activity. Live members are read through
 *  their own nested scopes; settled members contribute the summary their settlement carried. */
export function readLiveTeam(
  children: Iterable<LiveChild>,
  ownerTurns: number,
  ownerLastTurnAt: number,
): LiveTeam {
  let agents = 0
  let depth = 0
  let working = 0
  let queued = 0
  let waitingForMachine = 0
  let done = 0
  let down = 0
  let lastActivityAt = ownerLastTurnAt
  for (const child of children) {
    agents += 1
    lastActivityAt = Math.max(
      lastActivityAt,
      child.lastActivityAt,
      child.settledAt ?? 0,
      executorActivityAt(child),
    )
    if (child.status === 'done') done += 1
    else if (child.status === 'failed' || child.status === 'cancelled') down += 1
    else if (child.status === 'queued' || child.status === 'pending') queued += 1
    else if (child.machineWait !== undefined) waitingForMachine += 1
    else working += 1
    const below = isTerminalNodeStatus(child.status) ? child.subtree : liveTeamOf(child)
    if (below === undefined || below.agents === 0) continue
    agents += below.agents
    depth = Math.max(depth, below.depth)
    done += below.done
    down += below.down
    if ('working' in below) {
      working += below.working
      queued += below.queued
      waitingForMachine += below.waitingForMachine ?? 0
      lastActivityAt = Math.max(lastActivityAt, below.lastActivityAt)
    }
  }
  return {
    agents,
    depth: agents === 0 ? 0 : depth + 1,
    working,
    queued,
    ...(waitingForMachine === 0 ? {} : { waitingForMachine }),
    done,
    down,
    lastActivityAt,
    ownerTurns,
  }
}

export function summarizeTeam(
  children: Iterable<LiveChild>,
  dollarLimit?: string,
): SubtreeSummary | undefined {
  let agents = 0
  let depth = 0
  let done = 0
  let down = 0
  let members = 0
  const results: Array<SubtreeResult & { readonly order: number }> = []
  for (const child of children) {
    members += 1
    const below = child.subtree
    agents += 1 + (below?.agents ?? 0)
    depth = Math.max(depth, 1 + (below?.depth ?? 0))
    done += below?.done ?? 0
    down += below?.down ?? 0
    const status =
      child.status === 'done'
        ? 'done'
        : child.status === 'failed' || child.status === 'cancelled'
          ? 'down'
          : undefined
    if (status === undefined) continue
    if (status === 'done') done += 1
    else down += 1
    const score =
      child.resolved?.kind === 'done' ? child.resolved.verdict?.score : (undefined as undefined)
    results.push({
      id: child.id,
      label: child.label,
      status,
      ...(child.outRef === undefined ? {} : { outRef: child.outRef }),
      ...(score === undefined ? {} : { score }),
      agents: below?.agents ?? 0,
      order: child.settledSeq ?? Number.MAX_SAFE_INTEGER,
    })
  }
  if (members === 0) return undefined
  results.sort(
    (a, b) =>
      (a.status === b.status ? 0 : a.status === 'done' ? -1 : 1) ||
      (b.score ?? Number.NEGATIVE_INFINITY) - (a.score ?? Number.NEGATIVE_INFINITY) ||
      a.order - b.order,
  )
  const listed = results
    .slice(0, SUBTREE_RESULT_LIMIT)
    .map(({ order: _order, ...result }) => Object.freeze(result))
  return Object.freeze({
    agents,
    depth,
    done,
    down,
    results: Object.freeze(listed),
    omitted: members - listed.length,
    ...(dollarLimit === undefined ? {} : { dollarLimit }),
  })
}

/** A settled child. Runtime can stop waiting for a worker before anything confirms it stopped. */
export interface EndedChild {
  readonly status: NodeSnapshot['status']
  /** Its work is confirmed to have ended. */
  readonly stopped: boolean
  /** Its machine is confirmed to be released as well. */
  readonly released: boolean
}

/** What this process knows of a child's end. */
export function endedChild(child: LiveChild): EndedChild | undefined {
  if (!isTerminalNodeStatus(child.status)) return undefined
  // A nested manager can acknowledge a teardown while its own agent or machine is still there.
  const nested = child.readNestedScope?.()
  const closed =
    (child.retainedExecution ?? 'released') === 'released' &&
    (child.cleanupConfirmed || child.teardownAcknowledged === true)
  return {
    status: child.status,
    stopped:
      (closed && (nested === undefined || ownerStopped(nested))) ||
      child.held?.returnable === true ||
      child.readStopped?.() === true,
    released: closed && (nested === undefined || ownerMachineReleased(nested)),
  }
}

/** What the journal proves about the end of a child that an earlier process ran. */
export function recordedEnd(
  resumeFrom: ScopeArgs['resumeFrom'],
  id: NodeId,
): EndedChild | undefined {
  const node = resumeFrom?.view.nodes.find((candidate) => candidate.id === id)
  if (node === undefined || !isTerminalNodeStatus(node.status)) return undefined
  const last = resumeFrom?.events
    ?.filter(
      (event) =>
        event.id === id &&
        (event.kind === 'teardown-confirmed' ||
          event.kind === 'admission-granted' ||
          event.kind === 'execution-admitted'),
    )
    .at(-1)
  const released = node.retainedExecution === 'released' || last?.kind === 'teardown-confirmed'
  return { status: node.status, stopped: released, released }
}

/** How a requested cancel ended. `stopping`: nothing has confirmed yet that the worker stopped. */
export function cancelOutcome(
  ended: EndedChild | undefined,
): 'stopping' | 'cancelled' | 'not-live' | undefined {
  if (ended === undefined) return undefined
  if (ended.status === 'done') return 'not-live'
  if (!ended.stopped) return 'stopping'
  return ended.status === 'cancelled' ? 'cancelled' : 'not-live'
}

/** Runtime already owns an index of children. A lookup must return the same snapshot as
 * the public tree view without materializing the manager's entire history for each settle. */
export const scopeNodeReaders = new WeakMap<
  object,
  {
    readonly root: NodeId
    readonly read: (id: NodeId) => NodeSnapshot | undefined
    /** Abort one live child by its exact id, also one this process recovered and never spawned.
     *  False: this process runs no such child. */
    readonly abort: (id: NodeId, reason?: string) => boolean
    /** Resolves once the spawn of a child is in the journal, so that a restart knows it. Rejects
     *  when the journal refuses it; the child then settles with that failure. */
    readonly recorded: (id: NodeId) => Promise<void>
    /** What is known of a child that settled, here or in an earlier process. */
    readonly ended: (id: NodeId) => EndedChild | undefined
    /** Whether a finished child keeps its computer, so that it can be called back. */
    readonly returnable: (id: NodeId) => boolean
    /** Resolves once the release that a settled manager's end started is over. At once for any
     *  other child. */
    readonly releaseEnded: (id: NodeId) => Promise<void>
    /** Whether a worker was started under this key, in this process or a prior one. */
    readonly holdsKey: (key: string) => boolean
    readonly childCount: number
    readonly counts: { readonly live: number; readonly queued: number }
    readonly freeSlots: number | null
  }
>()

export function nodeSnapshot(root: NodeId, c: LiveChild): NodeSnapshot {
  const waiting = isLiveNodeStatus(c.status) && c.admission.gate !== undefined
  return {
    id: c.id,
    parent: root,
    label: c.label,
    status: c.status,
    ...(waiting
      ? {
          gate: c.admission.gate,
          ...(c.admission.resumeAt === undefined ? {} : { resumeAt: c.admission.resumeAt }),
          ...(c.admission.gateDetail === undefined ? {} : { gateDetail: c.admission.gateDetail }),
          ...(c.admission.deadlineAtMs === undefined
            ? {}
            : { deadlineAt: c.admission.deadlineAtMs }),
          ...(c.admission.stopAtMs === undefined ? {} : { stopAt: c.admission.stopAtMs }),
        }
      : {}),
    ...(c.machineWait && isLiveNodeStatus(c.status)
      ? { machineWait: machineWaitOf(c.machineWait) }
      : {}),
    ...(c.failure === undefined ? {} : { failure: c.failure }),
    runtime: c.runtime,
    budget: c.budget,
    ...(c.ownedTreeRoot === undefined ? {} : { ownedTreeRoot: c.ownedTreeRoot }),
    ...(c.assignmentId === undefined ? {} : { assignmentId: c.assignmentId }),
    ...(c.identity ? { identity: c.identity } : {}),
    ...(c.modelSubstitution ? { modelSubstitution: c.modelSubstitution } : {}),
    ...(c.materialization ? { materialization: c.materialization } : {}),
    ...(c.executionBindings.length > 0
      ? { executionBindings: Object.freeze([...c.executionBindings]) }
      : {}),
    spent: c.spent,
    // Completion and durable publication do not consume the manager's delivery.
    ...(c.resolved !== undefined && c.settledSeq !== undefined && !c.delivered
      ? { settlementPending: { kind: c.resolved.kind } }
      : {}),
    ...(c.settledAt === undefined ? {} : { settledAt: c.settledAt }),
    ...(c.outRef ? { outRef: c.outRef } : {}),
    ...(c.trace ? { trace: c.trace } : {}),
    ...(c.providerModel ? { providerModel: c.providerModel } : {}),
    ...(c.budgetViolation ? { budgetViolation: c.budgetViolation } : {}),
    ...(c.retainedExecution ? { retainedExecution: c.retainedExecution } : {}),
    ...(c.retainedPendingCause ? { retainedPendingCause: c.retainedPendingCause } : {}),
  }
}

export function makeTreeView(root: NodeId, children: Map<NodeId, LiveChild>): TreeView {
  const nodes = [...children.values()].map((child) => nodeSnapshot(root, child))
  return {
    root,
    nodes,
    inFlight: nodes.filter(
      (n) => n.status === 'running' || n.status === 'acquiring' || n.status === 'queued',
    ).length,
  }
}

export function frozenHandle<C>(child: LiveChild): Handle<C> {
  return {
    id: child.id,
    label: child.label,
    status: child.status,
    ...(child.assignmentId === undefined ? {} : { assignmentId: child.assignmentId }),
    ...(child.identity ? { identity: child.identity } : {}),
    ...(child.modelSubstitution ? { modelSubstitution: child.modelSubstitution } : {}),
    ...(child.materialization ? { materialization: child.materialization } : {}),
    ...(child.executionBindings.length > 0
      ? { executionBindings: Object.freeze([...child.executionBindings]) }
      : {}),
    abort(): void {
      // A settled child is terminal; abort is a no-op (its executor already tore down).
    },
  }
}

/** The one place an absent interactive process is spelled, so every refusal reads the same. */
export function noInteractiveSession(
  reason: WorkerInteractiveUnavailableReason,
): WorkerInteractiveSession {
  return Object.freeze({ status: 'unavailable' as const, reason })
}

/** Read one executor's declared interactive capability without letting a malformed port escape. */
export function readInteractiveSession(child: LiveChild): WorkerInteractiveSession {
  if (!child.readInteractive) {
    return noInteractiveSession('executor-exposes-no-interactive-session')
  }
  let reported: WorkerInteractiveSession
  try {
    reported = child.readInteractive()
  } catch {
    return noInteractiveSession('executor-exposes-no-interactive-session')
  }
  if (reported?.status === 'unavailable' && reported.reason) return reported
  if (reported?.status === 'available' && reported.handle) return reported
  return noInteractiveSession('executor-exposes-no-interactive-session')
}

/** Stop waiting for optional readiness when the worker settles or its lifetime is cancelled. */
export async function readInteractiveReadyUntilWorkerEnds(
  readReady: () => Promise<WorkerInteractiveSession>,
  workerEnded: Promise<unknown>,
  signal: AbortSignal,
): Promise<WorkerInteractiveSession | undefined> {
  if (signal.aborted) return undefined
  let resolveAborted!: () => void
  const aborted = new Promise<void>((resolve) => {
    resolveAborted = resolve
  })
  const onAbort = () => resolveAborted()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const outcome = await Promise.race([
      Promise.resolve()
        .then(readReady)
        .then((session) => ({ kind: 'ready' as const, session })),
      workerEnded.then(
        () => ({ kind: 'ended' as const }),
        () => ({ kind: 'ended' as const }),
      ),
      aborted.then(() => ({ kind: 'ended' as const })),
    ])
    return outcome.kind === 'ready' ? outcome.session : undefined
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
