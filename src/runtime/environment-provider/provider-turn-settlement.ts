import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import { retainedSessionReplaced } from '../retained-run-binding'
import type { SandboxOutcomeCarrier } from '../sandbox-outcome'
import { CheckUnavailableError } from '../supervise/completion-gate'
import { errorText } from '../supervise/error-message'
import { contentRef, turnFailureOf } from '../supervise/executor-outcome'
import {
  RetainedExecutionPendingError,
  TranscriptNotSavedError,
} from '../supervise/retained-executor'
import { subscriptionUsageLimitSignal } from '../supervise/seat-chain'
import type { ExecutorResult, UsageEvent } from '../supervise/types'
import { unaffordableSignal, unavailableSignalOfFailure } from '../supervise/upstream-unavailable'
import { budgetUsd, usdLimitHolds } from '../util'
import { computerOf } from './kept-computer'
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
  holdsUnsavedWholeTranscript,
  persistProviderHarnessTranscript,
} from './provider-harness-transcript'
import type { ProviderInvocationEnd, StreamProviderExecutorArgs } from './provider-invocation'
import { environmentAsSandboxInstance } from './provider-sandbox-adapter'
import type { ProviderTurnObserver } from './provider-turn-observer'
import type { ProviderUsageAccount } from './provider-usage-account'
import { ValidationError } from './provider-validation-error'

/** An absolute time still ahead: ISO with a zone. An unzoned time is never a deadline. */
const futureInstant = (value: unknown): value is string =>
  typeof value === 'string' &&
  /(?:Z|[+-]\d\d:?\d\d)$/iu.test(value) &&
  Date.parse(value) > Date.now()

/** A turn whose model went silent, in the terms of a lost connection: the same session goes on. */
const silentOutcome = (
  error: string,
): NonNullable<ReturnType<ProviderTurnObserver['failures']['finish']>> => ({
  success: false,
  status: 'failed',
  error,
  errorCode: 'TRANSPORT_LOST',
  failure: { kind: 'infra', code: 'TRANSPORT_LOST' },
})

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
    const native = this.observer.failures.finish()
    // Work that finished while the stop was on its way stands, and so does a failure with a cause.
    const cut =
      native?.failure === undefined && !this.observer.failures.succeeded()
        ? await this.observer.silence.settled()
        : undefined
    const outcome = cut === undefined ? native : silentOutcome(cut)
    yield* usage.settleTurn({
      failed: outcome?.status === 'failed' || this.observer.failures.answerCut(),
      capacityRefused: outcome?.failure?.kind === 'capacity',
    })
    yield* usage.settleUnpricedWork()
    if (
      (args.options.requireTerminalEvent ?? true) &&
      !this.observer.terminal &&
      cut === undefined
    ) {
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
    const nativeFailure = failedTurnOutcome(outcome)
    // What the payer cannot afford, by the codes a lead reads.
    const money =
      nativeFailure && unaffordableSignal({ ...nativeFailure, message: nativeFailure.error })
    // A model that sent something was billed before the refusal, also when no receipt came. What a
    // recovered turn sent to an earlier process is not known here.
    if (money !== undefined && !this.observer.silence.ran && !args.recovering)
      usage.refusedForMoney()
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
        money ??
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
          ...(money === undefined ? {} : { money: true }),
          ...(failure ? { failure } : {}),
          ...(resetAt === undefined ? {} : { resetAt }),
          ...(cut === undefined ? {} : { silent: { worked: this.observer.silence.worked } }),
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
        (usdLimitHolds(executionSpent) && budgetUsd(executionSpent) < maxUsd))
    ) {
      this.formatError = settled.outcome.error ?? 'Invalid final assistant JSON'
    }
    await this.commit(settled)
  }

  /** Commit the result durably once; its transcript persists after it. A transcript that could not
   *  be saved keeps the source, and the turn is finished. Any other persistence throw reaches
   *  `fail`, which reports the committed turn as pending. */
  private async commit(settled: ExecutorResult<unknown>): Promise<void> {
    const { args } = this
    this.commitStarted = true
    if (this.retained) {
      await args.retention?.onResult(settled)
      args.scope.state.artifact = settled
    }
    args.scope.state.fileOutput?.resultCommitted()
    this.settled = settled
    if (this.retained) {
      try {
        await persistProviderHarnessTranscript(args.scope, args.task, settled, args.retention)
      } catch (error) {
        if (!(error instanceof TranscriptNotSavedError)) throw error
      }
    }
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
      yield* this.usage.settleUnpricedWork()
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
    // This turn's own whole copy, read before its commit, is saved again below.
    if (!(this.commitStarted && holdsUnsavedWholeTranscript(args.scope)))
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

  /** A keyed turn that ended over budget keeps its environment for a re-spawn with more budget, and
   *  a finished one for its return. */
  private held(): boolean {
    const { retention } = this.args
    return (
      this.retained &&
      this.settled !== undefined &&
      !this.failed &&
      this.unavailable === undefined &&
      this.formatError === undefined &&
      retention?.preserveEnvironment !== true &&
      (retention?.holdOnSettle?.(this.settled.spent) === true || this.returnable())
    )
  }

  private returnable(): boolean {
    const { retention, scope } = this.args
    return (
      retention?.holdForReturn?.() === true &&
      this.settled?.outcome === undefined &&
      !scope.state.sourcePreservationRequired &&
      computerOf(scope, this.environment)?.state === 'awake'
    )
  }

  private destroys(held: boolean): boolean {
    const { args } = this
    return (
      (!this.retained || (this.settled !== undefined && !this.failed)) &&
      !(this.retained && args.retention?.preserveEnvironment) &&
      // A refused turn keeps its environment: the executor continues in it.
      !((this.unavailable !== undefined || this.formatError !== undefined) && !this.failed) &&
      !held &&
      (args.options.destroyOnSettle ?? true)
    )
  }

  /** A release that destroys frees the place a hire waits for, and that hire reads the dollar limit
   *  at once. So the stream says before it that this turn's cost is unknown. */
  *reportUnknownCost(): Iterable<UsageEvent> {
    if (this.destroys(this.held())) yield* this.usage.reportUnknownCost(this.started)
  }

  /** Stop the harness when required, then settle its environment's custody. */
  async release(): Promise<void> {
    const { args } = this
    await args.scope.state.fileOutput?.settled()
    await this.stopEndedHarness()
    const held = this.held()
    if (held) {
      const { retention, scope } = args
      scope.state.holdingForContinuation = true
      scope.state.heldModel = retention?.modelChanges?.at(-1) ?? retention?.modelSelection
    }
    if (this.destroys(held)) {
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
