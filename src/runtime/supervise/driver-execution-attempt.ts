import {
  type AgentProfile,
  agentProfileSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { RuntimeRunStateError, ValidationError } from '../../errors'
import { providerEnvironmentMaterializer } from '../environment-provider/provider-materialization'
import {
  addSpend as addRetainedSpend,
  budgetUsd,
  chargedTokens,
  listedUsd,
  subscriptionTurnsSince,
  usdLimitHolds,
  zeroSpend,
} from '../util'
import { unreportedUse } from './cost-estimate'
import {
  budgetHandInMessage,
  handInTokensAt,
  successfulShutdownGrace,
  teardownExecutor,
  unprovenStopOf,
} from './deadline'
import { HarnessTurnFailedError } from './driver-attempt-evidence'
import { unspentTokens } from './driver-budget-guards'
import { errMessage } from './error-message'
import { executorFailure } from './executor-outcome'
import {
  providerAttemptEvidence,
  recordRuntimeOwnedDriveHarnessProviderEvidence,
  runtimeOwnedExecutorExecutionBinding,
  runtimeOwnedExecutorMaterialization,
  runtimeOwnedExecutorProviderEvidence,
  type runtimeOwnedPendingExecutorMaterialization,
} from './materialization'
import { providerEnvironmentCreateProfile } from './provider-visible-profile'
import { addResourceSpend, resourceTelemetry, withBudgetResources } from './resources'
import { refusedBeforeItRan } from './retained-executor'
import { scopeOwnerTurnBudget, scopeRetainedOwnerDepth } from './retained-owner-state'
import type { scopeRetainedOwnerContext } from './retained-scope-owner'
import {
  meterRuntimeOwnedAccounting,
  meterRuntimeOwnedProviderAttempt,
  noteScopeOwnerPlannedExecution,
  recordScopeOwnerMaterialization,
  scopeOwnerExecutorNodeContext,
} from './scope'
import { noteOwnerStopUnproven, scopeOwnerMeter } from './scope-capabilities'
import { detachedSnapshot } from './snapshot'
import { exhaustedBudgetChannels, unmeteredOwnerCache } from './supervise-budget'
import type { DriverSessionState } from './supervise-driver-session'
import { coordinationMcpAlias, type DriveHarness } from './supervisor-agent'
import type {
  Executor,
  ExecutorExecutionBinding,
  ExecutorMaterialization,
  ExecutorProgressEvent,
  ExecutorResult,
  ProviderModelExecutionEvidence,
  Scope,
  Spend,
  UsageEvent,
} from './types'
import { meterUsageEvent, newUsageTotals, spendFromUsageTotals } from './usage-metering'

type DriveHarnessArgs = Parameters<DriveHarness>[0]
type RetainedOwner = NonNullable<ReturnType<typeof scopeRetainedOwnerContext>>
type PendingMaterialization = ReturnType<typeof runtimeOwnedPendingExecutorMaterialization>

/** The canonical identity a driver attempt's materialization receipt is bound to. */
export interface DriverAttemptIdentity {
  readonly registeredProfile: DriveHarnessArgs['registeredProfile']
  readonly canonicalProfile: AgentProfile
  /** The profile the trusted executor receives before backend-specific lowering. */
  readonly providerProfile: AgentProfile
  readonly coordinationTools: DriveHarnessArgs['coordinationTools']
  readonly coordinationMcpUrl: string
}

/** The two levers that end a driver's drive at the next turn boundary. */
interface DriverAttemptStops {
  /** Every stop composed: coordination completion, turn cap, and budget. */
  readonly signal: AbortSignal
  readonly turnStop: AbortController | undefined
  readonly budgetStop: AbortController
}

/** Where a streamed drive reports its turns and observed output. */
interface DriverTurnSink {
  readonly observeProgress: (event: ExecutorProgressEvent) => void
  readonly state: DriverSessionState
  readonly turnCap: number
  readonly onModelEvent?: (event?: ExecutorProgressEvent) => void
}

/** The failure a terminal artifact reports, as the error a failed harness turn raises. */
export function harnessTurnFailure(
  runtime: string,
  artifact: ExecutorResult<unknown>,
): HarnessTurnFailedError | undefined {
  const reported = executorFailure(artifact)
  return reported === undefined ? undefined : new HarnessTurnFailedError(runtime, reported)
}

function ownerTokenDelta(total: Spend['tokens'], committed: Spend['tokens']): Spend['tokens'] {
  return {
    input: Math.max(0, total.input - committed.input),
    output: Math.max(0, total.output - committed.output),
    ...unmeteredOwnerCache(total, committed),
  }
}

/** What `total` adds over the spend an owner already committed, channel by channel. */
function ownerSpendDelta(total: Spend, committed: Spend): Spend {
  return {
    ...addResourceSpend(
      total.resources === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(total.resources).map(([name, value]) => {
              const prior = committed.resources?.[name]
              if (prior && prior.unit !== value.unit)
                throw new ValidationError(`resource ${name}: unit mismatch`)
              return [
                name,
                {
                  ...value,
                  amount: Math.max(0, value.amount - (prior?.amount ?? 0)),
                  known: value.known && (prior?.known ?? true),
                },
              ]
            }),
          ),
    ),
    iterations: Math.max(0, total.iterations - committed.iterations),
    tokens: ownerTokenDelta(total.tokens, committed.tokens),
    usd: Math.max(0, total.usd - committed.usd),
    ...(total.subscriptionTurns
      ? {
          subscriptionTurns: subscriptionTurnsSince(
            total.subscriptionTurns,
            committed.subscriptionTurns,
          ),
        }
      : {}),
    ...(total.usdEstimated === undefined
      ? {}
      : {
          usdEstimated: Math.min(
            Math.max(0, total.usd - committed.usd),
            Math.max(0, total.usdEstimated - (committed.usdEstimated ?? 0)),
          ),
        }),
    ...(total.tokensProvenance === undefined ? {} : { tokensProvenance: total.tokensProvenance }),
    ms: Math.max(0, total.ms - committed.ms),
    ...(total.tokensKnown === false ? { tokensKnown: false } : {}),
    ...(total.usdKnown === false ? { usdKnown: false } : {}),
  }
}

/**
 * One driver attempt's settle-once state: its metering against the manager's scope, its
 * materialization receipt, and its teardown. Every exit of `executeDriverAttempt` reads and
 * writes this owner, so each piece of evidence is captured once whichever arm ends the attempt.
 */
export class DriverExecutionAttempt {
  /** The executor was invoked. */
  started = false
  /** The executor reached its terminal result and its receipt was published. */
  completed = false
  terminalAccountingCaptured = false
  failed = false
  failure: unknown
  /** Set when the turn reached its terminal result and that result reported failure. The turn
   *  still COMPLETED: its accounting and materialization are captured and its environment is
   *  released exactly as a successful turn's is. Only after that does it become a driver failure. */
  turnFailure: HarnessTurnFailedError | undefined
  terminalArtifact: ExecutorResult<unknown> | undefined
  private materializationPublished = false
  private pendingUsage = false
  private readonly ownerUsage = newUsageTotals()
  private observedOwnerSpend = zeroSpend()
  private meteredProviderAttempts = 0
  private readonly deadlineAtMs: number | undefined
  /** A worker (a manager below the run's root) is told to hand in before its grant cuts it. */
  private readonly worker: boolean
  private handInDelivered = false

  constructor(
    private readonly scope: Scope<unknown>,
    readonly executor: Executor<unknown>,
    private readonly identity: DriverAttemptIdentity,
    private readonly retainedOwner: RetainedOwner | undefined,
    private committedOwnerSpend: Spend,
    private readonly stops: DriverAttemptStops,
    private readonly now: () => number,
  ) {
    this.deadlineAtMs = scopeOwnerTurnBudget(scope).deadlineMs || undefined
    this.worker = (scopeRetainedOwnerDepth(scope) ?? 0) > 0
  }

  /** Keep the first failure; a later one never replaces its diagnostic. */
  noteFailure(error: unknown): void {
    if (!this.failed) {
      this.failed = true
      this.failure = error
    }
  }

  private nextProviderEvidence(): ProviderModelExecutionEvidence {
    const evidence = runtimeOwnedExecutorProviderEvidence(
      this.executor,
      this.meteredProviderAttempts,
    )
    this.meteredProviderAttempts += Math.max(1, evidence?.attempts.length ?? 0)
    return evidence ?? providerAttemptEvidence(undefined)
  }

  // A completed turn found past its budget ends the drive at the turn boundary (`budgetStop`);
  // its committed result stands and the scope records the overspend on the node. Throwing here
  // discarded paid-for turns: the Lab's limits audit counted 28 (26.77 turn-hours), e.g. on
  // queens21-h22-capture-root-2-20261019c.
  async meterPending(forceUnknown = false): Promise<void> {
    if (!this.pendingUsage) return
    const { scope, executor } = this
    // A forceful steer can finish a preflight attempt before the resumed turn produces usage:
    // consume those no-dispatch attempts first so the paid batch keeps its own served identity.
    for (;;) {
      const evidence = runtimeOwnedExecutorProviderEvidence(executor)
      const next = evidence?.attempts[this.meteredProviderAttempts]
      if (next?.providerDispatch !== 'not_started') break
      await meterRuntimeOwnedProviderAttempt(scope, zeroSpend(), this.nextProviderEvidence(), {
        role: 'driver',
        runtime: executor.runtime,
        telemetry: 'known-zero-before-dispatch',
      })
    }
    this.pendingUsage = false
    const measured = spendFromUsageTotals(this.ownerUsage)
    const charge = ownerSpendDelta(
      measured,
      this.retainedOwner ? this.committedOwnerSpend : this.observedOwnerSpend,
    )
    // The next additive receipt mutates ownerUsage.tokens, not this already-metered baseline.
    this.observedOwnerSpend = detachedSnapshot(measured, 'metered owner spend')
    // The pool debit below is synchronous, before the first journal await.
    scopeOwnerMeter(scope).holdTokens()
    await meterRuntimeOwnedProviderAttempt(
      scope,
      forceUnknown ? unreportedUse(charge, this.identity.providerProfile) : charge,
      this.nextProviderEvidence(),
      { role: 'driver', runtime: executor.runtime },
      // A turn that broke off has no answer to keep: its refusal joins the failure.
      { alreadySpent: !forceUnknown },
    )
    if (this.retainedOwner)
      this.committedOwnerSpend = addRetainedSpend(this.committedOwnerSpend, charge)
    // Stops a driver that would run past its budget or deadline; a stopped manager is already
    // ending this turn, and throwing would discard its committed result.
    if (this.stops.signal.aborted) return
    const spent = exhaustedBudgetChannels(scopeOwnerTurnBudget(scope), this.now())
    if (spent === undefined) return
    this.stops.budgetStop.abort(`supervise: budget exhausted (${spent})`)
  }

  // A measured receipt spends the local and ancestor grants. Idle backing remains refundable.
  private stopAtGrant(event: UsageEvent): void {
    if (this.stops.signal.aborted) return
    const committed = this.retainedOwner ? this.committedOwnerSpend : this.observedOwnerSpend
    const { budget } = this.scope
    if (event.kind === 'subscription-turn' && budget.usdCapped) {
      const unmetered = ownerSpendDelta(spendFromUsageTotals(this.ownerUsage), committed)
      const spent = budgetUsd(unmetered)
      if (!usdLimitHolds(unmetered) || spent >= budget.usdLeft) {
        const highest = spent > listedUsd(unmetered) ? ', a turn counted at its highest price' : ''
        const reason = usdLimitHolds(unmetered)
          ? `USD: ${Math.max(0, spent - budget.usdLeft)} over the cap${highest}`
          : 'a subscription turn reported no use, or its model has no catalog price'
        this.stops.budgetStop.abort(`supervise: budget exhausted (${reason})`)
        return
      }
    }
    if (event.kind !== 'tokens') return
    const pending = ownerTokenDelta(this.ownerUsage.tokens, committed.tokens)
    const left =
      scopeOwnerMeter(this.scope).holdTokens(pending, this.ownerUsage.tokensKnown) ??
      (budget.tokensCapped === false ? Infinity : unspentTokens(budget) - chargedTokens(pending))
    if (left > 0) {
      this.handInBeforeGrant(
        left,
        (budget.committedTokens ?? 0) + budget.tokensLeft + budget.reservedTokens,
      )
      return
    }
    this.stops.budgetStop.abort(`supervise: budget exhausted (tokens: ${-left} over the cap)`)
  }

  // Once per attempt, a worker whose grant is nearly spent is told to hand in through its live
  // session, the same inbox its lead's steers use. The cut at the grant stays: this gives the
  // worker the rest of its grant to submit what it has instead of losing it mid-stream.
  private handInBeforeGrant(left: number, grant: number): void {
    if (this.handInDelivered || !this.worker || left > handInTokensAt(grant)) return
    const deliver = this.executor.deliver
    if (deliver === undefined) return
    this.handInDelivered =
      deliver.call(this.executor, { steer: budgetHandInMessage(left, grant), interrupt: false }) !==
      false
  }

  private async publishMaterialization(
    exactDeclaration: ExecutorMaterialization,
    exactBinding: ExecutorExecutionBinding,
  ): Promise<void> {
    const { identity } = this
    if (exactDeclaration.materializer === providerEnvironmentMaterializer)
      this.assertProviderProfile(exactDeclaration)
    await recordScopeOwnerMaterialization(
      this.scope,
      this.executor.runtime,
      {
        ...exactDeclaration,
        // Backend-specific lowering can remove output policy from the create profile only.
        // Authority remains bound to the registered profile across every segment.
        authoredProfile:
          identity.registeredProfile === undefined
            ? identity.canonicalProfile
            : agentProfileSchema.parse(identity.registeredProfile),
        effectiveProfile:
          exactDeclaration.materializer === providerEnvironmentMaterializer
            ? exactDeclaration.effectiveProfile
            : identity.providerProfile,
        platformAttachments: {
          [coordinationMcpAlias]: {
            kind: 'coordination-mcp',
            transport: 'http',
            tools: identity.coordinationTools,
          },
        },
      },
      {
        ...exactBinding,
        binding: {
          stableBinding: exactBinding.binding,
          platformAttachments: {
            [coordinationMcpAlias]: { transport: 'http', url: identity.coordinationMcpUrl },
          },
        },
        descriptor: { ...exactBinding.descriptor, coordination: true },
      },
    )
    this.materializationPublished = true
  }

  /** The retained owner's result seam: publish, meter, and hand the result over, in that order. */
  async commitOwnerResult(result: ExecutorResult<unknown>): Promise<void> {
    const { scope, executor } = this
    const declaration = runtimeOwnedExecutorMaterialization(executor)
    const binding = runtimeOwnedExecutorExecutionBinding(executor)
    if (!declaration || !binding) {
      throw new ValidationError(
        'retained owner result requires terminal materialization before release',
      )
    }
    if (!this.materializationPublished) await this.publishMaterialization(declaration, binding)
    await this.meterPending()
    const total = withBudgetResources(
      {
        ...result.spent,
        ...resourceTelemetry(this.observedOwnerSpend, result.spent),
        iterations: 0,
      },
      scope.budget,
    )
    const delta = ownerSpendDelta(total, this.committedOwnerSpend)
    await meterRuntimeOwnedAccounting(
      scope,
      delta,
      { role: 'driver', runtime: executor.runtime },
      { alreadySpent: true },
    )
    this.committedOwnerSpend = addRetainedSpend(this.committedOwnerSpend, delta)
    await this.retainedOwner!.onResult(result)
    this.terminalAccountingCaptured = true
  }

  /**
   * Prove the executor carries a trusted receipt for this exact attempt before it runs. Construction
   * transferred cleanup ownership already, so a refusal here still reaches the bounded teardown.
   */
  async admit(pending: PendingMaterialization): Promise<void> {
    const { scope, executor } = this
    const declaration = runtimeOwnedExecutorMaterialization(executor)
    const executionBinding = runtimeOwnedExecutorExecutionBinding(executor)
    if (pending === undefined && (declaration === undefined || executionBinding === undefined)) {
      throw new ValidationError(
        `driveHarnessFromBackend: built-in runtime ${JSON.stringify(executor.runtime)} has no trusted materialization declaration or execution binding`,
      )
    }
    if (pending !== undefined) {
      if (
        pending.runtime !== executor.runtime ||
        pending.binding.attemptId !== scopeOwnerExecutorNodeContext(scope).attemptId
      ) {
        throw new ValidationError(
          'driveHarnessFromBackend: pending executor did not bind the kernel-minted attempt',
        )
      }
      this.assertProviderProfile(pending.declaration)
      noteScopeOwnerPlannedExecution(scope, pending.declaration.execution)
    } else {
      await this.publishMaterialization(declaration!, executionBinding!)
    }
    if (executor.budgetExempt) {
      throw new ValidationError(
        `driveHarnessFromBackend: runtime ${JSON.stringify(executor.runtime)} does not report usage and cannot drive a budgeted supervisor`,
      )
    }
  }

  private assertProviderProfile(declaration: ExecutorMaterialization): void {
    const { providerProfile } = this.identity
    const environment = declaration.materializer === providerEnvironmentMaterializer
    const expected = environment
      ? providerEnvironmentCreateProfile(providerProfile)
      : providerProfile
    if (
      canonicalAgentProfileDigest(declaration.effectiveProfile) !==
      canonicalAgentProfileDigest(expected)
    ) {
      throw new ValidationError(
        'driveHarnessFromBackend: executor materialization changed the provider-visible AgentProfile',
      )
    }
    if (!environment || (!providerProfile.outputText && providerProfile.outputSchema === undefined))
      return
    const { authoredProfile, plan } = declaration
    if (
      authoredProfile === undefined ||
      canonicalAgentProfileDigest(authoredProfile) !==
        canonicalAgentProfileDigest(providerProfile) ||
      typeof plan !== 'object' ||
      plan === null ||
      !('kind' in plan) ||
      plan.kind !== 'agent-environment' ||
      !('outputFormat' in plan) ||
      plan.outputFormat !== 'json' ||
      (providerProfile.outputText
        ? !('outputText' in plan) || plan.outputText !== true || 'outputSchemaDigest' in plan
        : !('outputSchemaDigest' in plan) ||
          plan.outputSchemaDigest !== canonicalCandidateDigest(providerProfile.outputSchema) ||
          'outputText' in plan)
    ) {
      throw new ValidationError(
        'driveHarnessFromBackend: executor materialization changed the authored output policy',
      )
    }
  }

  /** Meter a streamed drive turn by turn, then settle what its terminal artifact adds. */
  async drainStream(run: AsyncIterable<UsageEvent>, sink: DriverTurnSink): Promise<void> {
    const { turnStop } = this.stops
    let turns = 0
    for await (const event of run) {
      if (event.kind === 'iteration') {
        await this.meterPending()
        turns += 1
        sink.state.driveTurns += 1
        if (turnStop !== undefined && turns >= sink.turnCap && !turnStop.signal.aborted) {
          turnStop.abort(`supervise: maxTurns ${sink.turnCap} reached`)
        }
      } else if (event.kind === 'progress') {
        // A progress event carries the driver's observed output, never accounting: it is
        // retained in the run directory as it arrives and never reaches a meter.
        sink.observeProgress(event.progress)
        sink.onModelEvent?.(event.progress)
      } else {
        meterUsageEvent(this.ownerUsage, event)
        this.pendingUsage = true
        if (event.kind === 'tokens' || event.kind === 'subscription-turn') this.stopAtGrant(event)
      }
    }
    await this.meterPending()
    const artifact = this.executor.resultArtifact() as ExecutorResult<unknown>
    this.terminalArtifact = artifact
    await this.meterStreamCorrection(artifact)
    this.captureTerminal(artifact)
  }

  // The terminal artifact says whether a channel was omitted: keep unknowns in the pool, not 0.
  private async meterStreamCorrection(artifact: ExecutorResult<unknown>): Promise<void> {
    const { scope, observedOwnerSpend } = this
    const terminalResources = withBudgetResources(
      { ...artifact.spent, ...resourceTelemetry(observedOwnerSpend, artifact.spent) },
      scope.budget,
    ).resources
    const resourceCorrection = addResourceSpend(
      terminalResources === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(terminalResources).map(([name, value]) => [
              name,
              {
                ...value,
                amount: Math.max(
                  0,
                  value.amount - (observedOwnerSpend.resources?.[name]?.amount ?? 0),
                ),
              },
            ]),
          ),
    )
    if (
      !this.retainedOwner &&
      (artifact.spent.tokensKnown === false ||
        artifact.spent.usdKnown === false ||
        resourceCorrection.resources !== undefined)
    ) {
      await meterRuntimeOwnedAccounting(
        scope,
        {
          ...resourceCorrection,
          iterations: 0,
          tokens: { input: 0, output: 0 },
          ...(artifact.spent.tokensKnown === false ? { tokensKnown: false } : {}),
          usd: 0,
          ...(artifact.spent.usdKnown === false ? { usdKnown: false } : {}),
          ms: 0,
        },
        { role: 'driver', runtime: this.executor.runtime, telemetry: 'unknown' },
        { alreadySpent: true },
      )
    }
  }

  /** Meter a drive that returned its artifact whole. */
  async settleReturned(artifact: ExecutorResult<unknown>): Promise<void> {
    this.terminalArtifact = artifact
    await meterRuntimeOwnedProviderAttempt(
      this.scope,
      withBudgetResources({ ...artifact.spent, iterations: 0 }, this.scope.budget),
      this.nextProviderEvidence(),
      { role: 'driver', runtime: this.executor.runtime },
      { alreadySpent: true },
    )
    this.captureTerminal(artifact)
  }

  private captureTerminal(artifact: ExecutorResult<unknown>): void {
    this.terminalAccountingCaptured = true
    const failure = harnessTurnFailure(this.executor.runtime, artifact)
    if (failure !== undefined) this.turnFailure = failure
  }

  /** A pending executor that completed must have acknowledged its terminal materialization. */
  async publishAcknowledgement(pending: PendingMaterialization): Promise<void> {
    if (pending === undefined || this.materializationPublished) return
    if (!(await this.publishAcknowledged())) {
      throw new ValidationError(
        'driveHarnessFromBackend: external executor completed without a terminal materialization acknowledgement',
      )
    }
  }

  /** Publish the executor's own terminal attestation; false when it carries none. */
  private async publishAcknowledged(): Promise<boolean> {
    const declaration = runtimeOwnedExecutorMaterialization(this.executor)
    const binding = runtimeOwnedExecutorExecutionBinding(this.executor)
    if (declaration === undefined || binding === undefined) return false
    await this.publishMaterialization(declaration, binding)
    return true
  }

  /**
   * Every exit's settlement, in order: the trusted receipt, the provider evidence, the remaining
   * metering, and the bounded teardown. Each step keeps the attempt's first failure.
   */
  async release(pending: PendingMaterialization, drive: DriveHarness): Promise<void> {
    const { executor, retainedOwner } = this
    // Metering can fail after the bridge returned its terminal receipt (an accepted submit_result
    // over the token budget). The attestation is the trusted receipt: publish it before teardown
    // destroys the bridge state. With no receipt, preserve the original failure; invent nothing.
    if (pending !== undefined && !this.materializationPublished) {
      try {
        await this.publishAcknowledged()
      } catch (error) {
        this.noteFailure(error)
      }
    }
    // Capture provider evidence before teardown destroys the observation state: an aborted paid
    // turn still needs its served identity, and a plan-only receipt is no substitute.
    recordRuntimeOwnedDriveHarnessProviderEvidence(
      drive,
      runtimeOwnedExecutorProviderEvidence(executor),
    )
    const unmetered = () => this.failed && this.started && !this.terminalAccountingCaptured
    try {
      await this.meterPending(unmetered())
    } catch (error) {
      this.noteFailure(error)
    }
    if (unmetered()) {
      try {
        await this.meterUnmeteredAttempts()
      } catch (error) {
        // The pool can reject before updating its readout: keep the provider diagnosis, but make
        // the failed accounting terminal even when the original failure was transient.
        this.failure = new RuntimeRunStateError(
          `${errMessage(this.failure)}; accounting failed: ${errMessage(error)}`,
          { cause: this.failure },
        )
      }
    }
    try {
      if (!retainedOwner?.preserveEnvironment || retainedOwner.admissions.length === 0) {
        await teardownExecutor(
          executor,
          this.completed ? successfulShutdownGrace() : 'brutalKill',
          this.deadlineAtMs,
          this.now,
        )
      }
    } catch (error) {
      const stop = unprovenStopOf(error)
      if (stop !== undefined || this.completed) {
        const { nodeId } = scopeOwnerExecutorNodeContext(this.scope)
        const environments = executor.heldEnvironments?.().filter(({ keptFor }) => !keptFor) ?? []
        noteOwnerStopUnproven(this.scope, {
          id: nodeId,
          runtime: executor.runtime,
          ...(environments.length === 0 ? {} : { environments }),
          ...(stop === undefined ? {} : { stopUnproven: true }),
          detail: stop?.detail ?? errMessage(error),
        })
      }
      // A completed turn keeps its answer: the close is named beside it.
      if (!this.completed) this.noteFailure(error)
    }
  }

  private unreportedTurn(): Spend {
    return unreportedUse(zeroSpend(), this.identity.providerProfile)
  }

  // A reconnect may have started several provider attempts before the bridge failed: persist one
  // unknown-cost marker per unmetered attempt, so an earlier model never looks homogeneous.
  private async meterUnmeteredAttempts(): Promise<void> {
    const { scope, executor } = this
    // A retained execution refused at admission ran nothing: an attempt that observed no served
    // model under it is a known zero, not an unknown floor.
    const refused = refusedBeforeItRan(this.failure)
    for (;;) {
      const evidence = runtimeOwnedExecutorProviderEvidence(executor)
      const attempts = evidence?.attempts.length ?? 0
      if (attempts <= this.meteredProviderAttempts) break
      const attempt = evidence?.attempts[this.meteredProviderAttempts]
      const providerDispatchDidNotStart =
        attempt?.providerDispatch === 'not_started' ||
        (refused && attempt?.observations.length === 0 && attempt.identityConflict !== true)
      await meterRuntimeOwnedProviderAttempt(
        scope,
        withBudgetResources(
          providerDispatchDidNotStart ? zeroSpend() : this.unreportedTurn(),
          scope.budget,
          providerDispatchDidNotStart,
        ),
        this.nextProviderEvidence(),
        {
          role: 'driver',
          runtime: executor.runtime,
          telemetry: providerDispatchDidNotStart
            ? 'known-zero-before-dispatch'
            : 'unknown-after-failure',
        },
      )
    }
    if (this.meteredProviderAttempts === 0) {
      await meterRuntimeOwnedProviderAttempt(
        scope,
        withBudgetResources(refused ? zeroSpend() : this.unreportedTurn(), scope.budget, refused),
        this.nextProviderEvidence(),
        {
          role: 'driver',
          runtime: executor.runtime,
          telemetry: refused ? 'known-zero-before-dispatch' : 'unknown-after-failure',
        },
      )
    }
    const attempts = runtimeOwnedExecutorProviderEvidence(executor)?.attempts
    const provenNotStarted =
      refused ||
      (attempts !== undefined &&
        attempts.length > 0 &&
        attempts.every((attempt) => attempt.providerDispatch === 'not_started'))
    if (scope.budget.resources !== undefined && !provenNotStarted) {
      await meterRuntimeOwnedAccounting(scope, withBudgetResources(zeroSpend(), scope.budget), {
        role: 'driver',
        runtime: executor.runtime,
        telemetry: 'unknown-after-failure',
      })
    }
  }
}
