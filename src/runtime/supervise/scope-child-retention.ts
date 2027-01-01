import { contentAddress, contentAddressInSlices } from '../../durable/content-address'
import { ValidationError } from '../../errors'
import { type HarnessTranscriptCapture, persistHarnessTranscript } from '../harness-transcript'
import type { RetainedRunEnvironmentAdmission } from '../retained-run-types'
import { budgetUsd, chargedTokens, usdLimitHolds } from '../util'
import { budgetLeases, type ReservationTicket } from './budget'
import { notifyExecutionAdmitted } from './executor-observation'
import { executorFailureReason } from './executor-outcome'
import { recordHarnessTranscriptEvidence } from './harness-transcript-evidence'
import {
  type AcceptedModelChange,
  type CarriedModelSelection,
  executorEvidenceWriter,
  leafContinuationExecutionId,
  type RetainedChildRecovery,
  type RetainedExecutorContext,
  type RetainedMoneyWait,
  TranscriptNotSavedError,
} from './retained-executor'
import { MoneyRefusals, type RunMoney } from './run-money'
import { DEFAULT_BUDGET_STOP_HOLD_MS } from './scope-capabilities'
import { childNode } from './scope-child-start'
import type { ChildAdmission, LiveChild, ScopeArgs } from './scope-contract'
import { detachedSnapshot } from './snapshot'
import { assertValidSpend } from './spend-validation'
import { binaryTextStore } from './stored-binary-text'
import type { TraceRootWriter } from './trace-root'
import type { Budget, NodeExecutionIdentity, NodeId, SpawnOpts, Spend } from './types'
import { sameCauseLimit } from './upstream-unavailable'

/** Own the retained child invocation and its durable writes. */
export function createChildRetention({
  args,
  ticket,
  controller,
  id,
  ordinal,
  attemptId,
  identity,
  recovery,
  opts,
  now,
  traceRoots,
  markRecoveryReady,
  admission,
  readLive,
  completeEvidence,
  money,
}: {
  args: ScopeArgs
  ticket: ReservationTicket
  controller: AbortController
  id: NodeId
  ordinal: number
  attemptId: string
  identity: NodeExecutionIdentity | undefined
  recovery: RetainedChildRecovery | undefined
  opts: SpawnOpts
  now: () => number
  traceRoots: TraceRootWriter
  markRecoveryReady: (() => void) | undefined
  admission: ChildAdmission
  readLive: () => LiveChild
  completeEvidence: () => Promise<void>
  money: RunMoney
}) {
  const retainedWrites = new Set<Promise<void>>()
  let retainedWritesClosed = false
  const retainedWrite = (write: () => Promise<void>, evenAborted = false): Promise<void> => {
    if (!evenAborted) controller.signal.throwIfAborted()
    if (retainedWritesClosed) throw new ValidationError('retained child writer is closed')
    const pending = write()
    retainedWrites.add(pending)
    void pending.then(
      () => retainedWrites.delete(pending),
      () => retainedWrites.delete(pending),
    )
    return pending
  }
  const closeRetainedWrites = async () => {
    retainedWritesClosed = true
    await Promise.allSettled([...retainedWrites])
  }
  // The invocation this child is running. A leaf whose upstream refused its turn continues in
  // the same environment as a later invocation (`continueInvocation`), journaled the way an
  // owner's later drive is: a new `execution-input`, then that invocation's own admissions
  // and result. The first invocation's input takes the spawn ordinal; each later one the next
  // number, so a recovery derives the same execution id from the journal.
  let admissions = [...(recovery?.admissions ?? [])]
  let inputSeq = recovery?.continuation?.inputSeq ?? ordinal
  let modelChanges: AcceptedModelChange[] = []
  let pauseSeq = 0
  let unsavedCapture: HarnessTranscriptCapture | undefined
  // When the wait for money began that the running invocation follows, and the one its own refusal
  // is part of.
  const moneyWait = recovery?.continuation?.moneyWait
  let waitingSince = moneyWait === undefined ? undefined : Date.parse(moneyWait.since)
  let refusedSince: number | undefined
  const onAdmission: RetainedExecutorContext['onAdmission'] = (admission) => {
    const write = async () => {
      const existing = admissions.find((record) => record.phase === admission.phase)
      if (existing) {
        if (contentAddress(existing) !== contentAddress(admission)) {
          throw new ValidationError('scope retained admission conflicts with its committed phase')
        }
        controller.signal.throwIfAborted()
        return
      }
      if (identity?.taskDigest === undefined)
        throw new ValidationError('retained execution requires a canonical task identity')
      await args.journal.appendEvent(args.root, {
        kind: 'execution-admitted',
        id,
        admission: detachedSnapshot(admission, 'retained admission'),
        seq: ordinal,
        at: new Date(now()).toISOString(),
      })
      admissions.push(detachedSnapshot(admission, 'retained admission'))
      notifyExecutionAdmitted(args.hooks, args.root, id, admission, now, attemptId)
      readLive().recoveryPending = true
      readLive().waitsForMoney = false
      controller.signal.throwIfAborted()
    }
    // A run that the provider accepted exists, also when Runtime no longer wants it. Its reference
    // is recorded before the refusal, so that a later process can stop it.
    return retainedWrite(write, admission.phase === 'dispatched')
  }
  const onResult: RetainedExecutorContext['onResult'] = (result) =>
    retainedWrite(async () => {
      controller.signal.throwIfAborted()
      assertValidSpend(result.spent, 'retained executor result')
      executorFailureReason(result)
      await completeEvidence()
      const outRef = await contentAddressInSlices(result.out)
      await args.blobs.put(outRef, result.out)
      controller.signal.throwIfAborted()
      // As for a retained owner: an abort that arrives while the events hash still commits.
      const traceRoot = await traceRoots.write(outRef, result)
      await args.journal.appendEvent(args.root, {
        kind: 'execution-result',
        id,
        outRef,
        ...(traceRoot === undefined ? {} : { traceRoot }),
        spent: result.spent,
        ...(result.verdict ? { verdict: result.verdict } : {}),
        ...(result.outcome ? { outcome: result.outcome } : {}),
        ...(result.outputFormat === undefined ? {} : { outputFormat: result.outputFormat }),
        ...(modelChanges.length ? { modelChanges: [...modelChanges] } : {}),
        seq: ordinal,
        at: new Date(now()).toISOString(),
      })
      readLive().acceptedResult = detachedSnapshot(
        { ...result, outRef },
        'accepted retained child result',
      )
      // A stop during these writes counted the worker's cost as unknown. The result names it.
      if (controller.signal.aborted) budgetLeases.get(args.pool)?.stream(ticket, result.spent)
      readLive().recoveryPending = false
      readLive().readPendingSpend = undefined
      // Nothing of the recovered execution is left to read. A later deadline stops what follows it.
      if (admission.readBack?.decided === undefined) delete admission.readBack
    })
  const onPause: NonNullable<RetainedExecutorContext['onPause']> = (pause) =>
    retainedWrite(async () => {
      admission.readBack?.refuseNewTurn()
      controller.signal.throwIfAborted()
      await args.journal.appendEvent(args.root, {
        kind: 'paused',
        id,
        ...pause,
        seq: pauseSeq++,
        at: new Date(now()).toISOString(),
      })
      readLive().waitsForMoney = pause.moneySince !== undefined
      if (pause.moneySince === undefined) waitingSince = refusedSince = undefined
    })
  // Only a keyed leaf can be continued (by re-spawning its key), so only one keeps its
  // environment after a turn that ended over its budget or past its time box.
  const holdMs = args.budgetStopHoldMs ?? DEFAULT_BUDGET_STOP_HOLD_MS
  const holdOnSettle =
    opts.key !== undefined && holdMs > 0
      ? (spent: Spend): boolean =>
          overBudget(opts.budget, spent) ||
          (admission.deadlineAtMs !== undefined && now() > admission.deadlineAtMs)
      : undefined
  const moneyRefusals = new MoneyRefusals()
  const refusedForMoney: NonNullable<RetainedExecutorContext['refusedForMoney']> = (
    madeProgress,
  ) => {
    const live = readLive()
    // Read before the count, so money that comes back meanwhile ends the wait at once.
    let { ends } = money
    live.refusedForMoneyAt = chargedTokens(live.spent.tokens)
    const before = madeProgress ? undefined : waitingSince
    const since = before ?? now()
    refusedSince = since
    return {
      answer: moneyRefusals.count(before === undefined, money, sameCauseLimit()),
      inARow: moneyRefusals.inARow,
      streak: moneyRefusals.streak,
      since,
      returned: async (signal) => {
        await money.returned(signal, ends)
        ends = money.ends
      },
    }
  }
  const journalInput = (
    taskRef: ReturnType<typeof contentAddress>,
    task: unknown,
    seq: number,
    selection: CarriedModelSelection | undefined,
  ): Promise<void> =>
    retainedWrite(async () => {
      await args.blobs.put(taskRef, task)
      controller.signal.throwIfAborted()
      await args.journal.appendEvent(args.root, {
        kind: 'execution-input',
        id,
        taskRef,
        ...selection,
        seq,
        at: new Date(now()).toISOString(),
      })
    })
  const retainedContext = (
    continuing:
      | ({
          executionId: string
          priorSession: RetainedRunEnvironmentAdmission
          priorSpent?: Spend
          continued?: RetainedExecutorContext['continued']
          moneyWait?: RetainedMoneyWait
        } & Partial<CarriedModelSelection>)
      | undefined,
  ): RetainedExecutorContext => ({
    now,
    ...(recovery?.priorMaterialization && continuing === undefined
      ? {
          priorMaterialization: detachedSnapshot(
            recovery.priorMaterialization,
            'prior materialization',
          ),
          readPriorBindings: () =>
            detachedSnapshot(readLive().executionBindings, 'prior execution bindings'),
        }
      : {}),
    ...(continuing === undefined
      ? {}
      : {
          executionId: continuing.executionId,
          priorSession: continuing.priorSession,
          ...(continuing.priorSpent === undefined ? {} : { priorSpent: continuing.priorSpent }),
          ...(continuing.modelSelection && { modelSelection: continuing.modelSelection }),
          ...(continuing.previousRun && { previousRun: continuing.previousRun }),
          ...(continuing.moneyWait && { moneyWait: continuing.moneyWait }),
          ...(continuing.continued && { continued: continuing.continued }),
        }),
    modelChanges,
    admissions,
    // The scope builds this context before grant, when a queued child's cutoff is still unset.
    get deadlineMs() {
      return admission.deadlineAtMs
    },
    ...(holdOnSettle === undefined ? {} : { holdOnSettle }),
    // Whether the run can pay for another round shows once this one is settled (`mayReturn`).
    holdForReturn: () => holdMs > 0 && opts.returnable === true,
    // A continued worker already has its machine and goes on with work that was admitted. One that
    // is called back is new work.
    ...(continuing === undefined || (continuing.continued && opts.returnTo !== undefined)
      ? { dollarStop: () => args.pool.readout().usdStop }
      : {}),
    ...(markRecoveryReady && continuing === undefined ? { onReady: markRecoveryReady } : {}),
    onAdmission,
    onResult,
    onPendingSpend: (read) => {
      readLive().readPendingSpend = read
    },
    onEvidence: executorEvidenceWriter({
      journal: args.journal,
      blobs: args.blobs,
      rootId: args.root,
      nodeId: id,
      nextSequence: () => ordinal,
      now,
      traceRoots,
    }),
    storeBinaryText: binaryTextStore(args.blobs),
    ...(args.blobs.openList === undefined ? {} : { openList: () => args.blobs.openList!() }),
    onHarnessTranscript: async (task, capture, result, trace) => {
      // A settled invocation has already committed its result; a failed one may have none.
      // Capture remains legal after abort and finishes before a continuation journals its input.
      const harnessTranscript = await persistHarnessTranscript(capture, args.blobs)
      const unsaved = harnessTranscript.status === 'unavailable' && capture.status !== 'unavailable'
      // Each release saves it again, and one record names the gap.
      if (unsaved && unsavedCapture === capture)
        throw new TranscriptNotSavedError('provider transcript capture could not be persisted')
      await recordHarnessTranscriptEvidence({
        node: childNode(args, { id, attemptId, identity }),
        task,
        ...(result?.out === undefined ? {} : { outRef: await contentAddressInSlices(result.out) }),
        harnessTranscript,
        trace,
        journal: args.journal,
        roots: [args.root],
        blobs: args.blobs,
        now,
      })
      readLive().transcriptEvidenceRecorded = true
      unsavedCapture = unsaved ? capture : undefined
      if (unsaved)
        throw new TranscriptNotSavedError('provider transcript capture could not be persisted')
    },
    onPause,
    refusedForMoney,
    ...(continuing?.moneyWait?.refusedRun && {
      startInvocation: async (task: unknown, selection: CarriedModelSelection | undefined) => {
        const { executionId, priorSession, priorSpent } = continuing
        await journalInput(contentAddress(task), task, inputSeq, selection)
        const live = readLive()
        live.waitsForMoney = false
        live.executionTask = task
        return retainedContext({
          executionId,
          priorSession,
          ...(priorSpent && { priorSpent }),
          ...selection,
        })
      },
    }),
    continueInvocation: async (nextTask, selection) => {
      admission.readBack?.refuseNewTurn()
      controller.signal.throwIfAborted()
      const live = readLive()
      // An input after a committed result starts a new invocation; before one, it would pay
      // for the unfinished turn twice (the journal refuses it too).
      if (live.acceptedResult === undefined) {
        throw new ValidationError(
          'scope: a retained child continues only after its invocation committed a result',
        )
      }
      const environment = admissions.find((record) => record.phase === 'environment')
      if (environment?.phase !== 'environment') {
        throw new ValidationError(
          'scope: a retained child continues only in an environment it was admitted to',
        )
      }
      const snapshot = detachedSnapshot(nextTask, 'retained child continuation')
      const taskRef = contentAddress(snapshot)
      const nextSeq = inputSeq + 1
      await journalInput(taskRef, snapshot, nextSeq, selection)
      inputSeq = nextSeq
      waitingSince = refusedSince
      refusedSince = undefined
      live.waitsForMoney = false
      live.executionTask = snapshot
      live.transcriptEvidenceRecorded = false
      admissions = []
      modelChanges = []
      // The committed result belongs to the invocation this one continues. A cancellation
      // from here on leaves this invocation pending, not that result accepted.
      const priorSpent = live.acceptedResult.spent
      live.acceptedResult = undefined
      return retainedContext({
        executionId: leafContinuationExecutionId(id, nextSeq),
        priorSession: environment,
        priorSpent,
        ...selection,
      })
    },
  })
  return {
    retainedContext,
    closeRetainedWrites,
    holdMs,
    readEnvironmentAdmission: () => {
      const admission = admissions.find((record) => record.phase === 'environment')
      return admission?.phase === 'environment' ? admission : undefined
    },
  }
}

/** Whether a settled spend exceeds the budget it was given, by the channels the pool reconciles. */
function overBudget(budget: Budget, spent: Spend): boolean {
  return (
    (budget.maxTokens !== undefined && chargedTokens(spent.tokens) > budget.maxTokens) ||
    (budget.maxIterations !== undefined && spent.iterations > budget.maxIterations) ||
    (budget.maxUsd !== undefined && usdLimitHolds(spent) && budgetUsd(spent) > budget.maxUsd)
  )
}
