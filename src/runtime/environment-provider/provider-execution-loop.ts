import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import { harnessTranscriptUnavailable } from '../harness-transcript'
import { freezeControlRef } from '../retained-run-binding'
import { runtimeLimitCount } from '../runtime-limits'
import { linkAbort } from '../supervise/abortable'
import { executorObservation } from '../supervise/executor-observation'
import { hostRestartReconnect } from '../supervise/host-restart'
import { COMPUTER_STARTED } from '../supervise/leaf-continuation'
import {
  finalizeRuntimeOwnedPendingExecutor,
  runtimeOwnedExecutorMaterialization,
} from '../supervise/materialization'
import {
  type CarriedModelSelection,
  type RetainedExecutorContext,
  TurnNotStartedError,
} from '../supervise/retained-executor'
import { nextModelSelection } from '../supervise/retained-owner-model-selection'
import type { MaterializedResources, Spend, UsageEvent } from '../supervise/types'
import {
  reportedResetAt,
  unaffordableSignal,
  unavailablePauseMs,
  unavailableResumeAt,
} from '../supervise/upstream-unavailable'
import { budgetUsd, errorMessage, sleep, usdLimitHolds } from '../util'
import { computerHolder, lostComputer, SWITCH_MS } from './kept-computer'
import type { ProviderExecutorScope } from './provider-executor-state'
import { formatCorrection, isFormatCorrection } from './provider-format-correction'
import {
  type ProviderInvocationEnd,
  type StreamProviderExecutorArgs,
  streamProviderExecutor,
} from './provider-invocation'
import { MoneyWait, REBUILT } from './provider-money-wait'
import { profileOnModel } from './provider-turn-input'
import { ValidationError } from './provider-validation-error'

/** Turns in a row that ended without work: refused for capacity or silent, and silent alone. */
interface IdleTurns {
  readonly refused: number
  readonly silent: number
}

interface Invocation {
  task: unknown
  retention: RetainedExecutorContext | undefined
  executionId: string
  recovering: boolean
}

/** A new environment now backs this execution; the identity the provider issued is evidence. */
async function adoptEnvironment(
  scope: ProviderExecutorScope,
  env: AgentEnvironment,
  signal: AbortSignal,
): Promise<void> {
  const { state, materialization } = scope
  state.environment = env
  state.resetWorkspace(env)
  // A box now exists, so `execution-never-started` has stopped being true. Until the
  // capture reports, the honest answer is that nobody read it.
  if (
    state.harnessTranscript.status === 'unavailable' &&
    state.harnessTranscript.reason === 'execution-never-started'
  ) {
    state.harnessTranscript = harnessTranscriptUnavailable('capture-did-not-run')
  }
  // Applied sizes exist only once the box does, so adoption reads them from the created
  // environment before the turn starts; the create input's request was admission-validated,
  // never applied, and is not recorded in its place.
  const resources = await appliedResources(env, signal)
  // `create` resolved, so the environment identity the provider issued is now evidence. It
  // goes in `execution`, which the mid-run guard treats as per-attempt routing, and NOT in
  // `plan`, which the guard holds fixed across attempts. It used to be written to both, so a
  // re-prompted attempt in a new environment changed `materializationPlanDigest` and was
  // refused as a changed materialization even after #1230 excused `execution.id`. Measured
  // on mech-interp-foundations-pi-20260915i under 0.225.5, which was the first guard able to
  // name the field. The admission events already record which environment served each
  // attempt; nothing reads the id from the plan. Applied `resources` sit in the same
  // per-materialization zone for the same reason.
  finalizeRuntimeOwnedPendingExecutor(
    scope.executor(),
    {
      ...materialization.plannedDeclaration,
      resources,
      execution: { kind: 'environment', id: env.id },
    },
    materialization.plannedBinding,
  )
}

/** Read the applied box sizes from the created environment's normalized observation. Unknown is
 * the honest answer whenever the environment offers no observation, reports no known effective
 * size, or fails to answer; the request the create input carried is never a substitute. */
async function appliedResources(
  env: AgentEnvironment,
  signal: AbortSignal,
): Promise<MaterializedResources> {
  if (env.observe === undefined) {
    return { status: 'unknown', reason: 'created environment offers no observation' }
  }
  try {
    const observation = await env.observe({ signal })
    const effective = observation.resources?.effective
    if (effective?.state !== 'known') {
      const reported = effective === undefined ? 'none' : effective.state
      return {
        status: 'unknown',
        reason: `created environment reported effective resources as ${reported}`,
      }
    }
    const { value, provenance } = effective
    return {
      status: 'known',
      ...(value.cpu === undefined ? {} : { cpu: value.cpu }),
      ...(value.memoryMb === undefined ? {} : { memoryMb: value.memoryMb }),
      ...(value.diskMb === undefined ? {} : { diskMb: value.diskMb }),
      ...(value.accelerator === undefined ? {} : { accelerator: value.accelerator }),
      origin: provenance.origin,
      observedAt: provenance.observedAt,
    }
  } catch (error) {
    return {
      status: 'unknown',
      reason: `created environment observation failed: ${errorMessage(error)}`,
    }
  }
}

/** The seams one invocation reports through; `continued` marks a continuation of the execution. */
function invocationArgs(
  scope: ProviderExecutorScope,
  invocation: Invocation,
  signal: AbortSignal,
  carried: Spend | undefined,
  executionStartedAt: number,
  continued: boolean,
): StreamProviderExecutorArgs {
  const { state, options, provider, node, nativeControl } = scope
  const selected = invocation.retention?.modelSelection?.request.modelChange.model
  return {
    provider,
    scope,
    profile: profileOnModel(scope.profile, selected),
    createProfile: profileOnModel(scope.createProfile, selected),
    task: invocation.task,
    signal,
    ...(node === undefined ? {} : { node }),
    options,
    retention: invocation.retention,
    executionId: invocation.executionId,
    trace: scope.trace,
    recovering: invocation.recovering,
    ...(carried === undefined ? {} : { carried }),
    executionStartedAt,
    mayContinue:
      options.unavailablePause !== false &&
      !isFormatCorrection(invocation.task) &&
      invocation.retention?.continueInvocation !== undefined,
    onRetained: (handle) => {
      state.retained = handle
      state.retainedSuperseded = false
      state.workspaceControlRef = freezeControlRef(handle.controlRef)
      state.providerSessionId = state.workspaceControlRef.sessionId
      nativeControl.cancelRetainedOnManagerStop(handle)
    },
    onEnvironment: async (env) => {
      if (!continued) return adoptEnvironment(scope, env, signal)
      // A continuation runs in the environment the execution already materialized in; a
      // different one would be a different execution, which the receipt cannot name.
      if (env.id !== state.environment?.id) {
        throw new ValidationError(
          `providerAsExecutor(${provider.name}): a continuation ran in environment ${env.id}, not ${state.environment?.id ?? '<none>'}`,
        )
      }
      state.environment = env
    },
  }
}

/**
 * A new capture generation, even when a provider reuses its environment id; otherwise the prior
 * turn's archive could authorize deleting a workspace whose files changed during the retry. A
 * failed generation stays fail-closed until the caller constructs a fresh executor after
 * resolving its unreceipted source.
 */
function beginWorkspaceExecution(scope: ProviderExecutorScope): void {
  const { state, provider } = scope
  if (state.workspaceRunActive) {
    throw new ValidationError(`providerAsExecutor(${provider.name}): executor is already running`)
  }
  if (runtimeOwnedExecutorMaterialization(scope.executor()) !== undefined) {
    throw new ValidationError(
      `providerAsExecutor(${provider.name}): this executor has already materialized; create a new executor for another run`,
    )
  }
  if (state.environment !== undefined && state.destroyed) {
    // Do not leave a confirmed-destroyed handle in the next generation. If the new create fails
    // before onEnvironment runs, a later teardown must not retry deletion of the old source.
    state.environment = undefined
    state.workspaceEnvironmentId = undefined
  }
  state.workspaceRunActive = true
  state.workspaceControlRef = undefined
  state.providerSessionId = null
  state.clearWorkspaceCapture()
}

/**
 * Start the computer that this worker goes on in, before its first turn. The start is asked for
 * again after any failure that can pass, until the worker's deadline or for as long as an
 * admission waits; for money it waits as a money wait does. A computer that does not start ends
 * this worker: its environment is then deleted, and the earlier worker's result stays readable. One
 * that comes back with other files is stopped and kept for the run's owner.
 */
async function wakeContinued(
  { state, provider, options, ctx }: ProviderExecutorScope,
  retention: RetainedExecutorContext,
  money: MoneyWait,
  signal: AbortSignal,
): Promise<void> {
  const { kept } = state
  const { deadlineMs = 0, continued, moneyWait } = retention
  // Journaled before the turn, so that a resume sends the same one, to a computer with the same
  // files, and asks for no stop under it.
  const started = (): Promise<void> =>
    money.keptOnStop(async () =>
      retention.onPause?.({
        attempt: 0,
        signal: COMPUTER_STARTED,
        cause: kept?.files?.restored ? REBUILT : 'Its computer runs with its files',
        attemptMs: 0,
        pauseMs: 0,
        madeProgress: false,
        ...(kept?.files && { files: kept.files }),
      }),
    )
  // One that was kept only for more budget never slept.
  if (kept === undefined || kept.state === 'awake') {
    if (moneyWait === undefined && !continued?.awake) await started()
    return
  }
  const restart = hostRestartReconnect(
    signal,
    deadlineMs,
    options.capacityRetryWindowMs,
    (refusal, nextAttemptAt) =>
      executorObservation(ctx)?.machine({ state: 'refused', refusal, nextAttemptAt }),
    () => options.firstPlacementWait === 'until-placed',
  )
  try {
    for (;;) {
      const dollarStop = retention.dollarStop?.()
      if (dollarStop !== undefined) throw new Error(`budget-exhausted: ${dollarStop}`)
      state.waitingNote = 'its computer starts again with its files'
      try {
        const left = deadlineMs > 0 ? deadlineMs - Date.now() : Number.POSITIVE_INFINITY
        await kept.wake(computerHolder(ctx), signal, Math.max(SWITCH_MS, left))
      } catch (error) {
        signal.throwIfAborted()
        if (unaffordableSignal(error) !== undefined && retention.refusedForMoney)
          return await money.untilAwake(error, retention, retention.refusedForMoney(false))
        const lost = await lostComputer(provider, kept, error, signal)
        if (lost !== undefined) throw await money.lost(lost, error, retention, kept)
        if (!(await restart.retry(error, 'wake', true))) throw error
        continue
      }
      if (kept.files?.restored || continued?.files === undefined) await started()
      return
    }
  } catch (error) {
    signal.throwIfAborted()
    // Its own turn was not sent, so nothing of it is left to reconcile.
    if (retention.admissions.length > 0) throw error
    state.pending = false
    if (error instanceof TurnNotStartedError) throw error
    throw new TurnNotStartedError(
      `the computer it was to go on in did not start again: ${errorMessage(error)}`,
      true,
    )
  } finally {
    state.waitingNote = undefined
  }
}

/**
 * One execution is one or more invocations: the first runs `task`; a later one continues it in the
 * same environment after the upstream refused a turn for capacity.
 */
export async function* runProviderExecution(
  scope: ProviderExecutorScope,
  task: unknown,
  signal: AbortSignal,
  recovering = false,
): AsyncIterable<UsageEvent> {
  const { state, retention } = scope
  beginWorkspaceExecution(scope)
  const linked = linkAbort(scope.ctx.signal, signal, scope.controller.signal)
  state.runSignal = linked.signal
  state.harnessStopped = false
  state.transcriptSettled = new Promise<void>((resolve) => {
    state.settleTranscript = resolve
  })
  try {
    const executionStartedAt = Date.now() - (retention?.priorSpent?.ms ?? 0)
    let invocation: Invocation = { task, retention, executionId: scope.executionId, recovering }
    let carried: Spend | undefined = retention?.priorSpent
    let idle: IdleTurns = { refused: 0, silent: 0 }
    const money = new MoneyWait(scope, linked.signal)
    if (retention?.moneyWait !== undefined) {
      await money.afterRestart(retention, retention.moneyWait)
      // Its next turn is not admitted yet, so nothing is left to reconcile.
      if (retention.admissions.length === 0) state.pending = false
      invocation.task = money.nextTask(task)
      const { startInvocation } = retention
      if (startInvocation !== undefined)
        invocation.retention = await money.keptOnStop(async () =>
          startInvocation(
            invocation.task,
            await nextInvocationModel(scope, retention, linked.signal),
          ),
        )
    }
    if (retention?.continued !== undefined) {
      await wakeContinued(scope, retention, money, linked.signal)
      invocation.task = money.nextTask(invocation.task)
    }
    for (let attempt = 1; ; attempt += 1) {
      const continued = attempt > 1
      state.transcriptTask = invocation.task
      state.transcriptResult = undefined
      if (continued) {
        // What stopped the earlier turn says nothing about this one.
        state.retainedSuperseded = true
        state.dispatchedRun = undefined
        state.harnessStopped = false
      }
      if (continued && state.environment !== undefined) {
        state.harnessTranscript = harnessTranscriptUnavailable('capture-did-not-run')
        // A resumed turn can change this same workspace. Its predecessor's receipt cannot
        // authorize cleanup, including when dispatch fails before returning a new handle.
        state.resetWorkspace(state.environment, invocation.executionId)
        state.workspaceControlRef = undefined
        state.providerSessionId = null
      }
      const ended = yield* streamProviderExecutor(
        invocationArgs(scope, invocation, linked.signal, carried, executionStartedAt, continued),
      )
      if (ended.unavailable || ended.formatError) executorObservation(scope.ctx)?.turnEnded(false)
      const maxUsd = scope.node?.maxUsd
      if (
        maxUsd !== undefined &&
        ended.spent?.subscriptionTurns &&
        (!usdLimitHolds(ended.spent) || budgetUsd(ended.spent) >= maxUsd)
      )
        return
      if (
        ended.formatError &&
        invocation.retention?.continueInvocation &&
        !state.sourcePreservationRequired
      ) {
        linked.signal.throwIfAborted()
        const correction = formatCorrection(invocation.task, ended.formatError)
        const next = await invocation.retention.continueInvocation(
          correction,
          await nextInvocationModel(scope, invocation.retention, linked.signal),
        )
        if (
          !next.executionId ||
          next.priorSession?.sessionId !== state.retained?.controlRef.sessionId ||
          next.priorSession?.environmentId !== state.environment?.id ||
          next.newSession
        ) {
          throw new ValidationError(
            'a JSON correction requires the original retained session and environment',
          )
        }
        carried = ended.spent
        invocation = {
          task: correction,
          executionId: next.executionId,
          retention: next,
          recovering: false,
        }
        continue
      }
      const next = await pauseForContinuation(
        scope,
        invocation,
        ended,
        attempt,
        idle,
        money,
        linked.signal,
      )
      if (next === undefined) return
      idle = next.idle
      carried = ended.spent
      invocation = next.invocation
    }
  } finally {
    linked.release()
    state.workspaceRunActive = false
    state.settleTranscript()
  }
}

/** The model a continued worker runs on: an operator's change holds for the rest of its session. */
async function nextInvocationModel(
  scope: ProviderExecutorScope,
  retention: RetainedExecutorContext | undefined,
  signal: AbortSignal,
): Promise<CarriedModelSelection | undefined> {
  const run = scope.state.retained?.controlRef ?? retention?.moneyWait?.refusedRun
  if (run === undefined) return undefined
  const { capacityRetryWindowMs } = scope.options
  // A known choice can hold the worker here until its deadline, so its lead must see why.
  scope.state.waitingNote = 'waiting for the provider to say which model the next turn runs on'
  try {
    return await nextModelSelection(
      {
        run,
        provider: scope.provider,
        known: retention?.modelChanges?.at(-1) ?? retention?.modelSelection,
        signal,
      },
      {
        ...(retention?.deadlineMs === undefined ? {} : { deadlineMs: retention.deadlineMs }),
        ...(capacityRetryWindowMs === undefined ? {} : { capacityRetryWindowMs }),
        onEvidence: retention?.onEvidence,
      },
    )
  } finally {
    scope.state.waitingNote = undefined
  }
}

/** After a refused turn, wait out the pause and open the continuation; undefined ends the execution. */
async function pauseForContinuation(
  scope: ProviderExecutorScope,
  invocation: Invocation,
  ended: ProviderInvocationEnd,
  attempt: number,
  before: IdleTurns,
  money: MoneyWait,
  signal: AbortSignal,
): Promise<{ invocation: Invocation; idle: IdleTurns } | undefined> {
  const { state, options, provider } = scope
  const refusal = ended.unavailable
  const continueInvocation = invocation.retention?.continueInvocation
  if (
    refusal === undefined ||
    continueInvocation === undefined ||
    state.sourcePreservationRequired
  ) {
    return undefined
  }
  // The same pause rule a driver follows: doubling per refusal in a row, restarting after a
  // refused turn that still did work. Only the deadline, cancellation and budget end it, and too
  // many silent turns in a row. A stopped turn often reports no usage, so what it did counts too; a
  // refusal between two silent turns says nothing about the model.
  const madeProgress = ended.madeProgress || refusal.silent?.worked === true
  const idle: IdleTurns = {
    refused: madeProgress ? 1 : before.refused + 1,
    silent: (madeProgress ? 0 : before.silent) + (refusal.silent === undefined ? 0 : 1),
  }
  if (refusal.silent && idle.silent >= runtimeLimitCount('same-cause-attempts')) return undefined
  const now = Date.now()
  const turn = {
    attempt,
    signal: refusal.signal,
    cause: refusal.cause,
    attemptMs: ended.durationMs,
    madeProgress,
  }
  const { retention } = invocation
  if (refusal.money) {
    if (retention?.refusedForMoney === undefined) return undefined
    const counted = retention.refusedForMoney(madeProgress)
    if (!(await money.after(turn, retention, counted))) return undefined
  } else {
    const reset = unavailableResumeAt(reportedResetAt(refusal, now), now)
    const pauseMs =
      reset === undefined
        ? unavailablePauseMs(idle.refused, options.unavailablePause || {})
        : Math.max(1_000, reset - now)
    await retention?.onPause?.({ ...turn, pauseMs })
    await sleep(pauseMs, signal)
  }
  // Cancelled or past its deadline during the pause: the refused turn's committed result is
  // the execution's outcome, and the kept environment is released by teardown.
  signal.throwIfAborted()
  const task = money.nextTask(scope.continuationTask)
  const start = async (): Promise<RetainedExecutorContext> =>
    continueInvocation(task, await nextInvocationModel(scope, retention, signal))
  const next = await (refusal.money ? money.keptOnStop(start) : start())
  if (next.executionId === undefined) {
    throw new ValidationError(
      `providerAsExecutor(${provider.name}): a continuation has no execution id of its own`,
    )
  }
  return {
    idle,
    invocation: {
      task,
      retention: next,
      executionId: next.executionId,
      recovering: false,
    },
  }
}
