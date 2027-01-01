import type { AgentProfile } from '@tangle-network/agent-interface'
import { ValidationError } from '../../errors'
import { resolveAgentEnvironmentProvider } from '../environment-provider/provider-registry'
import type { HarnessTranscriptCapture } from '../harness-transcript'
import { lastOf } from './cut-text'
import { harnessTurnFailure } from './driver-execution-attempt'
import { scopeEnvironmentPlace } from './environment-places'
import { errorText } from './error-message'
import { createActivityLog, type ExecutorProgress } from './progress'
import {
  giveBackScopeRetainedOwnerEnvironment,
  leaveScopeOwnerEnvironment,
  releaseScopeRetainedOwnerForSeatPause,
  scopeOwnerEnvironmentElsewhere,
} from './retained-owner-seat-switch'
import {
  bindScopeRetainedOwnerProvider,
  consumeScopeRetainedOwnerResult,
  prepareScopeRetainedOwnerSeatSwitch,
  reconcileScopeRetainedOwnerEnvironment,
  scopeRetainedOwnerJournalRoot,
  scopeRetainedOwnerResult,
} from './retained-scope-owner'
import { sleepScopeWait } from './run-parking'
import {
  bindReusableExecutorExecutionId,
  captureReusableExecutorConfig,
  createExecutor,
  type ExecutorConfig,
} from './runtime'
import { restoreScopeOwnerAcceptedExecution } from './scope'
import { pauseScopeSeatAdmission } from './scope-capabilities'
import {
  type ActiveSeat,
  executionSeatStages,
  markSeatSwitchRefused,
  SEAT_RECHECK_MS,
  SeatChain,
  SeatPauseError,
  type SeatSegment,
  type SelectSeat,
  seatExecutionProfile,
  type UseProfilePrimarySeat,
} from './seat-chain'
import type { DriverSessionState } from './supervise-driver-session'
import { managerExecutorConfig } from './supervise-profile-admission'
import { type DriveHarness, providerVisibleProfile } from './supervisor-agent'
import type {
  ExecutorFactory,
  ExecutorProgressEvent,
  ExecutorResult,
  Scope,
  SpawnJournal,
} from './types'

/** How a harness-brained manager with authored seats picks, journals, and pauses its seat. */
export interface ManagerSeatSelection {
  readonly select: SelectSeat
  readonly useProfilePrimarySeat?: UseProfilePrimarySeat
  readonly journal: SpawnJournal
  readonly rootId: string
  readonly onSegment: (
    nodeId: string,
    segment: SeatSegment,
    phase: 'started' | 'ended',
  ) => Promise<void>
  readonly onPause: (
    nodeId: string,
    resumeAt: string,
    phase: 'paused' | 'resumed',
    detail?: string,
  ) => Promise<void>
}

type DriveArgs = Parameters<DriveHarness>[0]

/** The profile the provider sees for `profile`, run on `seat` when one is active. */
export function seatProviderProfile(
  profile: AgentProfile,
  seat: ActiveSeat | undefined,
): AgentProfile {
  return providerVisibleProfile(seat ? seatExecutionProfile(profile, seat.stage) : profile)
}

/** Restore a committed owner turn's evidence and consume it, so no later drive replays it. */
export async function restoreAcceptedOwnerTurn(scope: Scope<unknown>): Promise<void> {
  await restoreScopeOwnerAcceptedExecution(scope)
  consumeScopeRetainedOwnerResult(scope)
}

/** What a harness handoff tells the next harness about the turn the previous one committed. */
export function committedTranscriptDigest(artifact: ExecutorResult<unknown> | undefined): string {
  if (artifact === undefined)
    return 'Prior committed transcript: no bounded turn content was captured.'
  const out = artifact.out
  if (out === null || typeof out !== 'object') {
    return `Prior committed transcript ref: ${artifact.outRef}; no structured turn content was captured.`
  }
  const record = out as { content?: unknown; events?: unknown }
  const events = Array.isArray(record.events) ? record.events : []
  const kinds = events.slice(-16).flatMap((event) => {
    if (event === null || typeof event !== 'object') return []
    const kind = (event as { type?: unknown }).type
    return typeof kind === 'string' ? [kind.slice(0, 80)] : []
  })
  const content = typeof record.content === 'string' ? lastOf(record.content, 4_000) : ''
  return [
    `Prior committed transcript ref: ${artifact.outRef}; ${events.length} events captured.`,
    ...(kinds.length > 0 ? [`Recent event kinds: ${kinds.join(', ')}.`] : []),
    ...(content ? [`Last captured answer excerpt: ${content}`] : []),
  ].join('\n')
}

const providerName = (backend: ExecutorConfig): string | undefined =>
  backend.backend === 'provider'
    ? resolveAgentEnvironmentProvider(backend.provider, backend.registry).name
    : undefined

/** Bind the manager's retained environment to the provider of `backend`. */
function bindOwnerAt(
  scope: Scope<unknown>,
  { provider, registry }: Extract<ExecutorConfig, { backend: 'provider' }>,
): void {
  const there = resolveAgentEnvironmentProvider(provider, registry)
  bindScopeRetainedOwnerProvider(scope, scopeEnvironmentPlace(scope)?.provider(there) ?? there)
}

/**
 * One harness-brained manager across its drives: the backend it is bound to, the seat it runs on,
 * what its harness has been doing, and the newest capture of its own session.
 */
export class ManagerDriveSession {
  readonly state: DriverSessionState
  baseFactory!: ExecutorFactory<unknown>
  ownerRuntime!: string
  activeSeat: ActiveSeat | undefined
  /** Set by a seat switch that replaced the environment, for the drive that follows it. */
  switchedProviderCheckpointAt: string | undefined
  private seatChain: SeatChain | undefined
  // What the harness has been doing, from streamed progress events: an executor with no activity
  // log of its own (a provider) otherwise reads idle (a director mid-turn read `turns: 0`,
  // `stalled: true`).
  private readonly driveActivity = createActivityLog()
  // The manager's own harness session, as the attempts before the newest one captured it.
  private managerTranscript: HarnessTranscriptCapture | undefined

  constructor(backend: ExecutorConfig, executionId: string) {
    const capturedBackend = managerExecutorConfig(
      captureReusableExecutorConfig(backend, 'driveHarnessFromBackend'),
    )
    this.state = {
      boundBackend: bindReusableExecutorExecutionId(capturedBackend, executionId),
      activeExecutor: undefined,
      lastExecutor: undefined,
      managerArtifact: undefined,
      driveTurns: 0,
    }
    this.bind(this.state.boundBackend)
  }

  /** Bind the manager to `backend`: its executor factory and the runtime its receipts name. */
  private bind(backend: ExecutorConfig): void {
    this.state.boundBackend = backend
    this.baseFactory = createExecutor(backend)
    this.ownerRuntime =
      backend.backend === 'provider' ? (backend.runtime ?? providerName(backend)!) : 'cli'
  }

  /** The environment provider it runs on now. */
  get providerName(): string | undefined {
    return providerName(this.state.boundBackend)
  }

  readonly noteDriveProgress = (event: ExecutorProgressEvent): void => {
    const at = Date.now()
    const { driveActivity } = this
    if (event.kind === 'tool_call') {
      driveActivity.push({ at, kind: 'tool', label: event.toolName })
    } else if (event.kind === 'tool_result') {
      driveActivity.push({
        at,
        kind: 'tool',
        label: event.toolName,
        ...(event.status === undefined ? {} : { status: event.status }),
      })
    } else if (event.kind === 'text_delta' || event.kind === 'reasoning_delta') {
      const last = driveActivity.last()
      // One note per stretch of model output, refreshed every 30 s, so deltas cannot flood the ring.
      if (last === undefined || last.kind !== 'turn' || at - last.at > 30_000) {
        driveActivity.push({ at, kind: 'turn', label: 'model output' })
      }
    }
  }

  // Read the newest executor live until its independent capture settles. Earlier attempts keep
  // their own receipts, so a successful capture cannot substitute for a missing later turn.
  readonly keepTranscript = (capture: HarnessTranscriptCapture | undefined): void => {
    if (capture !== undefined) this.managerTranscript = capture
  }

  /** The newest attempt's capture, including its explicit failure. */
  harnessTranscript(): HarnessTranscriptCapture | undefined {
    const latest = this.state.lastExecutor?.harnessTranscript?.()
    return latest ?? this.managerTranscript
  }

  progress(): ExecutorProgress {
    const fromExecutor = this.state.activeExecutor?.progress?.()
    const own = this.driveActivity.read()
    const recentActivity = [...(fromExecutor?.recentActivity ?? []), ...own]
      .sort((a, b) => a.at - b.at)
      .slice(-12)
    return {
      ...fromExecutor,
      turns: Math.max(fromExecutor?.turns ?? 0, this.state.driveTurns),
      ...(recentActivity.length > 0 ? { recentActivity } : {}),
    }
  }

  async closeSeatSegment(reason: 'completed' | 'failed' | 'cancelled' | 'paused'): Promise<void> {
    await this.seatChain?.close(reason)
  }

  /**
   * Put a manager with authored seats on its seat for this drive: the first one, or the next one
   * after a typed usage limit, binding the manager to that seat's backend.
   */
  async selectSeat(
    { authoredProfile, scope, reentry }: DriveArgs,
    seatSelection: ManagerSeatSelection | undefined,
    executionId: string,
    now: () => number,
  ): Promise<void> {
    const stages = executionSeatStages(authoredProfile, seatSelection?.useProfilePrimarySeat)
    if (stages === undefined) return
    if (!seatSelection)
      throw new ValidationError('AgentProfile.seats requires SuperviseOptions.selectSeat')
    if (this.activeSeat === undefined) {
      // After a coordinator crash following a committed failed turn, restore that outcome before
      // selecting a replacement; no new seat starts while the old call is in doubt.
      const accepted = await scopeRetainedOwnerResult(scope)
      const failure =
        accepted === undefined ? undefined : harnessTurnFailure(this.ownerRuntime, accepted)
      if (failure !== undefined) {
        await restoreAcceptedOwnerTurn(scope)
        this.state.managerArtifact = accepted
        throw failure
      }
    }
    const seatJournalRoot = scopeRetainedOwnerJournalRoot(scope) ?? seatSelection.rootId
    this.seatChain ??= new SeatChain(
      authoredProfile,
      scope.view.root,
      seatJournalRoot,
      seatSelection.journal,
      seatSelection.select,
      now,
      (segment, phase) => seatSelection.onSegment(scope.view.root, segment, phase),
      async (selection, previous, resumedFromQuota) => {
        if (!previous) return
        if (previous.seat === selection.seat) {
          if (resumedFromQuota && !selection.nativeTurnGrant) {
            // A restarted run is still bound to its first provider. This seat can be at another.
            if (
              selection.backend.backend === 'provider' &&
              providerName(selection.backend) !== this.providerName
            ) {
              bindOwnerAt(scope, selection.backend)
            }
            const prior = await reconcileScopeRetainedOwnerEnvironment(scope, 'seat-reset')
            if (prior.state === 'lost' && prior.checkpointId)
              return { sourceEnvironmentId: prior.environmentId, checkpointId: prior.checkpointId }
          }
          return
        }
        // Only a granted native turn continues in the old environment; any other seat change
        // starts in a new one.
        const sameEnvironment =
          selection.nativeTurnGrant === true &&
          previous.provider === selection.stage.provider &&
          previous.harness === selection.stage.harness
        try {
          const elsewhere = await scopeOwnerEnvironmentElsewhere(scope)
          if (elsewhere !== undefined) {
            const { backend } = selection
            if (backend.backend === 'provider' && providerName(backend) === elsewhere.provider)
              bindOwnerAt(scope, backend)
            else {
              await leaveScopeOwnerEnvironment(scope, elsewhere)
              return
            }
          }
          // An environment the provider does not confirm running cannot be checkpointed. It is
          // retired as it is, and the new one restores the newest checkpoint it left.
          if (
            !sameEnvironment &&
            (await reconcileScopeRetainedOwnerEnvironment(scope, 'running')).state === 'lost'
          )
            return
          const checkpointAt = await prepareScopeRetainedOwnerSeatSwitch(
            scope,
            sameEnvironment ? 'same-environment' : 'replace-environment',
          )
          // Another environment provider cannot restore it: the manager is told its files are gone.
          const from = elsewhere?.provider ?? this.providerName
          if (!sameEnvironment && providerName(selection.backend) === from)
            this.switchedProviderCheckpointAt = checkpointAt
        } catch (error) {
          scope.signal.throwIfAborted()
          // A seat switch never ends a run; zro-game-20261104b ended 11 h in when its box refused
          // this checkpoint. Wait and ask again; a seat that resets first needs no switch.
          throw new SeatPauseError(
            new Date(now() + SEAT_RECHECK_MS).toISOString(),
            `seat switch waits: ${errorText(error instanceof Error ? error.message : error)}`,
          )
        }
      },
      stages,
    )
    const usageLimit =
      reentry?.reason.reason === 'upstream-unavailable' &&
      reentry.reason.signal === 'subscription-usage-limit'
    if (this.activeSeat !== undefined && !usageLimit && !this.seatChain.needsAdmission()) return
    const activeSeat = await this.nextSeat(
      this.seatChain,
      scope,
      seatSelection,
      seatJournalRoot,
      usageLimit,
      now,
    ).catch((error: unknown) => {
      // The chain refused to move off the seat its usage limit ended, and this session keeps that
      // seat. Marked, the retry loop waits for the limit's reset instead of driving the seat now:
      // elliptic-grh-open-20261126a spent attempts 1-26 alternating the 429 and this refusal
      // before its reset (spawn journal rows 130-300).
      if (usageLimit && this.activeSeat !== undefined) markSeatSwitchRefused(error)
      throw error
    })
    this.activeSeat = activeSeat
    this.bind(
      bindReusableExecutorExecutionId(
        managerExecutorConfig(
          captureReusableExecutorConfig(
            {
              ...activeSeat.backend,
              // Let the supervisor see a terminal typed usage limit. The provider executor's
              // default unavailable loop would otherwise retry this seat inside one invocation.
              unavailablePause: false,
            },
            'selectSeat',
          ),
        ),
        `${executionId}:segment:${activeSeat.segmentIndex}`,
      ),
    )
  }

  /** The next seat the chain grants, waiting out every pause the chain is exhausted until. */
  private async nextSeat(
    seatChain: SeatChain,
    scope: Scope<unknown>,
    seatSelection: ManagerSeatSelection,
    seatJournalRoot: string,
    usageLimit: boolean,
    now: () => number,
  ): Promise<ActiveSeat> {
    const events = (await seatSelection.journal.loadTree(seatJournalRoot)) ?? []
    const root = scope.view.root
    const paused = [...events]
      .reverse()
      .find(
        (event) =>
          event.id === root &&
          (event.kind === 'seat-paused' ||
            (event.kind === 'seat-segment' && event.phase === 'started')),
      )
    // The pause this node is in, if any: a recheck that finds the same reset writes no second row.
    let pausedUntil = paused?.kind === 'seat-paused' ? paused.resumeAt : undefined
    let afterRecheck = pausedUntil !== undefined && Date.parse(pausedUntil) <= now()
    let resumeAdmission: (() => Promise<void>) | undefined
    let lent: { withdraw(): Promise<void> } | undefined
    for (;;) {
      try {
        const seat = await seatChain.next(usageLimit && !afterRecheck, afterRecheck)
        await resumeAdmission?.()
        await lent?.withdraw()
        this.activeSeat = seat
        if (afterRecheck) await seatSelection.onPause(root, '', 'resumed')
        return seat
      } catch (error) {
        if (!(error instanceof SeatPauseError)) throw error
        resumeAdmission = await pauseScopeSeatAdmission(scope, error.resumeAt, error.detail)
        // Retire only through the existing receipt-backed path; a retained box still backs
        // its unmeasured physical resource channels while its model seat is unavailable.
        await releaseScopeRetainedOwnerForSeatPause(scope, error.resumeAt).catch(() => undefined)
        resumeAdmission = await pauseScopeSeatAdmission(scope, error.resumeAt, error.detail)
        // A release that failed is tried again whenever another worker waits for the place.
        lent ??= scopeEnvironmentPlace(scope)?.lend(() =>
          giveBackScopeRetainedOwnerEnvironment(scope, `seat paused until ${error.resumeAt}`),
        )
        if (error.resumeAt !== pausedUntil) {
          pausedUntil = error.resumeAt
          await seatSelection.journal.appendEvent(seatJournalRoot, {
            kind: 'seat-paused',
            id: root,
            resumeAt: error.resumeAt,
            ...(error.detail === undefined ? {} : { detail: error.detail }),
            seq: Date.parse(error.resumeAt),
            at: new Date(now()).toISOString(),
          })
          await seatSelection.onPause(root, error.resumeAt, 'paused', error.detail)
        }
        // A paused manager has no seat to act with: nothing before the reset rechecks the chain. An
        // aborted scope returns every wait at once, and re-selecting then wrote one pause of
        // magnetar-rust-sandbox-20261102a 2,382 times. The timer runs on the wall clock, not `now`.
        const wakeAt = Date.now() + Math.max(0, Date.parse(error.resumeAt) - now())
        while (Date.now() < wakeAt) {
          scope.signal.throwIfAborted()
          await sleepScopeWait(scope, wakeAt - Date.now(), scope.signal, 'seat-wait')
        }
        afterRecheck = true
      }
    }
  }
}
