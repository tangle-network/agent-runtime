import { contentAddress } from '../../durable/content-address'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { notifyRuntimeHookEvent } from '../../runtime-hooks'
import { settlementFailureCause } from '../failure-cause'
import { budgetLeases, refreshBudgetLease } from './budget'
import { errMessage } from './error-message'
import { appendNonFatal, reportLostRecord } from './run-persistence'
import { releaseManagerEnvironment, subtreeSummaryOf } from './scope-capabilities'
import type { LiveChild, PreSeqSettled, ScopeArgs } from './scope-contract'
import { frozenHandle } from './scope-observation'
import { detachedSnapshot } from './snapshot'
import {
  type DownSettlement,
  settledNodeEvidence,
  settlementFields,
  type TerminalDownSubject,
  terminalDownEvent,
} from './terminal-record'
import type {
  Budget,
  EnvironmentTeardownReceipt,
  HeldRelease,
  NodeId,
  Settled,
  SpawnEvent,
  SpawnJournal,
  Spend,
} from './types'

/** Rehomed inference has its own per-child sequence, independent of terminal cursors. */
async function appendSettlementMetering(
  journal: SpawnJournal,
  root: NodeId,
  id: NodeId,
  spend: Spend,
  at: string,
): Promise<void> {
  const seq = await nextPerNodeSeq(journal, root, 'metered', id)
  await appendAcknowledged(journal, root, { kind: 'metered', id, spend, seq, at })
}

/** An open node's reconciled floor has the same per-child sequence discipline as its metering:
 *  outside the cursor namespace, monotonic per node, so a node reconciled once per process (a
 *  retained failure, a recovery, a second retained failure) keeps its records ordered. It carries
 *  the whole settlement and the cursor seq (`settledSeq`) beside the floor, through the same
 *  field spread the terminal record uses, so a resume that finds the release sweep died before
 *  its record can write that record byte-for-byte instead of inventing one. */
async function appendReconciledFloor(
  journal: SpawnJournal,
  root: NodeId,
  subject: TerminalDownSubject,
  settlement: DownSettlement,
  settledSeq: number,
  at: string,
  reservation?: Budget,
): Promise<void> {
  const seq = await nextPerNodeSeq(journal, root, 'reconciled', subject.id)
  await appendAcknowledged(journal, root, {
    kind: 'reconciled',
    id: subject.id,
    ...settlementFields(subject, settlement),
    ...(reservation === undefined ? {} : { reservation }),
    ...(subject.cancellationReason === undefined
      ? {}
      : { cancellation: { source: subject.cancellationReason.source } }),
    settledSeq,
    seq,
    at,
  })
}

/** Journal what became of a settled child's environment. A lost record never ends the run. One that
 *  said the environment is gone leaves the child unconfirmed, so the join records it again or names
 *  the child. The sequence is per node, so a run released in two processes keeps its receipts
 *  ordered. Answers whether the record was saved. */
export async function recordEnvironmentTeardown(
  args: ScopeArgs,
  child: LiveChild,
  receipt: EnvironmentTeardownReceipt,
  now: number,
  why?: HeldRelease | 'stopped',
): Promise<boolean> {
  const reason = why === 'stopped' ? { stopped: true as const } : { heldRelease: why }
  return await saveCleanup(args, child, 'environment-teardown', now, (seq) => ({
    kind: 'environment-teardown',
    id: child.id,
    provider: receipt.provider,
    environmentId: receipt.environmentId,
    destroyed: receipt.destroyed,
    ...(receipt.detail === undefined ? {} : { detail: receipt.detail }),
    ...(why === undefined ? {} : reason),
    seq,
    at: new Date(now).toISOString(),
  }))
}

/** Journal that a settled child's executor confirmed its cleanup; the budget its environment backed
 *  returns only once that is saved. */
export async function recordTeardownConfirmed(
  args: ScopeArgs,
  child: LiveChild,
  now: number,
): Promise<void> {
  const at = new Date(now).toISOString()
  if (
    await saveCleanup(args, child, 'teardown-confirmed', now, (seq) => ({
      kind: 'teardown-confirmed',
      id: child.id,
      seq,
      at,
    }))
  )
    budgetLeases.get(args.pool)?.acknowledgeTeardown(child.admission.ticket)
}

async function saveCleanup(
  args: ScopeArgs,
  child: LiveChild,
  kind: 'environment-teardown' | 'teardown-confirmed',
  now: number,
  event: (seq: number) => SpawnEvent,
): Promise<boolean> {
  try {
    await appendNonFatal(args.journal, async (journal) => {
      const seq = await nextPerNodeSeq(journal, args.root, kind, child.id)
      await journal.appendEvent(args.root, event(seq))
    })
    return true
  } catch (error) {
    if (child.cleanupConfirmed) {
      child.cleanupConfirmed = false
      child.cleanupUnsaved = true
      child.teardownDetail = unsavedCleanup(errMessage(error))
    }
    reportLostRecord(args, child.id, kind, error, now)
    return false
  }
}

export async function nextPerNodeSeq(
  journal: SpawnJournal,
  root: NodeId,
  kind: 'metered' | 'reconciled' | 'environment-teardown' | 'teardown-confirmed',
  id: NodeId,
): Promise<number> {
  const prior = await loadNodeEvents(journal, root, id)
  return (
    prior.reduce((max, event) => (event.kind === kind ? Math.max(max, event.seq) : max), -1) + 1
  )
}

/** Why a child whose sandbox is confirmed gone is still named: its record is missing. */
export function unsavedCleanup(why: string): string {
  return `sandbox destroyed, but the record of it could not be saved: ${why}`
}

export async function appendAcknowledged(
  journal: SpawnJournal,
  root: NodeId,
  event: Extract<SpawnEvent, { kind: 'metered' | 'reconciled' }>,
): Promise<void> {
  try {
    await journal.appendEvent(root, event)
  } catch (error) {
    // An acknowledged durable prefix permits the terminal write; a missing prefix does not.
    const persisted = await journal.loadTree(root)
    if (
      !persisted?.some(
        (record) => record.kind === event.kind && contentAddress(record) === contentAddress(event),
      )
    )
      throw error
  }
}

/** Persist a completed child before publishing its terminal view and result. */
export async function finalizeSettlement<Out>(
  child: LiveChild,
  settlement: PreSeqSettled,
  seq: number,
  args: ScopeArgs,
  now: () => number,
): Promise<Settled<Out>> {
  const nestedScope = child.readNestedScope?.()
  const subtree = nestedScope === undefined ? undefined : subtreeSummaryOf(nestedScope)
  if (subtree !== undefined) child.subtree = subtree
  const settledAt = now()
  const at = new Date(settledAt).toISOString()
  if (
    !child.parking &&
    child.cleanupConfirmed &&
    !child.recoveryPending &&
    child.held === undefined &&
    nestedScope === undefined
  )
    await recordTeardownConfirmed(args, child, settledAt)
  // A terminal cursor must never hide inference that has not reached the parent journal.
  if (settlement.metered) {
    await appendSettlementMetering(args.journal, args.root, child.id, settlement.metered, at)
  }
  if (settlement.kind === 'down') {
    settlement.failure ??= settlementFailureCause(settlement)
    const cancellation = child.cancellationReason
    const retainedPending = child.recoveryPending === true
    if (!retainedPending)
      await args.journal.appendEvent(args.root, terminalDownEvent(child, settlement, seq, at))
    // Retained work records its reconciled floor, never a terminal receipt. Recovery or
    // acknowledged release closes the reserved seq; crash healing uses this same record.
    else {
      if (settlement.reconciled !== undefined)
        await appendReconciledFloor(
          args.journal,
          args.root,
          {
            id: child.id,
            spent: settlement.reconciled,
            ...(child.retainedViolation === undefined
              ? {}
              : { budgetViolation: child.retainedViolation }),
            ...(child.cancellationReason === undefined
              ? {}
              : { cancellationReason: child.cancellationReason }),
          },
          settlement,
          seq,
          at,
          child.admission.reservation,
        )
    }
    child.failure = settlement.failure
    child.status = cancellation === undefined ? 'failed' : 'cancelled'
    child.outRef = settlement.outRef
    child.trace = settlement.trace
    child.providerModel = settlement.providerModel
    child.settledAt = settledAt
    child.settledSeq = seq
    if (retainedPending) {
      child.retainedExecution = 'pending'
      child.retainedPendingCause = settlement.retainedPendingCause
    }
    if (!retainedPending && nestedScope !== undefined)
      void releaseManagerEnvironment(nestedScope).catch(() => undefined)
    const retainedExecution = retainedPending
      ? {
          retainedExecution: 'pending' as const,
          ...(settlement.retainedPendingCause === undefined
            ? {}
            : { retainedPendingCause: settlement.retainedPendingCause }),
        }
      : {}
    await refreshBudgetLease(args.pool)
    const budget = detachedSnapshot(args.pool.readout(), 'settlement budget')
    const observedAt = now()
    notifyRuntimeHookEvent(
      args.hooks,
      {
        id: `${child.id}:settled`,
        runId: args.root,
        target: 'agent.child',
        phase: 'after',
        timestamp: observedAt,
        stepIndex: seq,
        parentId: args.parentId,
        payload: {
          childId: child.id,
          status: 'down',
          ...(settlement.outRef === undefined ? {} : { outRef: settlement.outRef }),
          reason: settlement.reason,
          ...(settlement.infra === undefined ? {} : { infra: settlement.infra }),
          ...retainedExecution,
          spent: child.spent,
          budget,
          ...(subtree === undefined ? {} : { subtree }),
          ...settledNodeEvidence(child, settlement, settledAt),
        },
      },
      { signal: args.signal },
    )
    return {
      kind: 'down',
      handle: frozenHandle<Out>(child),
      reason: settlement.reason,
      ...(settlement.infra === undefined ? {} : { infra: settlement.infra }),
      ...retainedExecution,
      ...(settlement.outRef === undefined ? {} : { outRef: settlement.outRef }),
      ...(settlement.providerModel ? { providerModel: settlement.providerModel } : {}),
      ...(child.budgetViolation ? { budgetViolation: child.budgetViolation } : {}),
      trace: settlement.trace,
      ...(settlement.harnessTranscript ? { harnessTranscript: settlement.harnessTranscript } : {}),
      ...(subtree === undefined ? {} : { subtree }),
      ...(settlement.failure === undefined ? {} : { failure: settlement.failure }),
      settledAt,
      seq,
    }
  }

  await args.journal.appendEvent(args.root, {
    kind: 'settled',
    id: child.id,
    status: 'done',
    outRef: settlement.outRef,
    ...(settlement.traceRoot === undefined ? {} : { traceRoot: settlement.traceRoot }),
    ...(settlement.verdict ? { verdict: settlement.verdict } : {}),
    ...(settlement.judgement === undefined ? {} : { judgement: settlement.judgement }),
    spent: settlement.spent,
    ...(settlement.providerModel ? { providerModel: settlement.providerModel } : {}),
    ...(child.budgetViolation ? { budgetViolation: child.budgetViolation } : {}),
    trace: settlement.trace,
    ...(settlement.harnessTranscript ? { harnessTranscript: settlement.harnessTranscript } : {}),
    ...(subtree === undefined ? {} : { subtree }),
    seq,
    at,
  })
  child.failure = undefined
  child.status = 'done'
  child.outRef = settlement.outRef
  child.spent = settlement.spent
  child.trace = settlement.trace
  child.providerModel = settlement.providerModel
  child.settledAt = settledAt
  child.settledSeq = seq
  if (!child.recoveryPending && nestedScope !== undefined)
    void releaseManagerEnvironment(nestedScope).catch(() => undefined)
  // The terminal record funds nested lease synchronization. Observe only after that
  // synchronization, before asynchronous observers can see a later pool state.
  await refreshBudgetLease(args.pool)
  const budget = detachedSnapshot(args.pool.readout(), 'settlement budget')
  const observedAt = now()
  notifyRuntimeHookEvent(
    args.hooks,
    {
      id: `${child.id}:settled`,
      runId: args.root,
      target: 'agent.child',
      phase: 'after',
      timestamp: observedAt,
      stepIndex: seq,
      parentId: args.parentId,
      payload: {
        childId: child.id,
        status: 'done',
        outRef: settlement.outRef,
        score: settlement.verdict?.score,
        valid: settlement.verdict?.valid,
        spent: settlement.spent,
        budget,
        ...(subtree === undefined ? {} : { subtree }),
        ...settledNodeEvidence(child, settlement, settledAt),
      },
    },
    { signal: args.signal },
  )
  return {
    kind: 'done',
    handle: frozenHandle<Out>(child),
    out: settlement.out as Out,
    outRef: settlement.outRef,
    ...(settlement.verdict ? { verdict: settlement.verdict } : {}),
    ...(settlement.judgement === undefined ? {} : { judgement: settlement.judgement }),
    spent: settlement.spent,
    ...(settlement.providerModel ? { providerModel: settlement.providerModel } : {}),
    ...(child.budgetViolation ? { budgetViolation: child.budgetViolation } : {}),
    trace: settlement.trace,
    ...(settlement.harnessTranscript ? { harnessTranscript: settlement.harnessTranscript } : {}),
    ...(subtree === undefined ? {} : { subtree }),
    settledAt,
    seq,
  }
}

/**
 * Drive one child's `Executor` to a terminal `PreSeqSettled`, folding usage into the
 * conserved `Spend`, reconciling the reservation, and persisting the result blob. Both
 * executor shapes are handled here: a one-shot `Promise<ExecutorResult>` and a streaming
 * `AsyncIterable<UsageEvent>` whose terminal artifact is read from `resultArtifact()`.
 *
 * A thrown executor (or a real abort) becomes a TYPED `down` — never re-thrown — so a
 * single failing child cannot reject the `next()` cursor (the M2 typed-result discipline,
 * applied per child). The reservation is reconciled on EVERY path (success, abort, throw)
 * so the conserved pool can never leak a reservation.
 */
