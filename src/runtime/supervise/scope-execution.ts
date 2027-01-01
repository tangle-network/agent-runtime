import { ValidationError } from '../../errors'
import { reportedFailureCause, runtimeFailureCause } from '../failure-cause'
import { type HarnessTranscriptEvidence, settleHarnessTranscript } from '../harness-transcript'
import { retainedSessionReplaced } from '../retained-run-binding'
import { cloneTokenUsage, isAsyncIterable } from '../util'
import { runAbortable, signalAbortError } from './abortable'
import type { BudgetPool, ReservationTicket } from './budget'
import {
  CHILD_DEADLINE_REASON,
  endsWithItsRun,
  isDeadlineAbortReason,
  successfulShutdownGrace,
} from './deadline'
import { causeChain, errMessage } from './error-message'
import { executorFailure, executorFailureInfra } from './executor-outcome'
import { describeUnreadTurns } from './finished-read-back'
import { notJudgedBeforeSettlement, type WorkJudgement } from './judgement'
import { runtimeOwnedExecutorProviderEvidence } from './materialization'
import { addResourceSpend, resourceTelemetry, withBudgetResources } from './resources'
import {
  isPartialProvision,
  RetainedExecutionPendingError,
  refusedBeforeItRan,
  TurnNotStartedError,
} from './retained-executor'
import { ChildExecutionAttempt } from './scope-child-attempt'
import type { ChildAdmission, LiveChild, PreSeqSettled } from './scope-contract'
import { detachedSnapshot } from './snapshot'
import type {
  Executor,
  ExecutorProgressEvent,
  ExecutorResult,
  NodeId,
  ProviderModelExecutionEvidence,
  ResultBlobStore,
  SpawnJournal,
  SpawnOpts,
  Spend,
  UsageEvent,
  WorkerTraceEvidence,
} from './types'
import {
  meterUsageEvent,
  newUsageTotals,
  spendFromUsageTotals,
  unknownSpendFloor,
} from './usage-metering'

export async function runChild<C>(
  live: LiveChild,
  executor: Executor<C>,
  childAbort: AbortController,
  task: unknown,
  opts: SpawnOpts,
  pool: BudgetPool,
  ticket: ReservationTicket,
  blobs: ResultBlobStore,
  now: () => number,
  journal: SpawnJournal,
  journalRoot: NodeId,
  nextProgressSeq: () => number,
  executionReady: Promise<void>,
  executionEvidence: ExecutionEvidence,
  admission: ChildAdmission,
  recovering = false,
  closeRetainedWrites: () => Promise<void> = async () => {},
  budgetReady: Promise<void> | undefined = undefined,
  slotReady: Promise<void> = Promise.resolve(),
  priorSpent?: Spend,
  startedAt?: number,
): Promise<PreSeqSettled> {
  if (priorSpent !== undefined) live.spent = detachedSnapshot(priorSpent, 'prior committed usage')
  const resumedAtMs = now()
  const describeUnread = async (error: unknown): Promise<string | undefined> => {
    if (!recovering || live.ownedTreeRoot === undefined)
      return live.admission.readBack?.describe(error)
    // A manager that started again went on with its open turns: a deadline is then a plain timeout.
    // In a read window it only read them, because the deadline had passed before it started.
    const reading = admission.readUntilMs !== undefined
    const { signal } = childAbort
    const reason = signal.aborted || !reading ? signal.reason : CHILD_DEADLINE_REASON
    return (reading || !attempt.started) && isDeadlineAbortReason(reason)
      ? describeUnreadTurns(journal, live.ownedTreeRoot, resumedAtMs, reason, error)
      : undefined
  }
  const attempt = new ChildExecutionAttempt(
    live,
    executor,
    childAbort,
    opts,
    pool,
    ticket,
    blobs,
    now,
    admission,
    startedAt,
  )
  try {
    // Materialization evidence must be durable before execution begins; a failure here types the
    // child down and refunds its reservation with zero executor calls.
    await executionReady
    if (childAbort.signal.aborted) throw signalAbortError(childAbort.signal, 'execution aborted')
    // A queued child runs nothing until the pool grants its budget slice and then a worker slot.
    if (budgetReady !== undefined) await awaitAbortable(budgetReady, childAbort.signal)
    await awaitAbortable(slotReady, childAbort.signal)
    await live.events.start(recovering)
    // A budgetExempt WORKER (the raw `cli` printer) reports zero spend by contract and its
    // reconcile refunds the whole reservation; only the DRIVER path refuses such runtimes.
    live.status = 'running'
    attempt.started = true
    const ran = recovering
      ? executor.recover!(task, childAbort.signal)
      : executor.execute(task, childAbort.signal)
    admission.onStarted?.()
    let artifact: ExecutorResult<C>
    let terminalSpend: Spend
    if (isAsyncIterable<UsageEvent>(ran)) {
      const spend = await foldExecutorStream(
        attempt,
        ran,
        journal,
        journalRoot,
        nextProgressSeq,
        priorSpent,
      )
      live.spent = spend
      const reported = executor.resultArtifact() as ExecutorResult<C>
      artifact = await attempt.retainOutput(
        reported,
        preserveUnknownTelemetry(spend, reported.spent),
      )
      terminalSpend = preserveUnknownTelemetry(spend, artifact.spent)
    } else {
      artifact = await attempt.retainOutput(
        await awaitUnlessAccepted(Promise.resolve(ran), childAbort.signal, executor),
      )
      terminalSpend = artifact.spent
    }
    await live.events.settle()
    await executionEvidence.complete()
    attempt.commitTerminalSpend(terminalSpend)
    return await settleExecuted(attempt, artifact)
  } catch (cause) {
    return await settleThrown(
      attempt,
      cause,
      executionEvidence,
      closeRetainedWrites,
      describeUnread,
    )
  } finally {
    live.readPendingSpend = undefined
    await live.events.settle().catch(() => undefined)
    await closeRetainedWrites()
  }
}

/** Kernel-owned materialization evidence for one execution, closed by its outcome. */
interface ExecutionEvidence {
  complete: () => Promise<void>
  fail: () => Promise<void>
}

/** Publish the running total. Do not abort the fold: usage often arrives last, and overspend is reconciled.
 *  Progress rows publish once a second; awaiting-result rows always publish. */
async function foldExecutorStream<C>(
  attempt: ChildExecutionAttempt<C>,
  stream: AsyncIterable<UsageEvent>,
  journal: SpawnJournal,
  journalRoot: NodeId,
  nextProgressSeq: () => number,
  priorSpent: Spend | undefined,
): Promise<Spend> {
  const { live, childAbort, now } = attempt
  let publishedAt = Number.NEGATIVE_INFINITY
  return await foldStream(
    stream,
    async (running, event) => {
      live.spent = running
      // Dollars too: the stream can free its machine before it ends, and a hire that waits for that
      // place reads the dollar limit at once.
      if (event.kind !== 'progress') attempt.observeSpend(running)
      live.lastActivityAt = now()
      const mark = event.kind === 'progress' ? event.progress : undefined
      if (mark?.kind !== 'awaiting-result' && live.lastActivityAt - publishedAt < 1_000) return
      publishedAt = live.lastActivityAt
      await journal.appendEvent(journalRoot, {
        kind: 'progress',
        id: live.id,
        spend: running,
        ...(mark?.kind === 'awaiting-result' ? { awaitingResult: { since: mark.since } } : {}),
        seq: nextProgressSeq(),
        at: new Date(publishedAt).toISOString(),
      })
    },
    childAbort.signal,
    priorSpent,
    (event) => live.events.append(event, now()),
  )
}

/** Settle an execution that returned its terminal artifact and reconciled its reservation. */
async function settleExecuted<C>(
  attempt: ChildExecutionAttempt<C>,
  artifact: ExecutorResult<C>,
): Promise<PreSeqSettled> {
  const { live, executor, childAbort, opts } = attempt
  // Judge while the environment the work was made in still runs, and before this child counts as
  // settling. A cancel or deadline that lands during the judging does not undo finished work.
  let stoppedWhileJudged = false
  if (!childAbort.signal.aborted && executorFailure(artifact) === undefined) {
    live.judgement = await live.judge({ out: artifact.out, outRef: artifact.outRef })
    stoppedWhileJudged = childAbort.signal.aborted
  }
  // Executor work is complete; the non-blocking drain keys on this.
  live.executorDone = true

  // A driver child's OWN-inference subtree total — re-homed by the parent on EVERY settle exit
  // (done, aborted, crash) so the journal always matches what the pool already debited.
  const ownMetered = executor.metered?.()
  const trace = await attempt.captureTrace()
  await settleHarnessTranscript(executor)
  const childHarnessTranscript = await attempt.persistTranscript()

  if (
    childAbort.signal.aborted &&
    !stoppedWhileJudged &&
    live.acceptedResult === undefined &&
    executor.resultAccepted?.() !== true
  ) {
    await attempt.teardown(opts.shutdown ?? 'brutalKill')
    return downRecord(
      'aborted before settle',
      true,
      trace,
      ownMetered,
      runtimeOwnedExecutorProviderEvidence(executor),
      attempt.retainedOutputRef,
      childHarnessTranscript,
    )
  }

  const failure = executorFailure(artifact)
  if (failure !== undefined) {
    await attempt.teardown(opts.shutdown ?? successfulShutdownGrace()).catch(() => undefined)
    return failureRecord(
      failure,
      trace,
      ownMetered,
      runtimeOwnedExecutorProviderEvidence(executor),
      childHarnessTranscript,
      // retainOutput derived and persisted the canonical reference before settlement work.
      artifact.outRef,
    )
  }
  // A turn that ended over its budget keeps its environment for a same-key continuation, and a
  // finished one for its return; the scope releases it at its hold ceiling, on cancel_worker, or at
  // the join barrier. Any other is closed here. The completed work stands: the attempt has recorded
  // a close without proof.
  const held = executor.heldForContinuation?.()
  const returnable = held?.sleep !== undefined && live.mayReturn?.() === true
  if (held !== undefined && (returnable || live.budgetViolation !== undefined))
    live.held = { continuation: held, ...(returnable ? { returnable } : {}) }
  else await attempt.teardown(opts.shutdown ?? successfulShutdownGrace()).catch(() => undefined)
  // A recovered manager started pending. It has finished, so nothing of it waits for a resume.
  live.recoveryPending = false
  return doneRecord(
    artifact,
    live.judgement,
    live.spent,
    trace,
    childHarnessTranscript,
    runtimeOwnedExecutorProviderEvidence(executor),
    ownMetered,
  )
}

/** Settle a throw from execution or its persistence: accepted, retained-pending, or down. */
async function settleThrown<C>(
  attempt: ChildExecutionAttempt<C>,
  cause: unknown,
  executionEvidence: ExecutionEvidence,
  closeRetainedWrites: () => Promise<void>,
  describeUnread: (error: unknown) => Promise<string | undefined>,
): Promise<PreSeqSettled> {
  const { live, executor, childAbort } = attempt
  let err = cause
  // A cut stream frees its machine before that copy is settled, and says nothing more about its
  // cost. A hire that waits for the place reads the dollar limit at once.
  if (live.acceptedResult === undefined && !refusedBeforeItRan(err)) attempt.countBeforeCleanup()
  // An abort reaches here while a streaming executor still ends its turn: it stops the harness
  // and copies the session after the abort. Everything below reads that transcript or tears the
  // executor down, so wait (bounded) for the copy first.
  await settleHarnessTranscript(executor)
  await closeRetainedWrites()
  // The committed result is a refusal for money that the worker waits out, also over a resume.
  if (
    live.waitsForMoney === true &&
    childAbort.signal.aborted &&
    endsWithItsRun(childAbort.signal.reason)
  )
    return await settleRetainedPending(attempt, err, describeUnread)
  if (
    live.acceptedResult !== undefined &&
    attempt.reconciliationError === undefined &&
    (isAbortError(err) || (childAbort.signal.aborted && err === childAbort.signal.reason))
  ) {
    // Provider release and cancellation cannot revoke an already committed terminal result.
    const accepted = live.acceptedResult
    const acceptedAccountingError = attempt.commitAcceptedSpend(accepted)
    if (acceptedAccountingError === undefined) return await settleAccepted(attempt, accepted)
    err = acceptedAccountingError
  }
  const notStarted = err instanceof TurnNotStartedError && err.nothingCreated
  if (notStarted || retainedSessionReplaced(err)) {
    // The admitted session is gone, or no session was ever asked for. A recovered child starts
    // pending so a live remote execution is not replaced; this one is not that execution.
    live.recoveryPending = false
    return await settleCrashed(attempt, err, executionEvidence)
  }
  // A recovered manager starts pending too. Its executor wraps every failure that leaves work of
  // its own in doubt, so a bare refusal before it ran is its end, not an execution to keep open.
  if (live.ownedTreeRoot !== undefined && !(err instanceof RetainedExecutionPendingError))
    live.recoveryPending &&= !refusedBeforeItRan(err)
  if (err instanceof RetainedExecutionPendingError || live.recoveryPending) {
    return await settleRetainedPending(attempt, err, describeUnread)
  }
  return await settleCrashed(attempt, err, executionEvidence)
}

/** Settle a result the child submitted and the kernel accepted before the abort arrived. */
async function settleAccepted<C>(
  attempt: ChildExecutionAttempt<C>,
  accepted: NonNullable<LiveChild['acceptedResult']>,
): Promise<PreSeqSettled> {
  const { executor, opts } = attempt
  const trace = await attempt.captureTrace()
  await attempt.teardown(opts.shutdown ?? successfulShutdownGrace()).catch(() => undefined)
  const metered = executor.metered?.()
  const failure = executorFailure(accepted)
  if (failure !== undefined) {
    const providerModel = runtimeOwnedExecutorProviderEvidence(executor)
    return failureRecord(
      failure,
      trace,
      metered,
      providerModel,
      await attempt.persistTranscript(),
      accepted.outRef,
    )
  }
  const spent = attempt.live.spent
  const harnessTranscript = await attempt.persistTranscript()
  return doneRecord(
    accepted,
    attempt.live.judgement ?? notJudgedBeforeSettlement(opts.goodWhen),
    spent,
    trace,
    harnessTranscript,
    runtimeOwnedExecutorProviderEvidence(executor),
    metered,
  )
}

/** Settle an execution that may still run remotely: its node keeps its cursor slot open. */
async function settleRetainedPending<C>(
  attempt: ChildExecutionAttempt<C>,
  err: unknown,
  describeUnread: (error: unknown) => Promise<string | undefined>,
): Promise<PreSeqSettled> {
  const { live, executor, opts, now } = attempt
  live.recoveryPending = true
  live.executorDone = true
  const trace = await attempt.captureTrace()
  if (!refusedBeforeItRan(err)) attempt.countBeforeCleanup()
  // Teardown so a receipt exists at all. A nested manager's executor answers `destroyed: true`
  // once its descendants are confirmed though its owner environment is still held, so
  // `cleanupConfirmed` here does not mean the execution is gone (#1189).
  await attempt.teardown(opts.shutdown ?? 'brutalKill').catch(() => undefined)
  // Charge the observed spend, not the reservation. Reconcile refunds reserved minus spent, so a
  // ceiling refunds nothing. A still-remote execution is an unknown floor. A ticket already
  // reconciled at a measured terminal spend keeps that measurement.
  if (!attempt.reconciled) {
    const accounting = executor.accounting?.()
    const ms = Math.max(0, now() - live.startedAt)
    // Refused at admission, nothing ran: the observed spend is the whole spend.
    const refused = accounting === undefined && refusedBeforeItRan(err)
    const floor = (spend: Spend) => (refused ? spend : unknownSpendFloor(spend, live.profile))
    if (!refused && !accounting && attempt.childAbort.signal.aborted) {
      let measured: Spend | undefined
      try {
        measured = live.readPendingSpend?.()
      } catch {
        // A failed receipt or price lookup must not replace the interruption or skip
        // reconciliation. The already metered prefix remains the only proven floor.
      }
      // A receipt accounts for the work. It cannot complete the interrupted iteration.
      if (measured) live.spent = { ...live.spent, ...measured, iterations: live.spent.iterations }
    }
    live.spent = {
      ...floor(withBudgetResources(accounting?.reported ?? live.spent, opts.budget, refused)),
      ms,
    }
    attempt.reconcile({ ...floor(accounting?.reservation ?? live.spent), ms })
  }
  // The slot stays open, so no terminal record carries an overspend yet and the floor is not the
  // final spend; reporting it here would make live views disagree with replay. The pool did
  // commit it, so the answer is held for the release sweep's terminal record.
  live.retainedViolation = live.budgetViolation
  live.budgetViolation = undefined
  return {
    ...downRecord(
      (await describeUnread(err)) ?? errMessage(err),
      true,
      trace,
      executor.metered?.(),
      undefined,
      // An answer that was committed before the error stays readable.
      attempt.retainedOutputRef ??
        (live.waitsForMoney === true ? undefined : live.acceptedResult?.outRef),
      // #1244: 45 of these in one evening executed and left no artifact; this is the only record
      // their transcript can reach.
      await attempt.persistTranscript(),
    ),
    reconciled: live.spent,
    // Classified from the typed cause before `errMessage` flattens it (#1204). `recoveryPending`
    // without a RetainedExecutionPendingError is an admission that never got a result:
    // unobservable by definition.
    retainedPendingCause:
      err instanceof RetainedExecutionPendingError ? err.pendingCause : 'unobservable',
    // The provider's own machine code survives the wrapper, as on the crashed path.
    failure: runtimeFailureCause(err),
  }
}

/** Settle a thrown executor (or failed persistence) as a typed down record. */
async function settleCrashed<C>(
  attempt: ChildExecutionAttempt<C>,
  err: unknown,
  executionEvidence: ExecutionEvidence,
): Promise<PreSeqSettled> {
  const { live, executor, childAbort } = attempt
  // A thrown executor has also finished its own work — only the down-record persistence
  // remains, so the non-blocking drain may await this child too.
  live.executorDone = true
  let evidenceError: unknown
  try {
    await executionEvidence.fail()
  } catch (error) {
    evidenceError = error
  }
  // A recursive executor can still report the nested work committed before it threw. A
  // box-backed trace must be collected before teardown destroys the session that owns it.
  const trace = await attempt.captureTrace()
  let teardownError: unknown
  const notStarted = err instanceof TurnNotStartedError
  if (!notStarted) attempt.countBeforeCleanup()
  try {
    await attempt.teardown('brutalKill')
  } catch (error) {
    teardownError = error
  }
  const accounting = executor.accounting?.()
  if (accounting) live.spent = accounting.reported
  const providerModel = runtimeOwnedExecutorProviderEvidence(executor)
  const aborted = childAbort.signal.aborted || isAbortError(err)
  if (
    attempt.started &&
    !notStarted &&
    !attempt.terminalTelemetryCaptured &&
    accounting === undefined
  ) {
    // No terminal usage receipt arrived (a crash or an abort): keep observed partial counts as a
    // lower bound, never read the unreported remainder as zero. A recursive executor's explicit
    // accounting stays authoritative, as after a persistence failure behind a terminal artifact.
    live.spent = unknownSpendFloor(live.spent, live.profile)
  }
  const reconcileError = attempt.reconcile(accounting?.reservation ?? live.spent)
  const failure = runtimeFailureCause(err, { signal: childAbort.signal })
  // A crashed driver child still re-homes the partial inference it durably metered.
  const down = downRecord(
    // The failed operation is the causal error; a cleanup or accounting failure never replaces it
    // but still marks the settlement as infrastructure-related.
    errMessage(err),
    evidenceError !== undefined ||
      teardownError !== undefined ||
      reconcileError !== undefined ||
      aborted ||
      isInfraError(err),
    trace,
    executor.metered?.(),
    providerModel,
    attempt.retainedOutputRef,
    await attempt.persistTranscript(),
  )
  return { ...down, failure }
}

/** The done record of a terminal result. */
function doneRecord(
  result: Pick<ExecutorResult<unknown>, 'out' | 'outRef' | 'verdict'>,
  judgement: WorkJudgement | undefined,
  spent: Spend,
  trace: WorkerTraceEvidence,
  harnessTranscript: HarnessTranscriptEvidence,
  providerModel: ProviderModelExecutionEvidence | undefined,
  metered: Spend | undefined,
): PreSeqSettled {
  return {
    kind: 'done',
    out: result.out,
    outRef: result.outRef,
    ...(result.verdict ? { verdict: result.verdict } : {}),
    ...(judgement === undefined ? {} : { judgement }),
    spent,
    trace,
    harnessTranscript,
    providerModel,
    ...(metered ? { metered } : {}),
  }
}

/** The down record of a result whose envelope reported failure; it still cites its output. */
function failureRecord(
  failure: NonNullable<ReturnType<typeof executorFailure>>,
  trace: WorkerTraceEvidence,
  metered: Spend | undefined,
  providerModel: ProviderModelExecutionEvidence | undefined,
  harnessTranscript: HarnessTranscriptEvidence,
  outRef: string | undefined,
): PreSeqSettled {
  return {
    ...downRecord(
      failure.error,
      // The envelope's own vocabulary decides; an unattributable failure carries no claim.
      executorFailureInfra(failure),
      trace,
      metered,
      providerModel,
      undefined,
      harnessTranscript,
    ),
    outRef,
    failure: reportedFailureCause(failure),
  }
}

/** Fold usage after every event, so a running worker is observable and a mid-stream throw keeps its partial spend. */
async function foldStream(
  stream: AsyncIterable<UsageEvent>,
  onProgress?: (running: Spend, event: UsageEvent) => void | Promise<void>,
  signal?: AbortSignal,
  priorSpent?: Spend,
  onEvent?: (event: ExecutorProgressEvent) => void,
): Promise<Spend> {
  const totals = newUsageTotals(priorSpent)
  const iterator = stream[Symbol.asyncIterator]()
  try {
    for (;;) {
      const next = signal
        ? await awaitAbortable(Promise.resolve(iterator.next()), signal)
        : await iterator.next()
      if (next.done) break
      const ev = next.value
      if (ev.kind === 'progress') onEvent?.(ev.progress)
      meterUsageEvent(totals, ev)
      await onProgress?.(
        {
          ...addResourceSpend(totals.resources),
          iterations: totals.iterations,
          tokens: cloneTokenUsage(totals.tokens),
          ...(totals.tokensKnown ? {} : { tokensKnown: false }),
          usd: totals.usd,
          ...(totals.usdEstimated > 0 ? { usdEstimated: totals.usdEstimated } : {}),
          ...(totals.usdKnown ? {} : { usdKnown: false }),
          // A live read says which receipt the running total came from, so `observe_agent` on a
          // codex seat reports store-read tokens as store-read rather than as a stream receipt.
          ...(totals.subscriptionTurns ? { subscriptionTurns: [...totals.subscriptionTurns] } : {}),
          ...(totals.tokensProvenance === undefined || totals.tokensProvenance === 'stream-receipt'
            ? {}
            : { tokensProvenance: totals.tokensProvenance }),
          ms: 0,
        },
        ev,
      )
    }
  } catch (error) {
    // Ask a cooperative async generator to close, but never let a broken `return()` hide the
    // deadline that already won. Its promise is observed so a late rejection is not unhandled.
    void Promise.resolve(iterator.return?.()).catch(() => undefined)
    throw error
  }
  return spendFromUsageTotals(totals)
}

/** Usage events carry measured increments; the terminal artifact carries whether a provider omitted
 * a whole accounting channel. Preserve those unknowns on the common streaming path. */
function preserveUnknownTelemetry(streamed: Spend, terminal: Spend): Spend {
  const terminalTokens = cloneTokenUsage(terminal.tokens)
  return {
    ...streamed,
    ...resourceTelemetry(streamed, terminal),
    tokens: {
      ...streamed.tokens,
      ...(streamed.tokens.freshInput === undefined && terminalTokens.freshInput !== undefined
        ? { freshInput: terminalTokens.freshInput }
        : {}),
      ...(streamed.tokens.cacheRead === undefined && terminalTokens.cacheRead !== undefined
        ? { cacheRead: terminalTokens.cacheRead }
        : {}),
      ...(streamed.tokens.cacheWrite === undefined && terminalTokens.cacheWrite !== undefined
        ? { cacheWrite: terminalTokens.cacheWrite }
        : {}),
      ...(streamed.tokens.cacheBreakdownKnown === false ||
      terminalTokens.cacheBreakdownKnown === false
        ? { cacheBreakdownKnown: false as const }
        : {}),
    },
    ...(terminal.tokensKnown === false ? { tokensKnown: false } : {}),
    ...(terminal.usdKnown === false ? { usdKnown: false } : {}),
    ms: terminal.ms,
    // Box minutes are known only at teardown, so the terminal artifact is what reaches the journal.
    ...(terminal.boxMinutes !== undefined ? { boxMinutes: terminal.boxMinutes } : {}),
    ...(terminal.boxMinutesKnown !== undefined
      ? { boxMinutesKnown: terminal.boxMinutesKnown }
      : {}),
    ...(terminal.boxMinutesProvenance !== undefined
      ? { boxMinutesProvenance: terminal.boxMinutesProvenance }
      : {}),
    // The terminal artifact supplies provenance for an executor whose stream did not.
    ...((streamed.tokensProvenance ?? terminal.tokensProvenance) === undefined
      ? {}
      : { tokensProvenance: streamed.tokensProvenance ?? terminal.tokensProvenance }),
    // The fold's running total is already the exact result. Only the artifact still has the split.
    ...(terminal.streamedTokens === undefined
      ? {}
      : { streamedTokens: cloneTokenUsage(terminal.streamedTokens) }),
    ...(terminal.unobservedTokens === undefined
      ? {}
      : { unobservedTokens: cloneTokenUsage(terminal.unobservedTokens) }),
    ...(terminal.iterationsKnown === false ? { iterationsKnown: false as const } : {}),
  }
}

/** An abort wins unless the result was already accepted, in which case the executor bounds the wait. */
async function awaitUnlessAccepted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  executor: Pick<Executor<unknown>, 'resultAccepted'>,
): Promise<T> {
  try {
    return await awaitAbortable(work, signal)
  } catch (error) {
    if (signal.aborted && executor.resultAccepted?.() === true) return await work
    throw error
  }
}

async function awaitAbortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // `execute()` may have returned a promise that rejects from the same abort. Observe it before
  // the already-winning cancellation so a fast abort cannot become an unhandled provider rejection.
  if (signal.aborted) void work.catch(() => undefined)
  // runAbortable defers the abort one microtask: a cooperative executor often resolves its
  // terminal usage receipt from an abort listener, and that already-triggered result still wins.
  return await runAbortable(() => work, signal, 'execution aborted')
}

export function downRecord(
  reason: string,
  infra: boolean | undefined,
  trace: WorkerTraceEvidence,
  metered?: Spend,
  providerModel?: ProviderModelExecutionEvidence,
  outRef?: string,
  harnessTranscript?: HarnessTranscriptEvidence,
): Extract<PreSeqSettled, { kind: 'down' }> {
  return {
    kind: 'down',
    reason,
    // Absent when unattributable; the record must not carry a boolean it cannot stand behind.
    ...(infra === undefined ? {} : { infra }),
    trace,
    ...(harnessTranscript ? { harnessTranscript } : {}),
    ...(providerModel ? { providerModel } : {}),
    ...(metered ? { metered } : {}),
    ...(outRef === undefined ? {} : { outRef }),
  }
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name: unknown }).name === 'AbortError'
  )
}

/** External-boundary failures (network/FS/subprocess) are infra — excluded from the merge
 *  `n` and the equal-k assertion. A `ValidationError` from a built-in executor wraps a
 *  config/transport failure, so it counts as infra, and so does a box the platform could not
 *  finish provisioning anywhere in the chain: a driver child's give-up wraps it
 *  (real-work-benchmark-20261202c:s1 settled `infra: false`). Other throws are a real bad result. */
function isInfraError(err: unknown): boolean {
  return err instanceof ValidationError || causeChain(err).some(isPartialProvision)
}
