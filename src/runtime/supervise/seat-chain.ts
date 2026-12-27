import {
  type AgentProfile,
  agentProfileSeatSchema,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { ValidationError } from '../../errors'
import { causeChain, errorHttpStatus, errorProperty, errorRetryAfterMs } from './error-message'
import { WorkerHandInUnavailableError } from './retained-executor'
import { unusableEnvironmentIds } from './retained-owner-evidence'
import type { ExecutorConfig } from './runtime'
import type { NodeId, SpawnEvent, SpawnJournal } from './types'
import { placementRefusal, reportedResetAt } from './upstream-unavailable'

/** A stage is authored in the immutable profile. A selection is a concrete, private placement. */
export type SeatStage = Readonly<NonNullable<AgentProfile['seats']>[number]>

export interface SeatSegment {
  readonly seat: string
  readonly harness: string
  readonly provider: string
  readonly model: string
  readonly startedAt: string
  readonly endedAt?: string
  readonly reason?: 'usage-limit' | 'completed' | 'failed' | 'cancelled' | 'paused'
}

export interface SeatSelectionInput {
  readonly profile: AgentProfile
  readonly nodeId: string
  readonly stage: SeatStage
  readonly stageIndex: number
  readonly segmentIndex: number
  readonly excludedSeatIds: readonly string[]
  readonly previous?: Pick<SeatSegment, 'seat' | 'harness' | 'provider' | 'model'>
  /** Last admitted environment that is not destroyed, terminal or retired. Check live capability before reuse. */
  readonly retainedEnvironmentId?: string
  /** This selection must grant a different credential on the retained native session. Never
   *  without `retainedEnvironmentId`: a seat with no environment to continue starts in a new one. */
  readonly requiresNativeTurnGrant: boolean
  /** Rebind the exact prior seat after a restart or hand-in, never choose another implicitly. */
  readonly resumeSeatId?: string
}

export type SeatSelection =
  | {
      readonly seat: string
      readonly backend: Extract<ExecutorConfig, { backend: 'provider' }>
      /** Lab verified that this backend can grant the selected seat on an existing native session. */
      readonly nativeTurnGrant?: true
    }
  | {
      readonly resumeAt: string
      /** The broker confirmed account exhaustion. A suggested recheck is not a known reset. */
      readonly usageLimit?: { readonly resetAt?: string }
    }

/** The caller owns account eligibility and credential resolution; Runtime owns the chain order. */
export type SelectSeat = (input: SeatSelectionInput) => Promise<SeatSelection>

/** Whether the host should select the exact primary seat of a profile with no authored seat chain. */
export type UseProfilePrimarySeat = (profile: Readonly<AgentProfile>) => boolean

const nativeSeatRemedies = new Map([
  [
    'NATIVE_SEAT_RETAINED_ENVIRONMENT_REQUIRED',
    'A native continuation needs its retained environment.',
  ],
  [
    'NATIVE_SEAT_RETAINED_ENVIRONMENT_NOT_RUNNING',
    'Wait for the retained environment to finish starting.',
  ],
  [
    'NATIVE_SEAT_RETAINED_ENVIRONMENT_ENDED',
    'The retained environment ended. Restore from a verified checkpoint before continuing.',
  ],
  [
    'NATIVE_SEAT_GRANT_UNAVAILABLE',
    'The retained environment cannot grant this native seat. Use an authorized fresh environment or wait for the original seat.',
  ],
])

/** Normalize only failures from seat selection. A legacy SDK returned a generic capability
 * error for these two operations. Its ambiguous running-environment refusal stays unclassified. */
function nativeSeatSelectionError(error: unknown): unknown {
  for (const link of causeChain(error)) {
    if (!(link instanceof Error)) continue
    const reported: unknown = Object.getOwnPropertyDescriptor(link, 'code')?.value
    let code = typeof reported === 'string' ? reported : undefined
    if (!code || !nativeSeatRemedies.has(code)) {
      if ((code !== undefined && code !== 'UNSUPPORTED') || errorHttpStatus(link) !== 501) continue
      const message = errorProperty(link, 'message')
      if (message === 'The retained environment cannot grant this native seat')
        code = 'NATIVE_SEAT_GRANT_UNAVAILABLE'
      else if (message === 'Native seat continuation requires a retained environment')
        code = 'NATIVE_SEAT_RETAINED_ENVIRONMENT_REQUIRED'
      else continue
    }
    const kind = code === 'NATIVE_SEAT_RETAINED_ENVIRONMENT_NOT_RUNNING' ? 'infra' : 'caller'
    return Object.assign(new Error(nativeSeatRemedies.get(code), { cause: error }), {
      failure: { kind, code },
    })
  }
  return error
}

/** How often a pause with no known reset asks again, the account cache's cadence. */
export const SEAT_RECHECK_MS = 120_000

/** No seat can start before `resumeAt`: the chain is exhausted, or `detail` says why not. */
export class SeatPauseError extends Error {
  readonly resumeAt: string
  readonly detail: string | undefined
  constructor(resumeAt: string, detail?: string) {
    super(`${detail ?? 'authored subscription seat chain exhausted'}; resume at ${resumeAt}`)
    this.name = 'SeatPauseError'
    this.resumeAt = resumeAt
    this.detail = detail
  }
}

const refusedSwitches = new WeakSet<object>()

/**
 * Mark `error` as the chain's refusal to move a node off the seat a usage limit ended. The error
 * itself is kept as thrown. The node still holds that seat, so the retry loop waits for the
 * limit's declared reset before it drives the seat again.
 */
export function markSeatSwitchRefused(error: unknown): void {
  if (typeof error === 'object' && error !== null) refusedSwitches.add(error)
}

/** Whether `error`, or a cause of it, is a seat switch the chain refused after a usage limit. */
export const isSeatSwitchRefusal = (error: unknown): boolean =>
  causeChain(error).some((cause) => refusedSwitches.has(cause))

export interface ActiveSeat {
  readonly seat: string
  readonly stageIndex: number
  readonly segmentIndex: number
  readonly stage: SeatStage
  readonly backend: Extract<ExecutorConfig, { backend: 'provider' }>
  readonly nativeTurnGrant?: true
  /** The completed predecessor, if this segment changed a seat. */
  readonly previous?: Pick<SeatSegment, 'seat' | 'harness' | 'provider' | 'model'>
}

export const MANAGED_SEAT_CHANGED =
  'the selected managed worker seat or coordination authority changed'

/** A returned hand-in is an assignment to the original account at its original profile stage. */
export type HandInSeat = Pick<ActiveSeat, 'stageIndex' | 'stage' | 'seat'>

function exhaustedHandInSeat(now: number, resetAt?: number): WorkerHandInUnavailableError {
  const reset = resetAt !== undefined && resetAt > now ? new Date(resetAt) : undefined
  return new WorkerHandInUnavailableError(
    'The original managed worker account has no usage left.' +
      (reset && Number.isFinite(reset.getTime())
        ? ` Its usage resets at ${reset.toISOString()}.`
        : ''),
  )
}

const stageSeatKey = (segment: { stageIndex: number; seat: string }) =>
  `${segment.stageIndex}:${segment.seat}`

/** One logical node's durable chain. The spawn journal is the sole transition authority. */
export class SeatChain {
  private observedThrough = -1
  /** An exhausted binding needs a positive selection until its producer-declared reset. */
  private exhaustedUntil = 0

  needsAdmission(): boolean {
    return this.now() < this.exhaustedUntil
  }

  constructor(
    private readonly profile: AgentProfile,
    private readonly nodeId: NodeId,
    private readonly rootId: NodeId,
    private readonly journal: SpawnJournal,
    private readonly select: SelectSeat,
    private readonly now: () => number = Date.now,
    private readonly onSegment?: (
      segment: SeatSegment,
      phase: 'started' | 'ended',
    ) => Promise<void>,
    private readonly beforeStart?: (
      selection: ActiveSeat,
      previous: Pick<SeatSegment, 'seat' | 'harness' | 'provider' | 'model'> | undefined,
      resumedFromQuota: boolean,
    ) => Promise<Extract<SpawnEvent, { kind: 'seat-segment' }>['resumeCheckpoint']>,
    private readonly stages: readonly SeatStage[] | undefined = authoredSeatStages(profile),
    private readonly handIn?: { readonly seat: HandInSeat; readonly environmentId?: string },
  ) {}

  private async selectStage(input: SeatSelectionInput): Promise<SeatSelection | undefined> {
    try {
      const selected = await this.select(input)
      if (this.handIn && 'seat' in selected && selected.seat !== this.handIn.seat.seat)
        throw new WorkerHandInUnavailableError(MANAGED_SEAT_CHANGED)
      return checkedSeatSelection(input.stage, selected)
    } catch (error) {
      // The Sandbox SDK throws when account selection confirms exhaustion without a reset or
      // recheck time. This still exhausts the stage and admits no model execution.
      if (error instanceof Error) {
        const status = errorHttpStatus(error)
        const code = Object.getOwnPropertyDescriptor(error, 'code')?.value
        const reason = Object.getOwnPropertyDescriptor(error, 'reason')?.value
        if (
          this.handIn &&
          code === 'upstream_unavailable' &&
          (reason === 'busy' || reason === 'held')
        ) {
          const now = this.now()
          const retryAt = reportedResetAt(error, now)
          const at = retryAt && retryAt > now ? retryAt : now + SEAT_RECHECK_MS
          throw new SeatPauseError(new Date(at).toISOString())
        }
        if (
          (status === 429 || status === 503) &&
          code === 'provider_quota_exhausted' &&
          reason === 'exhausted'
        ) {
          if (this.handIn) {
            const now = this.now()
            throw exhaustedHandInSeat(
              now,
              reportedResetAt(error, now, { includeRetryAfter: false }),
            )
          }
          return undefined
        }
      }
      const capacity = this.handIn && placementRefusal(error)
      if (capacity) {
        const delay = Math.max(SEAT_RECHECK_MS, errorRetryAfterMs(capacity) ?? 0)
        throw new SeatPauseError(new Date(this.now() + delay).toISOString())
      }
      throw nativeSeatSelectionError(error)
    }
  }

  async next(afterUsageLimit = false, afterRecheck = false): Promise<ActiveSeat> {
    const stages = this.stages
    if (!stages) throw new ValidationError('SeatChain requires an admitted seat plan')
    const pinned = this.handIn?.seat
    if (
      pinned &&
      (!stages[pinned.stageIndex] ||
        canonicalCandidateDigest(stages[pinned.stageIndex]) !==
          canonicalCandidateDigest(pinned.stage))
    )
      throw new WorkerHandInUnavailableError(MANAGED_SEAT_CHANGED)
    const allEvents = await loadNodeEvents(this.journal, this.rootId, this.nodeId)
    const events = allEvents.filter(
      (event): event is Extract<SpawnEvent, { kind: 'seat-segment' }> =>
        event.kind === 'seat-segment',
    )
    // Destroyed, terminal or retired: the provider cannot continue a native session there.
    const unusable = unusableEnvironmentIds(allEvents)
    let admittedEnvironmentId: string | undefined
    const resets = new Map<string, number>()
    let segmentSeat: string | undefined
    let currentRefusalReset: number | undefined
    for (const event of allEvents) {
      if (event.kind === 'seat-segment' && event.phase === 'started') {
        segmentSeat = stageSeatKey(event)
        currentRefusalReset = undefined
      }
      if (
        event.kind === 'driver-attempt' &&
        event.record.unavailableSignal === 'subscription-usage-limit'
      ) {
        const at = Date.parse(event.at)
        const reset = reportedResetAt(event.record, at, { includeRetryAfter: !pinned })
        // A new refusal without advice cannot borrow an older window's reset on the same seat.
        currentRefusalReset = reset !== undefined && reset > at ? reset : undefined
        if (segmentSeat !== undefined && currentRefusalReset !== undefined) {
          resets.set(segmentSeat, Math.max(resets.get(segmentSeat) ?? 0, currentRefusalReset))
        }
      }
      if (event.kind === 'execution-admitted' && event.admission.phase === 'environment') {
        admittedEnvironmentId = event.admission.environmentId
      }
    }
    const retainedEnvironmentId =
      admittedEnvironmentId !== undefined && !unusable.has(admittedEnvironmentId)
        ? admittedEnvironmentId
        : undefined
    const handInEnvironment = this.handIn?.environmentId
    if (
      handInEnvironment &&
      (unusable.has(handInEnvironment) ||
        (admittedEnvironmentId !== undefined && admittedEnvironmentId !== handInEnvironment))
    )
      throw new WorkerHandInUnavailableError(
        'the original managed worker environment or session changed',
      )
    await this.reconcile(events)
    const starts = events.filter((event) => event.phase === 'started')
    const last = starts.at(-1)
    const closed =
      last &&
      events.find((event) => event.phase === 'ended' && event.segmentIndex === last.segmentIndex)
    if (afterUsageLimit || closed?.reason === 'usage-limit') {
      this.exhaustedUntil = currentRefusalReset ?? Number.POSITIVE_INFINITY
    }
    if (last && !closed && afterUsageLimit) await this.end(last, 'usage-limit')
    if (pinned && (afterUsageLimit || closed?.reason === 'usage-limit'))
      throw exhaustedHandInSeat(this.now(), currentRefusalReset)
    const resume = last && !closed && !afterUsageLimit
    const segmentIndex = resume ? last.segmentIndex : (last?.segmentIndex ?? -1) + 1
    const firstStageIndex = pinned?.stageIndex ?? (afterRecheck ? 0 : (last?.stageIndex ?? 0))
    let earliestReset: number | undefined
    const end = pinned ? firstStageIndex + 1 : stages.length
    for (let stageIndex = firstStageIndex; stageIndex < end; stageIndex += 1) {
      const stage = stages[stageIndex]!
      const rebind =
        last &&
        stageIndex === last.stageIndex &&
        !afterUsageLimit &&
        closed?.reason !== 'usage-limit'
      // A fresh account check may admit a previously exhausted seat with no known reset.
      // A different seat's earlier recheck does not shorten this seat's own declared reset.
      const checkedAt = this.now()
      const excludedSeatIds = starts
        .filter(
          (event) =>
            event.stageIndex === stageIndex &&
            (!rebind || event.seat !== last.seat) &&
            (!afterRecheck || (resets.get(stageSeatKey(event)) ?? 0) > checkedAt),
        )
        .map((event) => event.seat)
      const prior = last
        ? { seat: last.seat, harness: last.harness, provider: last.provider, model: last.model }
        : pinned && {
            seat: pinned.seat,
            harness: pinned.stage.harness,
            provider: pinned.stage.provider,
            model: pinned.stage.model,
          }
      const preceding = resume ? starts.at(-2) : last
      // A native session continues only in its retained environment. Without one, the seat starts
      // in a new environment: asking for a grant there was refused every time.
      const changingRetainedSeat = Boolean(
        retainedEnvironmentId !== undefined &&
          preceding &&
          preceding.provider === stage.provider &&
          preceding.harness === stage.harness &&
          (!rebind || preceding.seat !== last.seat),
      )
      // Sandbox supports retained credential continuation for these two harnesses. A different
      // credential for any other harness requires independent admission and a fresh environment.
      const supportsNativeGrant = stage.harness === 'claude-code' || stage.harness === 'codex'
      const requiresNativeTurnGrant = changingRetainedSeat && supportsNativeGrant
      const selectionEnvironment =
        changingRetainedSeat && !supportsNativeGrant
          ? undefined
          : (retainedEnvironmentId ?? handInEnvironment)
      const resumeSeatId = pinned?.seat ?? (rebind ? last.seat : undefined)
      const selection = await this.selectStage({
        profile: this.profile,
        nodeId: this.nodeId,
        stage,
        stageIndex,
        segmentIndex,
        excludedSeatIds,
        requiresNativeTurnGrant,
        ...(selectionEnvironment === undefined
          ? {}
          : { retainedEnvironmentId: selectionEnvironment }),
        ...(prior === undefined ? {} : { previous: prior }),
        ...(resumeSeatId === undefined ? {} : { resumeSeatId }),
      })
      if (selection === undefined || 'resumeAt' in selection) {
        if (selection) {
          const reset = Date.parse(selection.resumeAt)
          if (pinned) {
            if (selection.usageLimit) {
              const now = this.now()
              throw exhaustedHandInSeat(
                now,
                reportedResetAt(selection.usageLimit, now, { includeRetryAfter: false }),
              )
            }
            // A broker can advertise when another session slot opens without claiming quota ran out.
            const now = this.now()
            throw new SeatPauseError(
              reset > now ? selection.resumeAt : new Date(now + SEAT_RECHECK_MS).toISOString(),
            )
          }
          earliestReset = earliestReset === undefined ? reset : Math.min(earliestReset, reset)
        }
        if (resume) break
        continue
      }
      if (rebind && selection.seat !== last.seat) {
        throw new ValidationError('selectSeat: resume changed the committed seat')
      }
      if (excludedSeatIds.includes(selection.seat)) {
        throw new ValidationError('selectSeat: selected an exhausted seat')
      }
      if (
        requiresNativeTurnGrant &&
        preceding &&
        preceding.seat !== selection.seat &&
        selection.nativeTurnGrant !== true
      ) {
        throw new ValidationError(
          'selectSeat: same-environment seat requires a verified native turn grant',
        )
      }
      const active: ActiveSeat = {
        seat: selection.seat,
        stageIndex,
        segmentIndex,
        stage,
        backend: selection.backend,
        ...(requiresNativeTurnGrant && selection.nativeTurnGrant === true
          ? { nativeTurnGrant: true }
          : {}),
        ...(preceding === undefined
          ? {}
          : {
              previous: {
                seat: preceding.seat,
                harness: preceding.harness,
                provider: preceding.provider,
                model: preceding.model,
              },
            }),
      }
      if (!resume) {
        const resumeCheckpoint = await this.beforeStart?.(
          active,
          prior,
          afterRecheck && closed?.reason === 'usage-limit',
        )
        const at = new Date(this.now()).toISOString()
        await this.journal.appendEvent(this.rootId, {
          kind: 'seat-segment',
          id: this.nodeId,
          segmentIndex,
          stageIndex,
          phase: 'started',
          ...(resumeCheckpoint ? { resumeCheckpoint } : {}),
          seat: selection.seat,
          harness: stage.harness,
          provider: stage.provider,
          model: stage.model,
          seq: segmentIndex,
          at,
        })
        await this.onSegment?.(
          {
            seat: selection.seat,
            harness: stage.harness,
            provider: stage.provider,
            model: stage.model,
            startedAt: at,
          },
          'started',
        )
        this.observedThrough = events.length
      }
      this.exhaustedUntil = 0
      return active
    }
    // A provider may know that quota is exhausted without publishing its reset, so this is not a
    // claimed reset time.
    const now = this.now()
    let nextCheck = earliestReset
    for (const seat of starts) {
      const reset = resets.get(stageSeatKey(seat)) ?? 0
      // The account selector excluded previously used seats. Each known reset is another
      // opportunity to ask for admission; without advice an unknown window gets the usual poll.
      if (earliestReset !== undefined && reset <= now) continue
      nextCheck = nextCheck === undefined ? reset : Math.min(nextCheck, reset)
    }
    const recheckAt = Math.max(nextCheck ?? 0, now + SEAT_RECHECK_MS)
    throw new SeatPauseError(new Date(recheckAt).toISOString())
  }

  async close(reason: 'completed' | 'failed' | 'cancelled' | 'paused'): Promise<void> {
    const events = (await loadNodeEvents(this.journal, this.rootId, this.nodeId)).filter(
      (event): event is Extract<SpawnEvent, { kind: 'seat-segment' }> =>
        event.kind === 'seat-segment',
    )
    await this.reconcile(events)
    const last = events.filter((event) => event.phase === 'started').at(-1)
    if (
      last &&
      !events.some((event) => event.phase === 'ended' && event.segmentIndex === last.segmentIndex)
    ) {
      await this.end(last, reason)
    }
  }

  private async end(
    start: Extract<SpawnEvent, { kind: 'seat-segment' }>,
    reason: 'usage-limit' | 'completed' | 'failed' | 'cancelled' | 'paused',
  ): Promise<void> {
    const at = new Date(this.now()).toISOString()
    await this.journal.appendEvent(this.rootId, { ...start, phase: 'ended', reason, at })
    await this.onSegment?.(
      {
        seat: start.seat,
        harness: start.harness,
        provider: start.provider,
        model: start.model,
        startedAt: start.at,
        endedAt: at,
        reason,
      },
      'ended',
    )
    this.observedThrough += 1
  }

  /** A crash may land between the authoritative journal append and observer delivery. On
   * reconstruction, deliver every unobserved boundary again; the observer projection folds
   * repeated boundaries by seat and start time, so a callback never decides execution identity. */
  private async reconcile(
    events: readonly Extract<SpawnEvent, { kind: 'seat-segment' }>[],
  ): Promise<void> {
    const starts = new Map<number, Extract<SpawnEvent, { kind: 'seat-segment' }>>()
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index]!
      if (event.phase === 'started') starts.set(event.segmentIndex, event)
      if (index <= this.observedThrough) continue
      const start = event.phase === 'started' ? event : starts.get(event.segmentIndex)
      if (!start) throw new ValidationError('seat segment ended without a committed start')
      await this.onSegment?.(
        {
          seat: start.seat,
          harness: start.harness,
          provider: start.provider,
          model: start.model,
          startedAt: start.at,
          ...(event.phase === 'ended' ? { endedAt: event.at, reason: event.reason } : {}),
        },
        event.phase,
      )
      this.observedThrough = index
    }
  }
}

/** Preserve the authored profile for identity; only the provider-facing copy changes stages. */
export function seatExecutionProfile(profile: AgentProfile, stage: SeatStage): AgentProfile {
  const { seats: _seats, ...withoutSeats } = profile as AgentProfile & { seats?: unknown }
  return {
    ...withoutSeats,
    harness: stage.harness as AgentProfile['harness'],
    ...(stage.tools === undefined ? {} : { tools: stage.tools }),
    ...(stage.permissions === undefined ? {} : { permissions: stage.permissions }),
    model: {
      ...profile.model,
      default: stage.model,
      provider: stage.provider,
      ...(stage.reasoningEffort === undefined ? {} : { reasoningEffort: stage.reasoningEffort }),
      ...(stage.credentialSource === undefined
        ? {}
        : { metadata: { ...profile.model?.metadata, credentialSource: stage.credentialSource } }),
    },
  } as AgentProfile
}

export function authoredSeatStages(profile: AgentProfile): readonly SeatStage[] | undefined {
  const seats = (profile as AgentProfile & { seats?: unknown }).seats
  if (seats === undefined) return undefined
  if (!Array.isArray(seats) || seats.length === 0) {
    throw new ValidationError('AgentProfile.seats must be a nonempty ordered chain')
  }
  return seats as SeatStage[]
}

export function executionSeatStages(
  profile: AgentProfile,
  useProfilePrimarySeat?: UseProfilePrimarySeat,
): readonly SeatStage[] | undefined {
  const authored = authoredSeatStages(profile)
  if (authored || useProfilePrimarySeat?.(profile) !== true) return authored
  const primary = parsePrimarySeatStage(profile)
  if (!primary.success) {
    throw new ValidationError('Seat selection requires a concrete profile harness and model', {
      cause: primary.error,
    })
  }
  return [primary.data]
}

/**
 * The stages a recorded seat segment of this profile ran on. A segment recorded for a profile
 * without authored seats proves its run placed the profile's inferred primary stage
 * (`executionSeatStages` with `useProfilePrimarySeat`), which a journal reader cannot re-ask.
 */
export function recordedSeatStages(profile: AgentProfile): readonly SeatStage[] | undefined {
  const authored = authoredSeatStages(profile)
  if (authored) return authored
  const primary = parsePrimarySeatStage(profile)
  return primary.success ? [primary.data] : undefined
}

function parsePrimarySeatStage(profile: AgentProfile) {
  return agentProfileSeatSchema.safeParse({
    harness: profile.harness,
    provider: profile.model?.provider,
    model: profile.model?.default,
    ...(profile.model?.reasoningEffort ? { reasoningEffort: profile.model.reasoningEffort } : {}),
    selector: { kind: 'all-eligible' },
  })
}

const USAGE_LIMIT_CODES = new Set([
  // A harness turn's outcome code for its exhausted subscription quota: the Sandbox sidecar's
  // `rate_limit_event rejected`, and the exact result agent-provider-tangle refuses with it.
  'provider_quota_exhausted',
  'subscription_usage_limit',
  'usage_limit_reached',
  'usage_limit_exceeded',
  'weekly_limit_reached',
  'session_limit_reached',
])

/** Normalize a native harness refusal into a typed limit. A plain HTTP 429 is insufficient. */
export function subscriptionUsageLimitSignal(failure: {
  readonly error: string
  readonly errorCode?: string
}): 'subscription-usage-limit' | undefined {
  if (failure.errorCode && USAGE_LIMIT_CODES.has(failure.errorCode.toLowerCase())) {
    return 'subscription-usage-limit'
  }
  // Native Codex and Claude Code often expose their limit only as an exact CLI stop message.
  // Claude Code reports exhausted extra-usage credits as "You've hit your monthly spend limit ·
  // raise it at https://claude.ai/settings/usage" (drew-gtr-pro). Codex writes the apostrophe as
  // U+2019: "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more
  // credits or try again at Dec 10th, 2026 7:51 AM." (real-work-benchmark-20261204a, every node).
  if (
    /\bYou['\u2019]ve hit your (?:usage|weekly|session|monthly spend) limit\b/iu.test(failure.error)
  ) {
    return 'subscription-usage-limit'
  }
  // The Z.ai Coding Plan (OpenCode, zai-coding-plan/*) states its rolling-window refusal only in words:
  // "Usage limit reached for 5 hour. Your limit will reset at ..." (drew-gtr-pro).
  if (
    /\bUsage limit reached for \d+ hours?\b|已达到\s*\d+\s*小时的使用上限/iu.test(failure.error)
  ) {
    return 'subscription-usage-limit'
  }
  return undefined
}

/** An ineligible or misconfigured account must never turn an authored stage into another model. */
function checkedSeatSelection(stage: SeatStage, selected: SeatSelection): SeatSelection {
  if ('resumeAt' in selected) {
    if (!Number.isFinite(Date.parse(selected.resumeAt))) {
      throw new ValidationError('selectSeat: resumeAt must be an ISO timestamp')
    }
    return selected
  }
  if (!selected.seat.trim()) throw new ValidationError('selectSeat: seat must be nonempty')
  if (stage.selector.kind === 'seat' && stage.selector.id !== selected.seat) {
    throw new ValidationError('selectSeat: selection does not match the authored seat')
  }
  if (selected.backend.backend !== 'provider') {
    throw new ValidationError('selectSeat: selection must use a provider backend')
  }
  return selected
}
