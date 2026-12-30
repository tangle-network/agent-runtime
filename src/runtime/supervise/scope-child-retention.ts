import { contentAddress, contentAddressInSlices } from '../../durable/content-address'
import { ValidationError } from '../../errors'
import { notifyRuntimeHookEvent } from '../../runtime-hooks'
import { persistHarnessTranscript } from '../harness-transcript'
import type { RetainedRunEnvironmentAdmission } from '../retained-run-types'
import { budgetUsd, chargedTokens, usdLimitHolds } from '../util'
import { runAbortable } from './abortable'
import { errMessage } from './error-message'
import { notifyExecutionAdmitted } from './executor-observation'
import { executorFailureReason } from './executor-outcome'
import { recordHarnessTranscriptEvidence } from './harness-transcript-evidence'
import {
  executorEvidenceWriter,
  leafContinuationExecutionId,
  type RetainedChildRecovery,
  type RetainedExecutorContext,
  WorkerHandInUnavailableError,
} from './retained-executor'
import { DEFAULT_BUDGET_STOP_HOLD_MS } from './scope-capabilities'
import { childNode } from './scope-child-start'
import type { ChildAdmission, LiveChild, ScopeArgs } from './scope-contract'
import { detachedSnapshot } from './snapshot'
import { assertValidSpend } from './spend-validation'
import { binaryTextStore } from './stored-binary-text'
import type { TraceRootWriter } from './trace-root'
import type { Budget, NodeExecutionIdentity, NodeId, SpawnOpts, Spend } from './types'

/** Own the retained child invocation and its durable writes. */
export function createChildRetention({
  args,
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
}: {
  args: ScopeArgs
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
}) {
  const retainedWrites = new Set<Promise<void>>()
  let retainedWritesClosed = false
  const retainedWrite = (write: () => Promise<void>): Promise<void> => {
    controller.signal.throwIfAborted()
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
  let pauseSeq = 0
  const onAdmission: RetainedExecutorContext['onAdmission'] = (admission) =>
    retainedWrite(async () => {
      controller.signal.throwIfAborted()
      const existing = admissions.find((record) => record.phase === admission.phase)
      if (existing) {
        if (contentAddress(existing) !== contentAddress(admission)) {
          throw new ValidationError('scope retained admission conflicts with its committed phase')
        }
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
      controller.signal.throwIfAborted()
    })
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
        seq: ordinal,
        at: new Date(now()).toISOString(),
      })
      readLive().acceptedResult = detachedSnapshot(
        { ...result, outRef },
        'accepted retained child result',
      )
      readLive().recoveryPending = false
      readLive().readPendingSpend = undefined
    })
  const onPause: NonNullable<RetainedExecutorContext['onPause']> = (pause) =>
    retainedWrite(async () => {
      await args.journal.appendEvent(args.root, {
        kind: 'paused',
        id,
        ...pause,
        seq: pauseSeq++,
        at: new Date(now()).toISOString(),
      })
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
  const writeEvidence = executorEvidenceWriter({
    journal: args.journal,
    blobs: args.blobs,
    rootId: args.root,
    nodeId: id,
    nextSequence: () => ordinal,
    now,
    traceRoots,
  })
  const retainedContext = (
    continuing:
      | {
          executionId: string
          priorSession: RetainedRunEnvironmentAdmission
          priorSpent?: Spend
          handIn?: RetainedExecutorContext['handIn']
        }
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
          ...(continuing.handIn ? { handIn: continuing.handIn } : {}),
          ...(continuing.priorSpent === undefined ? {} : { priorSpent: continuing.priorSpent }),
        }),
    admissions,
    // The scope builds this context before grant, when a queued child's cutoff is still unset.
    get deadlineMs() {
      return admission.deadlineAtMs
    },
    ...(holdOnSettle === undefined ? {} : { holdOnSettle }),
    ...(markRecoveryReady && continuing === undefined ? { onReady: markRecoveryReady } : {}),
    onAdmission,
    onResult,
    onHandInReady: (park) => {
      const live = readLive()
      live.parkHandIn = park
      return async (signal) => {
        const parking = live.parking
        if (parking)
          await runAbortable(() => parking, signal, 'waiting for the hand-in was cancelled')
        const handIn = live.held?.continuation.handIn
        if (!handIn)
          throw new WorkerHandInUnavailableError('the original stopped hand-in is unavailable')
        await handIn.check(signal)
      }
    },
    onPendingSpend: (read) => {
      readLive().readPendingSpend = read
    },
    onEvidence: async (out, purpose) => {
      try {
        await writeEvidence(out, purpose)
      } catch (error) {
        // The settled result stands without its hand-in record, so only an observer can be told.
        if (purpose !== undefined)
          notifyRuntimeHookEvent(args.hooks, {
            id: `${id}:${purpose}:unsaved`,
            runId: args.root,
            target: 'agent.record',
            phase: 'error',
            timestamp: now(),
            parentId: args.parentId,
            payload: { childId: id, record: purpose, error: errMessage(error) },
          })
        throw error
      }
    },
    storeBinaryText: binaryTextStore(args.blobs),
    ...(args.blobs.openList === undefined ? {} : { openList: () => args.blobs.openList!() }),
    onHarnessTranscript: async (task, capture, result, trace) => {
      // A settled invocation has already committed its result; a failed one may have none.
      // Capture remains legal after abort and finishes before a continuation journals its input.
      const harnessTranscript = await persistHarnessTranscript(capture, args.blobs)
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
      if (harnessTranscript.status === 'unavailable' && capture.status !== 'unavailable')
        throw new ValidationError('provider transcript capture could not be persisted')
      readLive().transcriptEvidenceRecorded = true
    },
    onPause,
    continueInvocation: async (nextTask) => {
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
      await retainedWrite(async () => {
        await args.blobs.put(taskRef, snapshot)
        controller.signal.throwIfAborted()
        await args.journal.appendEvent(args.root, {
          kind: 'execution-input',
          id,
          taskRef,
          seq: nextSeq,
          at: new Date(now()).toISOString(),
        })
      })
      inputSeq = nextSeq
      live.executionTask = snapshot
      live.transcriptEvidenceRecorded = false
      admissions = []
      // The committed result belongs to the invocation this one continues. A cancellation
      // from here on leaves this invocation pending, not that result accepted.
      const priorSpent = live.acceptedResult.spent
      live.acceptedResult = undefined
      return retainedContext({
        executionId: leafContinuationExecutionId(id, nextSeq),
        priorSession: environment,
        priorSpent,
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
