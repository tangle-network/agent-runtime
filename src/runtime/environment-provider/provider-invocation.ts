import { type AgentProfile, canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
  AgentTurnFailure,
} from '@tangle-network/agent-interface/environment-provider'
import { subscriptionPricingRefusal } from '../../pricing/router-prices'
import type { RetainedRunHandle } from '../retained-run-types'
import { errMessage } from '../supervise/error-message'
import { recordRuntimeOwnedProviderAttemptStart } from '../supervise/materialization'
import { concreteProfileModel } from '../supervise/model-policy'
import {
  type RetainedExecutorContext,
  WorkerHandInUnavailableError,
} from '../supervise/retained-executor'
import { detachedSnapshot } from '../supervise/snapshot'
import type { createPushTraceSource } from '../supervise/trace-source'
import type { ExecutorNodeContext, Spend, UsageEvent } from '../supervise/types'
import { providerExecutionSource } from './provider-execution-source'
import type { ProviderExecutorOptions } from './provider-executor-admission'
import type { ProviderExecutorScope } from './provider-executor-state'
import { ProviderFileOutput } from './provider-file-output'
import { isFormatCorrection } from './provider-format-correction'
import {
  providerTurnDefaults,
  providerTurnWithDefaults,
  taskToTurnInput,
  wholeCharacterTurn,
} from './provider-turn-input'
import { ProviderTurnObserver } from './provider-turn-observer'
import { ProviderTurnSettlement } from './provider-turn-settlement'
import { ProviderUsageAccount } from './provider-usage-account'
import { ValidationError } from './provider-validation-error'

/** The turn this invocation sends: the task's turn under the provider's defaults and placement rules. */
function invocationTurn(args: StreamProviderExecutorArgs) {
  const linked = args.signal
  // READINESS IS THE PROVIDER'S CONTRACT. `create` resolves with an environment that can take a
  // turn, so this streams straight into it and adds no wait of its own. The sandbox seam's
  // `acquireSandbox` exists because a raw `SandboxClient.create` returns before the box is ready;
  // wrapping a second readiness poll around a provider that already honors the contract would hide
  // a provider that does not, and a provider that does not is an upstream defect to report.
  const correction = isFormatCorrection(args.task) ? args.task : undefined
  const original = correction ? correction.originalTask : args.task
  const defaultTurn = taskToTurnInput(original, linked)
  const mapped = providerTurnWithDefaults(
    providerTurnDefaults(args.options.promptOptions, `providerAsExecutor(${args.provider.name})`),
    args.options.taskToTurn?.(original, args.profile, defaultTurn) ?? defaultTurn,
    linked,
  )
  // Preserve the profile, route and turn defaults that were bound to the work. The
  // journaled correction supplies the entire new message, including after reattachment.
  const { parts: _parts, ...withoutParts } = mapped
  const turn = wholeCharacterTurn(
    correction
      ? { ...withoutParts, prompt: correction.prompt, toolChoice: 'none' as const }
      : mapped,
  )
  if (args.options.defaults?.metadata?.runtimeProviderPlacement === undefined) return turn
  if (turn.model !== undefined && turn.model !== concreteProfileModel(args.profile)) {
    throw new ValidationError('provider placement: taskToTurn cannot replace the profile model')
  }
  const declared = providerTurnDefaults(args.options.promptOptions, 'provider placement')
  if (
    canonicalCandidateDigest(turn.providerOptions ?? {}) !==
    canonicalCandidateDigest(declared?.providerOptions ?? {})
  ) {
    throw new ValidationError(
      'provider placement: taskToTurn cannot replace declared provider options',
    )
  }
  const { signal: _signal, ...material } = turn
  return { ...detachedSnapshot(material, 'provider placement turn'), signal: linked }
}

export async function* streamProviderExecutor(
  args: StreamProviderExecutorArgs,
): AsyncGenerator<UsageEvent, ProviderInvocationEnd, undefined> {
  const started = Date.now()
  const authoredTurn = invocationTurn(args)
  if (authoredTurn.previousRun !== undefined)
    throw new ValidationError('provider task mapping cannot replace the retained predecessor')
  const selection = args.retention?.modelSelection
  if (selection && !args.retention?.previousRun)
    throw new ValidationError('a sealed native model selection lacks its immediate predecessor')
  const turn = selection
    ? {
        ...authoredTurn,
        model: selection.request.modelChange.model,
        previousRun: args.retention?.previousRun,
      }
    : args.retention?.handIn
      ? { ...authoredTurn, previousRun: args.retention.handIn.previousRun }
      : authoredTurn
  if (
    args.node?.maxUsd !== undefined &&
    [args.profile, args.createProfile].some(
      (p) => p.model?.metadata?.credentialSource === 'subscription',
    )
  ) {
    const refusal = subscriptionPricingRefusal(
      turn.model ?? concreteProfileModel(args.createProfile) ?? concreteProfileModel(args.profile),
    )
    if (refusal) throw new ValidationError(refusal)
  }
  args.scope.state.providerSessionId = turn.sessionId ?? null
  recordRuntimeOwnedProviderAttemptStart(args.scope.executor()) // one attempt per dispatch
  const source = await providerExecutionSource(args, turn, args.signal).catch((error: unknown) => {
    // A hand-in has only the retained dispatch path. Its awaited intent marks the
    // executor pending before any model request; a failed capability read or other
    // refusal before that point owes no model spend.
    if (
      args.retention?.handIn &&
      !args.recovering &&
      !args.scope.state.pending &&
      !(error instanceof WorkerHandInUnavailableError)
    ) {
      throw new WorkerHandInUnavailableError(
        `Cannot start the returned round: ${errMessage(error)}`,
        {
          cause: error,
        },
      )
    }
    throw error
  })
  const environment = source.environment
  // Adoption binds the environment identity and the applied resources it reports before the
  // turn starts streaming, so the finalized declaration is complete evidence.
  await args.onEnvironment(environment)
  args.scope.state.fileOutput =
    args.options.outputFile !== undefined ? new ProviderFileOutput(args) : undefined
  const usage = new ProviderUsageAccount(args, turn.model)
  const retained = source.retained
  if (retained)
    args.retention?.onPendingSpend?.(() => usage.interruptedSpend(started, retained.exactUsage))
  const observer = new ProviderTurnObserver(args, usage, retained !== undefined, turn.model)
  const settlement = new ProviderTurnSettlement(
    args,
    environment,
    retained !== undefined,
    observer,
    usage,
    started,
  )
  try {
    yield* observer.consume(source.events)
    yield* settlement.settle()
  } catch (error) {
    yield* settlement.fail(error)
  } finally {
    await settlement.release()
  }
  return settlement.end()
}

export interface StreamProviderExecutorArgs {
  provider: AgentEnvironmentProvider
  profile: AgentProfile
  /** The exact profile handed to `provider.create` — the authored profile unless the caller
   *  installed a `profileForCreate` overlay. */
  createProfile: AgentProfile
  task: unknown
  signal: AbortSignal
  node?: ExecutorNodeContext
  options: ProviderExecutorOptions
  retention?: RetainedExecutorContext
  executionId: string
  trace: ReturnType<typeof createPushTraceSource>
  recovering: boolean
  /** The spend of this execution's earlier invocations. This invocation's cumulative token
   *  events and its settled spend continue from it, because the conserved pool reads one
   *  execution's totals and refuses a cumulative total that decreases. Absent for a first
   *  invocation. */
  carried?: Spend
  /** When the execution's first invocation started: a continued execution settles its whole
   *  duration, pauses included. */
  executionStartedAt: number
  /** Whether a refusal for capacity may end this invocation with its environment kept, for the
   *  caller to continue (`ProviderExecutorOptions.unavailablePause`). Only a retained source
   *  continues, because only it journals each invocation. */
  mayContinue: boolean
  /** The executor's state, mirrors and native control, which an invocation reports through. */
  scope: ProviderExecutorScope
  onRetained: (handle: RetainedRunHandle) => void
  onEnvironment: (environment: AgentEnvironment) => void | Promise<void>
}

export interface ProviderInvocationEnd {
  readonly formatError?: string
  /** The upstream refused the turn for capacity, and the environment was kept to continue in. */
  readonly unavailable?: {
    readonly signal: string
    readonly cause: string
    readonly failure?: AgentTurnFailure
    /** The producer's dated reset, when it gave one outside `failure` (a legacy outcome). */
    readonly resetAt?: string
  }
  /** The execution's spend so far, this invocation included. */
  readonly spent?: Spend
  /** Whether this invocation itself spent anything before it ended. */
  readonly madeProgress: boolean
  readonly durationMs: number
}
