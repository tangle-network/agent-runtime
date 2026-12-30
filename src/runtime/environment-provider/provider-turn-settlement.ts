import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import { retainedSessionReplaced } from '../retained-run-binding'
import type { SandboxOutcomeCarrier } from '../sandbox-outcome'
import { CheckUnavailableError } from '../supervise/completion-gate'
import { errMessage, errorText } from '../supervise/error-message'
import { contentRef, turnFailureOf } from '../supervise/executor-outcome'
import { type HandInEvidence, RetainedExecutionPendingError } from '../supervise/retained-executor'
import { subscriptionUsageLimitSignal } from '../supervise/seat-chain'
import type { ExecutorResult, UsageEvent } from '../supervise/types'
import { unavailableSignalOfFailure } from '../supervise/upstream-unavailable'
import { budgetUsd, budgetUsdKnown } from '../util'
import { destroyExecutorEnvironment } from './provider-environment-teardown'
import {
  failedTurnOutcome,
  jsonResultFromEvents,
  resultFromEvents,
} from './provider-event-projection'
import type { ProviderLeafOut } from './provider-executor-admission'
import { isFormatCorrection } from './provider-format-correction'
import {
  captureProviderHarnessTranscript,
  persistProviderHarnessTranscript,
} from './provider-harness-transcript'
import type { ProviderInvocationEnd, StreamProviderExecutorArgs } from './provider-invocation'
import { environmentAsSandboxInstance } from './provider-sandbox-adapter'
import type { ProviderTurnObserver } from './provider-turn-observer'
import type { ProviderUsageAccount } from './provider-usage-account'
import { ValidationError } from './provider-validation-error'
import { handInFilePaths, parkReviewSandbox } from './review-sandbox'

/** An absolute time still ahead: ISO with a zone. An unzoned time is never a deadline. */
const futureInstant = (value: unknown): value is string =>
  typeof value === 'string' &&
  /(?:Z|[+-]\d\d:?\d\d)$/iu.test(value) &&
  Date.parse(value) > Date.now()

/** What the settled turn left behind and what the teardown must still decide about. */
export class ProviderTurnSettlement {
  /** The artifact this turn settled with. Its presence separates "the work finished and the
   *  resource would not release" from "the work never finished". */
  private settled: ExecutorResult<unknown> | undefined
  private commitStarted = false
  private formatError: string | undefined
  /** The body's own failure, held so a throwing teardown `finally` cannot mask it. */
  private failure: unknown
  private failed = false
  /** Set when capacity or an ended transport request permits continuation in this environment. */
  private unavailable: ProviderInvocationEnd['unavailable']
  // A deadline or cancellation stops the harness once, before any session capture reads it.
  private harnessStop: Promise<void> | undefined

  constructor(
    private readonly args: StreamProviderExecutorArgs,
    private readonly environment: AgentEnvironment,
    private readonly retained: boolean,
    private readonly observer: ProviderTurnObserver,
    private readonly usage: ProviderUsageAccount,
    private readonly started: number,
  ) {}

  /** Rethrow the turn's failure, or report how the invocation ended. */
  end(): ProviderInvocationEnd {
    if (this.failed) throw this.failure
    return {
      ...(this.unavailable === undefined ? {} : { unavailable: this.unavailable }),
      ...(this.formatError === undefined ? {} : { formatError: this.formatError }),
      ...(this.settled === undefined ? {} : { spent: this.settled.spent }),
      madeProgress: this.usage.madeProgress,
      durationMs: Date.now() - this.started,
    }
  }

  private stopEndedHarness(): Promise<void> {
    const { signal } = this.args
    if (this.settled !== undefined || !signal.aborted) return Promise.resolve()
    this.harnessStop ??= this.args.scope.nativeControl.stopEndedHarness(signal)
    return this.harnessStop
  }

  /** Read the provider transcript while its environment is still available. */
  private async readLiveTranscript(): Promise<void> {
    const { args } = this
    args.scope.state.harnessTranscript = await captureProviderHarnessTranscript(
      args.scope,
      this.environment,
      args.signal,
    )
  }

  /** Commit the consumed turn, validator verdict and measured spend. */
  async *settle(): AsyncGenerator<UsageEvent> {
    const { args, usage } = this
    const file = args.scope.state.fileOutput
    await file?.settled()
    const outcome = this.observer.failures.finish()
    yield* usage.settleTurn({
      failed: outcome?.status === 'failed' || this.observer.failures.answerCut(),
      capacityRefused: outcome?.failure?.kind === 'capacity',
    })
    yield* usage.settleUnpricedWork()
    if ((args.options.requireTerminalEvent ?? true) && !this.observer.terminal) {
      throw new ValidationError(
        `providerAsExecutor(${args.provider.name}): stream ended without a terminal result/done/status event`,
      )
    }
    // Continuations share one iteration; recovery restores it from the prior committed spend.
    if (args.carried === undefined) yield { kind: 'iteration' }
    await this.readLiveTranscript()
    const result: ProviderLeafOut & SandboxOutcomeCarrier = {
      ...resultFromEvents(this.observer.archive.events(), this.observer.text),
      ...(this.observer.archive.superseded > 0
        ? { supersededPartUpdates: this.observer.archive.superseded }
        : {}),
      ...(outcome ? { outcome } : {}),
    }
    const executionSpent = usage.spend(this.started)
    // Scored HERE, before teardown: a validator that reads a file or runs a command needs the
    // environment alive. Every other supervised hook fires after teardown.
    const verdict = await args.options.validator?.validate(result, {
      iteration: 0,
      ...(args.node === undefined ? {} : { node: args.node }),
      box: environmentAsSandboxInstance(this.environment, {
        profile: args.profile,
        requireTerminalEvent: args.options.requireTerminalEvent ?? true,
      }),
      signal: args.signal,
    })
    const settledResult = result
    const jsonOutput = args.options.outputFormat === 'json'
    if (jsonOutput || file) await args.retention?.onEvidence?.(settledResult)
    if (file && !file.accepted)
      throw new CheckUnavailableError(
        'file output has no independently accepted submission; candidate custody remains held',
      )
    const output = file?.accepted
      ? { out: file.accepted }
      : jsonOutput && outcome?.status !== 'failed'
        ? jsonResultFromEvents(
            result.events,
            args.profile.outputSchema === undefined
              ? args.profile.outputText
                ? 'text'
                : undefined
              : {
                  schema: args.profile.outputSchema,
                  run: args.scope.state.retained?.controlRef,
                },
            isFormatCorrection(args.task),
          )
        : { out: settledResult }
    const nativeFailure = failedTurnOutcome(outcome)
    const settled: ExecutorResult<unknown> = {
      ...(jsonOutput ? { outputFormat: 'json' } : {}),
      ...(nativeFailure ? { outcome: nativeFailure } : {}),
      ...output,
      outRef: contentRef(`provider:${args.provider.name}`, output.out),
      ...(verdict ? { verdict } : {}),
      spent: executionSpent,
    }
    if (args.mayContinue && this.retained && nativeFailure) {
      const transport =
        nativeFailure.failure === undefined
          ? nativeFailure.errorCode
          : nativeFailure.failure.kind === 'infra'
            ? nativeFailure.failure.code
            : undefined
      // A seat's usage limit reads as the driver reads it (Codex's typographic text included).
      const signal =
        subscriptionUsageLimitSignal({
          error: nativeFailure.error ?? '',
          ...((nativeFailure.failure?.code ?? nativeFailure.errorCode)
            ? { errorCode: nativeFailure.failure?.code ?? nativeFailure.errorCode }
            : {}),
        }) ??
        unavailableSignalOfFailure({
          ...nativeFailure,
          error: nativeFailure.error ?? '',
        }) ??
        (transport === 'TRANSPORT_LOST' ? transport : undefined)
      // The producer's absolute, future reset: the typed failure's, else a legacy outcome's
      // top-level one, folded into the failure so the continuation reads it.
      const resetAt = [nativeFailure.failure?.resetAt, nativeFailure.resetAt].find(futureInstant)
      const failure =
        nativeFailure.failure && resetAt !== undefined
          ? { ...nativeFailure.failure, resetAt }
          : nativeFailure.failure
      // A typed failure's positive retryAfterMs is the producer's relative advice, which the
      // continuation honors as it does a reset (reportedResetAt).
      const timed = resetAt !== undefined || (failure?.retryAfterMs ?? 0) > 0
      // A seat's usage limit with no reset has nothing to continue toward, and a leaf has no seat
      // service to ask: the refused turn is the outcome, and the environment is released as
      // authored instead of kept for a continuation that never runs blind (lead 660).
      if (signal !== undefined && !(signal === 'subscription-usage-limit' && !timed))
        this.unavailable = {
          signal,
          cause: errorText(nativeFailure.error ?? ''),
          ...(failure ? { failure } : {}),
          ...(resetAt === undefined ? {} : { resetAt }),
        }
    }
    const controls = args.scope.state.retained?.capabilities.retainedControl
    const maxUsd = args.node?.maxUsd
    if (
      settled.outcome?.failure?.code === 'invalid-final-json' &&
      this.retained &&
      args.retention?.continueInvocation &&
      !isFormatCorrection(args.task) &&
      controls?.toolChoiceNone &&
      !args.retention.holdOnSettle?.(executionSpent) &&
      (maxUsd === undefined ||
        (budgetUsdKnown(executionSpent) && budgetUsd(executionSpent) < maxUsd))
    ) {
      this.formatError = settled.outcome.error ?? 'Invalid final assistant JSON'
    }
    await this.commit(settled)
  }

  /** Commit the result durably once; its transcript persists after it. A persistence throw
   *  reaches `fail`, which reports the committed turn as pending and keeps the source. */
  private async commit(settled: ExecutorResult<unknown>): Promise<void> {
    const { args } = this
    this.commitStarted = true
    if (this.retained) {
      await args.retention?.onResult(settled)
      args.scope.state.artifact = settled
    }
    args.scope.state.fileOutput?.resultCommitted()
    this.settled = settled
    if (this.retained)
      await persistProviderHarnessTranscript(args.scope, args.task, settled, args.retention)
    args.scope.state.pending = false
    args.scope.state.artifact = settled
  }

  /** Record the turn's failure, then capture what evidence its environment still holds. */
  async *fail(cause: unknown): AsyncGenerator<UsageEvent> {
    let error = cause
    const { args } = this
    const file = args.scope.state.fileOutput
    await file?.settled()
    // A retained-stop may close the native stream while submit_result's server-side transaction
    // commits. Preserve that native failure; only the independent submission check accepts work.
    if (file?.accepted && !this.commitStarted) {
      yield* this.usage.settleTurn()
      await this.readLiveTranscript()
      const settled: ExecutorResult<unknown> = {
        out: file.accepted,
        outRef: contentRef(`provider:${args.provider.name}`, file.accepted),
        outcome: { success: false, error: errorText(error) },
        spent: this.usage.spend(this.started),
      }
      await args.retention?.onEvidence?.({
        nativeFailure: errorText(error),
        invocationId: args.executionId,
      })
      try {
        await this.commit(settled)
        return
      } catch (persistence) {
        // As from settle(): the committed turn stays pending and its source is kept.
        error = persistence
      }
    }
    // A limit or transport stop may omit the terminal aggregate: credit completed native receipts.
    // A cancelled child has stopped consuming this stream. Keep its ledger open through
    // the existing stop and teardown so a late cumulative receipt still sees the prefix.
    if (!(this.retained && this.args.signal.aborted && this.args.retention?.onPendingSpend))
      yield* this.usage.settleTurn({
        failed: true,
        capacityRefused: turnFailureOf(error)?.kind === 'capacity',
      })
    this.failure =
      this.retained && !retainedSessionReplaced(error)
        ? new RetainedExecutionPendingError(error)
        : error
    this.failed = true
    await this.stopEndedHarness()
    await this.readLiveTranscript()
    if (this.retained) {
      try {
        await persistProviderHarnessTranscript(
          this.args.scope,
          this.args.task,
          this.settled,
          this.args.retention,
        )
      } catch (error) {
        // Persistence debt keeps the source alive; it cannot replace the turn's own failure.
        if (this.failure instanceof Error && this.failure.cause === undefined)
          this.failure.cause = error
      }
    }
  }

  /** Stop the harness when required, then settle its environment's custody. */
  async release(): Promise<void> {
    const { args } = this
    await args.scope.state.fileOutput?.settled()
    await this.stopEndedHarness()
    // A keyed turn that ended over budget keeps its environment for a re-spawn with more budget.
    const held =
      this.retained &&
      this.settled !== undefined &&
      !this.failed &&
      this.unavailable === undefined &&
      this.formatError === undefined &&
      args.retention?.preserveEnvironment !== true &&
      args.retention?.holdOnSettle?.(this.settled.spent) === true
    // An internal JSON correction or capacity retry uses another invocation context. The
    // outer leaf still owns its review contract when that later invocation hands in.
    const review = args.scope.retention
    const reviewSandbox = review?.reviewSandbox
    const deferPark = review?.onHandInReady
    const previous = args.scope.state.retained?.controlRef
    const returnable =
      !!review?.onReviewable &&
      args.scope.state.retained?.capabilities.retainedControl?.previousRun === true
    const paths = reviewSandbox ? handInFilePaths(args.options.defaults?.retain?.paths) : []
    const reviewable =
      !held &&
      reviewSandbox &&
      deferPark &&
      previous &&
      this.retained &&
      this.settled &&
      !this.failed &&
      !this.unavailable &&
      !this.formatError &&
      !args.signal.aborted &&
      !args.scope.state.sourcePreservationRequired &&
      (returnable || paths.length > 0) &&
      this.settled.outcome?.success !== false &&
      args.retention?.preserveEnvironment !== true
    if (reviewable) {
      // A command judgement still needs the live box. Scope parks it after its last read,
      // or destroys it on an aborted or failed settlement before that point.
      const check = deferPark(async () => {
        // The result and judgement already exist, so no diagnostic below revokes either, even one
        // that cannot be persisted.
        const record = async (out: unknown, purpose: HandInEvidence) => {
          await args.retention?.onEvidence?.(out, purpose).catch(() => undefined)
        }
        let filesDecided = paths.length === 0
        const unpublished = async (cause: unknown) => {
          if (filesDecided) return
          filesDecided = true
          await record(
            { kind: 'hand-in-files-unpublished', reason: errMessage(cause) },
            'hand-in-files-unpublished',
          )
        }
        try {
          const handIn = await parkReviewSandbox(
            reviewSandbox,
            this.environment,
            previous,
            paths,
            async (publication) => {
              filesDecided = true
              await record(
                { kind: 'worker-hand-in-files', version: 1, controlRef: previous, publication },
                'hand-in-files',
              )
            },
            unpublished,
          )
          if (returnable) {
            args.scope.state.handIn = handIn
            args.scope.state.holdingForContinuation = true
          }
        } catch (error) {
          await unpublished(error)
          await record(
            { kind: 'hand-in-unavailable', reason: errMessage(error) },
            'hand-in-unavailable',
          )
        }
      })
      if (returnable) review?.onReviewable?.(previous, check)
    }
    if (held) args.scope.state.holdingForContinuation = true
    if (
      (!this.retained || (this.settled !== undefined && !this.failed)) &&
      !(this.retained && args.retention?.preserveEnvironment) &&
      // A refused turn keeps its environment: the executor continues in it.
      !((this.unavailable !== undefined || this.formatError !== undefined) && !this.failed) &&
      !reviewable &&
      !args.scope.state.holdingForContinuation &&
      (args.options.destroyOnSettle ?? true)
    ) {
      const cleanup = await destroyExecutorEnvironment(this.args.scope)
      if (cleanup.destroyed) return
      const error = new Error(cleanup.detail ?? 'provider environment teardown was not confirmed')
      // ONCE THE TURN HAS SETTLED, TEARDOWN CANNOT CHANGE THE OUTCOME: a second DELETE answered 409,
      // the rejection escaped this `finally`, and a completed run was reported as a failure. The
      // resource fact is recorded beside the result; the result stands.
      if (this.settled !== undefined) {
        this.args.scope.state.artifact = {
          ...this.settled,
          teardown: { failed: true, error: error.message, at: new Date().toISOString() },
        }
      } else if (!this.failed) {
        // Nothing settled and the body did not fail: the teardown failure IS the outcome, so a
        // create-then-leak path still fails loudly.
        this.failure = error
        this.failed = true
      } else if (this.failure instanceof Error) {
        // The body already failed: its error stays the cause; the teardown failure rides as `cause`.
        Object.assign(this.failure, { cause: this.failure.cause ?? error })
      }
    }
  }
}
