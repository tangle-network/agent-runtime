/**
 *
 * The completion-oracle: **settled ⟺ DELIVERED.**
 *
 * Foreman's one hard lesson (0/18 self-improvement deliverables) — "done" must mean a check
 * PASSED, not the agent's say-so. `gateOnDeliverable` wraps an `Executor` so its settlement
 * is `valid` ONLY when the deliverable check passes. The child still RUNS and settles (its
 * spend is conserved into the pool either way), but a child that ran WITHOUT delivering
 * settles `valid:false` — so a keep-best driver never counts it as done, and a gate never
 * inflates with self-judged wins.
 *
 * Dual-purpose by construction:
 *  - product: the agent fleet only advances on real, checked deliverables.
 *  - proof: the gate's `valid` is the honest settle — equal-k comparisons can't be gamed by an
 *    arm that "ran" without producing the artifact.
 *
 * The check is a DEPLOYABLE oracle — a test command, a state verifier, the commit0 judge —
 * read off the child's output, never the model judging itself. A throwing check is
 * fail-closed (not delivered), never a crash.
 *
 * @experimental
 */

import type { AgentProfile } from '@tangle-network/agent-interface'
import { isAsyncIterable } from '../util'
import { checkVerdictOf } from './continuation'
import { teardownSurfaces } from './deadline'
import { inheritRuntimeOwnedExecutorAttestation } from './materialization'
import {
  changedRetention,
  type RetainedExecutorContext,
  retainedExecutorContext,
  retainedExecutorSeamKey,
} from './retained-executor'
import { detachedSnapshot } from './snapshot'
import type {
  DefaultVerdict,
  Executor,
  ExecutorAccounting,
  ExecutorFactory,
  ExecutorNodeContext,
  ExecutorResult,
  UsageEvent,
} from './types'

/** Kernel-owned leaf identity; never reconstructed from the worker's submitted output. */
export interface CompletionCheckContext {
  readonly profile: AgentProfile
  readonly node: ExecutorNodeContext | undefined
  readonly originalVerdict: DefaultVerdict | undefined
  readonly signal: AbortSignal
}

/**
 * The deployable completion oracle passed to {@link gateOnDeliverable}: a `check` that
 * decides DELIVERED (settles `valid` ⟺ it passes) plus an optional `describe` of what the spawn
 * was supposed to produce. The check reads the child's output — never the model judging itself.
 *
 * The same check decides a manager's `submit_result`, runs when a manager's turn ends without an
 * accepted result, and supplies the verdict the continuation note reports (`src/runtime/supervise/continuation.ts`).
 */
export interface DeliverableSpec<Out = unknown> {
  /** The deployable check that decides DELIVERED. Return a `CheckVerdict` to report the items it
   *  read and one `FAIL <item> <where>: <reason>` line per failed item; `true` or a passing verdict
   *  delivers. Throw `CheckUnavailableError` (or anything) when the check could not run: that is
   *  never a verdict on the result. Only gateFactoryOnDeliverable supplies the trusted leaf
   *  context; direct checks and graph finalizers receive none. */
  check: (
    out: Out,
    context?: CompletionCheckContext,
  ) => boolean | CheckVerdict | Promise<boolean | CheckVerdict>
  /** What the spawn was supposed to produce — surfaced in traces/reports. */
  describe?: string
  /** Only an accepted submit_result from this manager satisfies its assignment. The manager
   *  can submit a child's output after reviewing it. Its workers keep their own checks. */
  requireSubmission?: boolean
  /** Judge the run's current state with no submitted result. Runtime calls it when a manager's
   *  turn ends and no result reached the check during that turn. Omit for a check that reads only
   *  the submitted value. */
  checkState?: () => boolean | CheckVerdict | Promise<boolean | CheckVerdict>
  /** `verbatim` (the default) returns the check's FAIL lines to the manager; `pass-only` tells it
   *  only that the check failed and how many times it has read the check, for a check whose tests
   *  must stay hidden. */
  feedback?: 'verbatim' | 'pass-only'
  /** True when the score comes from sealed cases the manager never sees. Stated in the note. */
  sealed?: boolean
}

/**
 * Wrap an `Executor` so its settlement `valid` reflects the deliverable check, not the
 * inner verdict. Handles both `execute` shapes (one-shot `Promise<ExecutorResult>` and
 * streaming `AsyncIterable<UsageEvent>` + `resultArtifact()`); the check runs once the inner
 * executor has produced its output. The inner `score` is preserved; only `valid` is gated.
 */
export function gateOnDeliverable<Out>(
  inner: Executor<Out>,
  deliverable: DeliverableSpec<Out>,
): Executor<Out> {
  return wrapCompletionGate(inner, (result) => checkDeliverable(deliverable, result))
}

/** Build a worker with the same check on durable acceptance and normal completion. @internal */
export function gateFactoryOnDeliverable(
  factory: ExecutorFactory<unknown>,
  deliverable: DeliverableSpec,
): ExecutorFactory<unknown> {
  return (spec, ctx) => {
    const profile = detachedSnapshot(spec.profile, 'completion check profile')
    const node =
      ctx.node === undefined ? undefined : detachedSnapshot(ctx.node, 'completion check node')
    const retention = retainedExecutorContext(ctx)
    // One invocation's exact artifact reaches both onResult and resultArtifact. A new native
    // invocation has a new artifact even when its output is identical, so it is checked again.
    const verdicts = new WeakMap<ExecutorResult<unknown>, Promise<DefaultVerdict>>()
    const check = (result: ExecutorResult<unknown>): Promise<DefaultVerdict> => {
      let verdict = verdicts.get(result)
      if (verdict === undefined) {
        verdict = checkDeliverable(
          deliverable,
          result,
          Object.freeze({
            profile,
            node,
            signal: ctx.signal,
            originalVerdict:
              result.verdict === undefined
                ? undefined
                : detachedSnapshot(result.verdict, 'completion check original verdict'),
          }),
        )
        verdicts.set(result, verdict)
      }
      return verdict
    }
    if (retention === undefined) return wrapCompletionGate(factory(spec, ctx), check)
    const processing: { current?: ResultProcessing } = {}
    const checkedRetention = (source: RetainedExecutorContext): RetainedExecutorContext =>
      changedRetention(source, {
        onResult: async (result) => {
          const commit = async () => source.onResult({ ...result, verdict: await check(result) })
          return processing.current ? processing.current.apply(result, commit) : commit()
        },
        ...(source.continueInvocation === undefined
          ? {}
          : {
              continueInvocation: async (task, selection) => {
                processing.current?.continueInvocation()
                return checkedRetention(await source.continueInvocation!(task, selection))
              },
            }),
      })
    const inner = factory(spec, {
      ...ctx,
      seams: { ...ctx.seams, [retainedExecutorSeamKey]: checkedRetention(retention) },
    })
    return wrapCompletionGate(inner, check, processing)
  }
}

async function checkDeliverable<Out>(
  deliverable: DeliverableSpec<Out>,
  result: ExecutorResult<Out>,
  context?: CompletionCheckContext,
): Promise<DefaultVerdict> {
  let delivered: boolean
  try {
    delivered = checkVerdictOf(await deliverable.check(result.out, context)).pass
  } catch {
    delivered = false // A check that could not run never establishes delivery.
  }
  return { valid: delivered, score: result.verdict?.score ?? (delivered ? 1 : 0) }
}

/** A confirmed result can outlive downstream processing. Keep the accounting split available
 * while the scope can settle on abort or on a callback failure. On ordinary success the scope
 * consumes the returned artifact (and, for a stream, its folded usage events) as before. */
class ResultProcessing {
  private receipt?: { accounting: ExecutorAccounting; processing: boolean }

  get held(): ExecutorAccounting | undefined {
    return this.receipt?.processing || this.signal.aborted ? this.receipt?.accounting : undefined
  }

  constructor(
    private readonly inner: Pick<Executor<unknown>, 'accounting'>,
    private readonly signal: AbortSignal,
  ) {}

  async apply<T>(result: ExecutorResult<unknown>, process: () => T | Promise<T>): Promise<T> {
    const accounting = this.inner.accounting?.() ?? {
      kind: 'leaf' as const,
      reported: result.spent,
      reservation: result.spent,
    }
    const receipt = { accounting, processing: true }
    this.receipt = receipt
    const value = await process()
    receipt.processing = false
    return value
  }

  /** A retained executor can start another native invocation under the same outer execute. */
  continueInvocation(): void {
    this.receipt = undefined
  }
}

function wrapCompletionGate<Out>(
  inner: Executor<Out>,
  check: (result: ExecutorResult<Out>) => Promise<DefaultVerdict>,
  processing: { current?: ResultProcessing } = {},
): Executor<Out> {
  let gated: DefaultVerdict | undefined

  /**
   * Ask the delivery question once, from whatever the inner executor managed to produce.
   *
   * Fail-closed on the artifact being unavailable: an executor that never produced one delivered
   * nothing, and leaving `gated` unset keeps the existing invalid-by-default reading.
   */
  const settleVerdict = async (attempt: ResultProcessing, completed: boolean): Promise<void> => {
    let art: ReturnType<Executor<Out>['resultArtifact']>
    try {
      art = inner.resultArtifact()
    } catch {
      return
    }
    const verdict = completed ? await attempt.apply(art, () => check(art)) : await check(art)
    if (processing.current === attempt) gated = verdict
  }

  const gateExecution = (
    start: () => ReturnType<Executor<Out>['execute']>,
    signal: AbortSignal,
  ): ReturnType<Executor<Out>['execute']> => {
    processing.current = new ResultProcessing(inner, signal)
    const attempt = processing.current
    gated = undefined
    const r = start()
    if (isAsyncIterable<UsageEvent>(r)) {
      // The terminal artifact may exist even when a budget or abort ends the stream.
      return (async function* () {
        let completed = false
        try {
          for await (const ev of r) yield ev
          completed = true
        } finally {
          await settleVerdict(attempt, completed)
        }
      })()
    }
    return (async () => {
      let res: ExecutorResult<Out>
      try {
        res = await r
      } catch (error) {
        await settleVerdict(attempt, false)
        throw error
      }
      const verdict = await attempt.apply(res, () => check(res))
      if (processing.current === attempt) gated = verdict
      return { ...res, verdict } satisfies ExecutorResult<Out>
    })()
  }

  const wrapped: Executor<Out> = {
    runtime: inner.runtime,
    ...(inner.budgetExempt !== undefined ? { budgetExempt: inner.budgetExempt } : {}),
    ...(inner.deliver ? { deliver: (m: unknown) => inner.deliver?.(m) } : {}),
    ...(inner.cancel ? { cancel: (request) => inner.cancel!(request) } : {}),
    ...(inner.interactive ? { interactive: () => inner.interactive!() } : {}),
    ...(inner.interactiveReady ? { interactiveReady: () => inner.interactiveReady!() } : {}),
    // Forward the OPTIONAL live-observation surfaces so a gated worker stays supervisable
    // mid-flight. The scope captures `progress`/`traceSource` at spawn and only if the executor
    // exposes them; a gate that drops them makes `observe_agent` read `recentActivity:[]` and
    // loses online detection for a running worker (it saw the tokens/turns the fold derives, but
    // none of the harness's own turn count or tool activity). `metered` is a driver-executor's
    // OWN-inference subtree total, re-homed by the parent on settle — dropping it would leak a
    // gated sub-driver's inference out of the journal. Preserve the "undefined ⟺ not implemented"
    // contract: only expose a method the inner executor actually implements.
    ...(inner.progress ? { progress: () => inner.progress?.() } : {}),
    ...(inner.traceSource ? { traceSource: () => inner.traceSource?.() } : {}),
    ...(inner.metered ? { metered: () => inner.metered?.() } : {}),
    accounting: () => inner.accounting?.() ?? processing.current?.held,
    ...(inner.resultAccepted ? { resultAccepted: () => inner.resultAccepted?.() === true } : {}),
    ...(inner.harnessTranscript ? { harnessTranscript: () => inner.harnessTranscript?.() } : {}),
    ...(inner.harnessTranscriptSettled
      ? { harnessTranscriptSettled: () => inner.harnessTranscriptSettled?.() ?? Promise.resolve() }
      : {}),
    execute: (task, signal) => gateExecution(() => inner.execute(task, signal), signal),
    ...(inner.executionEnded
      ? { executionEnded: (signal: AbortSignal) => inner.executionEnded!(signal) }
      : {}),
    ...(inner.recover
      ? {
          recover: (task: unknown, signal: AbortSignal) =>
            gateExecution(() => inner.recover!(task, signal), signal),
        }
      : {}),
    teardown: (grace) => inner.teardown(grace),
    ...teardownSurfaces(inner),
    resultArtifact() {
      const art = inner.resultArtifact()
      return { ...art, verdict: gated ?? art.verdict }
    },
  }
  return inheritRuntimeOwnedExecutorAttestation(inner, wrapped)
}

export interface ExecutorResultMapping<Out> {
  outRef: string
  out: Out
  verdict?: DefaultVerdict
}

/**
 * Transform a Runtime executor's terminal artifact without losing its private
 * profile-materialization attestation or altering its measured spend. This is
 * the composition point for deterministic post-processing and grading; callers
 * must not rebuild an Executor around a model transport merely to change `out`.
 */
export function mapExecutorResult<In, Out>(
  inner: Executor<In>,
  map: (
    result: ExecutorResult<In>,
    task: unknown,
  ) => ExecutorResultMapping<Out> | Promise<ExecutorResultMapping<Out>>,
): Executor<Out> {
  let mapped: ExecutorResult<Out> | undefined
  let current: ResultProcessing | undefined

  const settle = async (
    result: ExecutorResult<In>,
    task: unknown,
    attempt: ResultProcessing,
  ): Promise<ExecutorResult<Out>> => {
    const transformed = await attempt.apply(result, () => map(result, task))
    const { verdict: _innerVerdict, ...original } = result
    const artifact: ExecutorResult<Out> = {
      ...original,
      outRef: transformed.outRef,
      out: transformed.out,
      ...(transformed.verdict ? { verdict: transformed.verdict } : {}),
    }
    if (current === attempt) mapped = artifact
    return artifact
  }

  const mapExecution = (
    start: () => ReturnType<Executor<In>['execute']>,
    task: unknown,
    signal: AbortSignal,
  ): ReturnType<Executor<Out>['execute']> => {
    current = new ResultProcessing(inner, signal)
    const attempt = current
    mapped = undefined
    const execution = start()
    if (isAsyncIterable<UsageEvent>(execution)) {
      return (async function* () {
        for await (const event of execution) yield event
        await settle(inner.resultArtifact(), task, attempt)
      })()
    }
    return (async () => settle(await execution, task, attempt))()
  }

  const wrapped: Executor<Out> = {
    runtime: inner.runtime,
    ...(inner.budgetExempt !== undefined ? { budgetExempt: inner.budgetExempt } : {}),
    ...(inner.deliver ? { deliver: (message: unknown) => inner.deliver?.(message) } : {}),
    ...(inner.cancel ? { cancel: (request) => inner.cancel!(request) } : {}),
    ...(inner.interactive ? { interactive: () => inner.interactive!() } : {}),
    ...(inner.interactiveReady ? { interactiveReady: () => inner.interactiveReady!() } : {}),
    ...(inner.progress ? { progress: () => inner.progress?.() } : {}),
    ...(inner.traceSource ? { traceSource: () => inner.traceSource?.() } : {}),
    accounting: () => inner.accounting?.() ?? current?.held,
    ...(inner.metered ? { metered: () => inner.metered?.() } : {}),
    ...(inner.harnessTranscript ? { harnessTranscript: () => inner.harnessTranscript?.() } : {}),
    ...(inner.harnessTranscriptSettled
      ? { harnessTranscriptSettled: () => inner.harnessTranscriptSettled?.() ?? Promise.resolve() }
      : {}),
    execute: (task, signal) => mapExecution(() => inner.execute(task, signal), task, signal),
    ...(inner.executionEnded
      ? { executionEnded: (signal: AbortSignal) => inner.executionEnded!(signal) }
      : {}),
    ...(inner.recover
      ? {
          recover: (task: unknown, signal: AbortSignal) =>
            mapExecution(() => inner.recover!(task, signal), task, signal),
        }
      : {}),
    teardown: (grace) => inner.teardown(grace),
    ...teardownSurfaces(inner),
    resultArtifact() {
      if (!mapped) throw new Error('mapExecutorResult: resultArtifact() read before execute()')
      return mapped
    },
  }
  return inheritRuntimeOwnedExecutorAttestation(inner, wrapped)
}

// ── The check ────────────────────────────────────────────────────────────────────────────────────

/**
 * One reading of a completion check.
 *
 * A check program prints an agent-eval `JudgeScore`; {@link verdictFromJudgeScore} reads it into
 * this shape. A plain boolean check is a verdict with no items.
 */
export interface CheckVerdict {
  /** Whether the check accepts the result. */
  readonly pass: boolean
  /** Every item the check read, by name: 1 when it passes, lower when it does not. The
   *  `JudgeScore.dimensions` of the check program. */
  readonly items?: Readonly<Record<string, number>>
  /** The check's score. */
  readonly composite?: number
  /** The pass threshold on `composite`, when the check has one. */
  readonly threshold?: number
  /** One `FAIL <item> <where>: <reason>` line per failed item, in the check's order. */
  readonly failures?: ReadonlyArray<string>
  /** The check's prose review of the result, when it writes one. */
  readonly review?: string
}

/**
 * The check could not run: its box did not start, its judge's provider refused, its program
 * crashed. It is not a verdict on the result. Inside a run the loop pauses, as it does for an
 * unavailable upstream, and the refusal tells the director its result was not judged.
 */
export class CheckUnavailableError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = 'CheckUnavailableError'
  }
}

/**
 * Read an agent-eval `JudgeScore` from a check program into a verdict.
 *
 * Each dimension is a checked item. `notes` lines that start with `FAIL ` are the failures; the
 * remaining lines are the check's review. The verdict passes when `composite >= threshold` and the
 * score is not marked `failed`; a `failed` score means the judge itself did not run, which is
 * {@link CheckUnavailableError}, not a verdict.
 */
export function verdictFromJudgeScore(
  score: {
    readonly dimensions: Readonly<Record<string, number>>
    readonly composite: number
    readonly notes: string
    readonly failed?: true
  },
  threshold: number,
): CheckVerdict {
  if (score.failed === true) {
    throw new CheckUnavailableError(`the check's judge did not run: ${score.notes}`)
  }
  const lines = score.notes.split('\n').map((line) => line.trimEnd())
  const failures = lines.filter((line) => line.startsWith('FAIL '))
  const review = lines.filter((line) => !line.startsWith('FAIL ') && line.trim() !== '').join('\n')
  return checkVerdictOf({
    pass: score.composite >= threshold,
    items: score.dimensions,
    composite: score.composite,
    threshold,
    failures,
    ...(review === '' ? {} : { review }),
  })
}
