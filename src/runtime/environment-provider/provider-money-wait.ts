/**
 * A worker whose payer could not afford its turn waits for the money, for at most
 * `money-wait-seconds` from the first refusal.
 *
 * The first two refusals can be a refund that comes late, so it tries again after seconds. From the
 * third on its computer sleeps, where the provider can stop one and start it again with its files:
 * a sleeping computer costs nothing, and gives its environment place and its worker slot to another
 * worker. Each try wakes it and sends one turn, which the payer's router refuses before any model
 * runs. Where a computer cannot sleep, the worker waits only as long as its manager would, and for
 * an hour at most.
 *
 * A stop or a start without a clear answer leaves the computer `unsure`: it may run and be billed.
 * A refusal for money or for room is clear: it was not started.
 * It then keeps its place and its slot, the stop is asked for again, and no turn is sent before a
 * wake is confirmed.
 */

import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import { environmentMissing } from '../retained-interactive-lifecycle'
import { runtimeLimitMs } from '../runtime-limits'
import { runAbortable } from '../supervise/abortable'
import { endsWithItsRun } from '../supervise/deadline'
import { environmentPlaceOf, type EnvironmentRef } from '../supervise/environment-places'
import { errMessage, errorText } from '../supervise/error-message'
import type { RetainedExecutorContext, RetainedExecutorPause } from '../supervise/retained-executor'
import type { MoneyRefusal } from '../supervise/run-money'
import {
  DEFAULT_INITIAL_BACKOFF_MS,
  LONG_PAUSE_FIRST_MS,
  LONG_PAUSE_MAX_MS,
  refusedForRoom,
  unaffordableSignal,
  unavailablePauseMs,
} from '../supervise/upstream-unavailable'
import { type WorkerSlotYield, workerSlotSeamKey } from '../supervise/worker-slots'
import { sleep } from '../util'
import type { ProviderExecutorScope } from './provider-executor-state'

/** Refusals that a late refund can explain. The computer stays awake for them. */
const SHORT_PAUSES = 2
/** How long the provider may take to stop a computer or to start it. */
const SWITCH_MS = 5 * 60_000

/** The longest wait with a computer that cannot sleep: it runs, and each hour costs money. The
 *  run's `money-wait-seconds` applies too. */
const AWAKE_WAIT_MS = 60 * 60_000

const CANNOT_SLEEP =
  'Its provider cannot let its computer sleep, so waiting costs money: the worker waits an hour ' +
  'at most, and less once no other agent of the run can give money back. Its computer and its ' +
  'files are then deleted'

/** The optional pair of an environment whose computer can stop and start again with its files. */
export type SleepingEnvironment = AgentEnvironment & {
  sleep?(options?: { readonly signal?: AbortSignal }): Promise<void>
  wake?(options?: { readonly signal?: AbortSignal }): Promise<void>
}

interface Computer {
  readonly at: EnvironmentRef
  sleep(signal: AbortSignal): Promise<void>
  wake(signal: AbortSignal): Promise<void>
}

/** What kept the turn from running, as its pause row names it. */
export interface RefusedTurn {
  readonly attempt: number
  readonly signal: string
  readonly cause: string
  readonly attemptMs: number
  readonly madeProgress: boolean
}

const iso = (ms: number): string => new Date(ms).toISOString()

export class MoneyWait {
  constructor(
    private readonly scope: ProviderExecutorScope,
    private readonly signal: AbortSignal,
  ) {}

  /** Wait after a refused turn. False ends the worker: the money is gone, or the time is up. */
  async after(
    turn: RefusedTurn,
    retention: RetainedExecutorContext,
    money: MoneyRefusal,
  ): Promise<boolean> {
    const computer = this.computer(this.scope.state.environment)
    return (await this.wait(turn, retention, money, computer)) === undefined
  }

  /** Go on with a wait that a restart cut while the computer slept. */
  async afterRestart(retention: RetainedExecutorContext): Promise<void> {
    const { moneyWait, refusedForMoney } = retention
    if (moneyWait?.keptEnvironment === undefined || refusedForMoney === undefined) return
    const at = moneyWait.keptEnvironment
    const { state, provider } = this.scope
    let found: SleepingEnvironment | undefined
    // A provider can start a stopped computer to answer a lookup, so only a wake asks for one, or a
    // stop that follows a failed wake.
    const lookup = async (signal: AbortSignal): Promise<SleepingEnvironment | undefined> => {
      found = (await provider.get?.(at.environmentId, { signal })) ?? undefined
      state.environment = found ?? state.environment
      return found
    }
    const computer: Computer = {
      at,
      sleep: async (signal) => (found ?? (await lookup(signal)))?.sleep?.({ signal }),
      wake: async (signal) => (await lookup(signal))?.wake?.({ signal }),
    }
    state.computer = 'stopped'
    state.harnessStopped = true
    // A recovered worker starts with a slot, past the bound if need be.
    this.lendPlace(computer)
    try {
      const left = waitEnd(Date.parse(moneyWait.since), computer) - (retention.now ?? Date.now)()
      await this.wake(computer, Math.max(SWITCH_MS, left))
    } catch (error) {
      this.throwIfAborted()
      const end = await this.wait(unwoken(error, 0), retention, refusedForMoney(false), computer)
      // The refused turn's result is the journal's, not this process's, so the end is an error.
      if (end !== undefined) throw new Error(end)
    }
    // Its next turn is not admitted yet, so nothing is left to reconcile.
    state.pending = false
  }

  /** Undefined once the turn may be tried again, else the line that ended the worker. */
  private async wait(
    turn: RefusedTurn,
    retention: RetainedExecutorContext,
    money: MoneyRefusal,
    computer: Computer | undefined,
  ): Promise<string | undefined> {
    const { state, provider } = this.scope
    const now = retention.now ?? Date.now
    const until = waitEnd(money.since, computer)
    const moneySince = iso(money.since)
    let last = turn
    try {
      // A computer that sleeps already was refused as often as it takes to let it sleep.
      const before = state.computer === 'awake' ? 0 : SHORT_PAUSES + 1
      for (let refusals = Math.max(money.inARow, before); ; refusals += 1) {
        const left = until - now()
        if (left <= 0 || (computer === undefined && money.answer === 'gone'))
          return await this.timeIsUp(last, retention, moneySince, computer)
        const sleeps = computer !== undefined && refusals > SHORT_PAUSES
        const wanted = this.pauseMs(sleeps ? refusals - SHORT_PAUSES : undefined, money.streak)
        const pauseMs = Math.min(wanted, left)
        const line = (computerNow: string): string =>
          `Waiting for the payer's money since ${moneySince}. ${computerNow}. ` +
          `Next try at ${iso(now() + pauseMs)}` +
          (Number.isFinite(until) ? `; without money it ends by ${iso(until)}.` : '.')
        const awake =
          computer === undefined ? CANNOT_SLEEP : 'Its computer runs on for a short wait'
        const note = line(sleeps ? 'Its computer sleeps with its files' : awake)
        state.waitingNote = note
        // Before the computer stops: a process that dies here leaves a wait that a resume goes on.
        const kept = sleeps ? { keptEnvironment: computer.at } : {}
        await retention.onPause?.({ ...last, pauseMs, moneySince, note, ...kept })
        if (sleeps && !(await this.sleep(computer)))
          state.waitingNote = line('Its provider did not confirm that its computer stopped')
        await this.pause(pauseMs, money)
        if (computer === undefined || state.computer === 'awake') return undefined
        try {
          await this.wake(computer, Math.max(SWITCH_MS, until - now()))
          return undefined
        } catch (error) {
          this.throwIfAborted()
          if (
            state.computer !== 'stopped' &&
            (await environmentMissing(provider, computer.at.environmentId, this.signal))
          )
            return await this.end(
              last,
              retention,
              'The computer of this worker is gone at its provider. The worker had waited for ' +
                `the payer's money since ${moneySince}.`,
            )
          last = unwoken(error, turn.attempt)
        }
      }
    } finally {
      state.waitingNote = undefined
    }
  }

  /** The next pause: long ones for a computer that sleeps, else short ones like a lead's, because a
   *  refund can come at any moment. */
  private pauseMs(asleepTry: number | undefined, streak: number): number {
    const policy = this.scope.options.unavailablePause || {}
    const { unavailablePauseMs: first, maxUnavailablePauseMs: max } = policy
    if (asleepTry !== undefined)
      return unavailablePauseMs(asleepTry, {
        unavailablePauseMs: first ?? LONG_PAUSE_FIRST_MS,
        maxUnavailablePauseMs: max ?? LONG_PAUSE_MAX_MS,
      })
    const short = Math.min(first ?? DEFAULT_INITIAL_BACKOFF_MS, DEFAULT_INITIAL_BACKOFF_MS)
    return unavailablePauseMs(streak, { ...policy, unavailablePauseMs: short })
  }

  /** The end of the wait. A computer that can sleep stays with the files, and the run's owner has
   *  it from here on. */
  private async timeIsUp(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    moneySince: string,
    computer: Computer | undefined,
  ): Promise<string> {
    const { state, ctx } = this.scope
    const line = `The payer has had no money for this worker since ${moneySince}`
    if (computer === undefined)
      return await this.end(
        last,
        retention,
        `${line}. It ended because its provider cannot let its computer sleep, and waiting there ` +
          'costs money. Its computer and its files are deleted.',
      )
    const slept = await this.sleep(computer)
    state.keptForItsFiles = true
    state.pending = false
    const { provider, environmentId } = computer.at
    const end = await this.end(
      last,
      retention,
      `${line}, the longest it waits. Its files are kept in environment ${environmentId} of ` +
        `${provider}, ${slept ? 'which sleeps' : 'which did not confirm its stop'}.`,
      {
        keptEnvironment: computer.at,
        // Without its refused turn's result here, a restarted worker stays open for a later resume.
        ...(state.artifact === undefined ? { moneySince } : {}),
      },
    )
    environmentPlaceOf(ctx)?.leave(computer.at)
    return end
  }

  /** Tell the owner why the worker ends, and settle it with that line before the refusal. */
  private async end(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    note: string,
    kept: Pick<RetainedExecutorPause, 'keptEnvironment' | 'moneySince'> = {},
  ): Promise<string> {
    const { state } = this.scope
    await retention.onPause?.({ ...last, pauseMs: 0, note, ...kept })
    const { artifact } = state
    if (artifact?.outcome !== undefined) {
      const error = `${note} ${artifact.outcome.error ?? ''}`.trim()
      state.artifact = { ...artifact, outcome: { ...artifact.outcome, error } }
    }
    return note
  }

  /** Pause, unless another agent of the run gives money back first. */
  private async pause(ms: number, money: MoneyRefusal): Promise<void> {
    const over = new AbortController()
    const waiting = AbortSignal.any([this.signal, over.signal])
    void money.returned(waiting).then(() => over.abort())
    await sleep(ms, waiting)
    over.abort()
    this.throwIfAborted()
  }

  /** A run that stops leaves the sleeping computer to its resume. A cancel or a deadline ends the
   *  worker, and the refused turn's committed result is its outcome. */
  private throwIfAborted(): void {
    const { state } = this.scope
    if (this.signal.aborted && endsWithItsRun(this.signal.reason)) state.pending = true
    this.signal.throwIfAborted()
  }

  private get slot(): WorkerSlotYield | undefined {
    return this.scope.ctx.seams?.[workerSlotSeamKey] as WorkerSlotYield | undefined
  }

  /** Ask for the stop until it is confirmed once. False when it is not. */
  private async sleep(computer: Computer): Promise<boolean> {
    const { state } = this.scope
    if (state.computer === 'stopped') return true
    state.computer = 'unsure'
    try {
      await this.within(SWITCH_MS, (signal) => computer.sleep(signal))
    } catch {
      this.throwIfAborted()
      return false
    }
    state.computer = 'stopped'
    state.harnessStopped = true
    this.lendPlace(computer)
    return true
  }

  /** Queue for a worker slot and then for a place, as every start does, and wake the computer. */
  private async wake(computer: Computer, withinMs: number): Promise<void> {
    const { state, ctx } = this.scope
    try {
      await this.within(withinMs, async (signal) => {
        await this.slot?.resume()
        await environmentPlaceOf(ctx)?.wake(computer.at, signal)
      })
    } catch (error) {
      // Its provider was not asked, so it still sleeps and gives back what it got or queues for.
      if (state.computer === 'stopped' && !this.signal.aborted) this.lendPlace(computer)
      throw error
    }
    const slept = state.computer === 'stopped'
    state.computer = 'unsure'
    try {
      await this.within(SWITCH_MS, (signal) => computer.wake(signal))
    } catch (error) {
      // Refused for money or for room, it was not started and sleeps on.
      const refused = unaffordableSignal(error) !== undefined || refusedForRoom(error)
      if (slept && refused && !this.signal.aborted) {
        state.computer = 'stopped'
        this.lendPlace(computer)
      }
      throw error
    }
    state.computer = 'awake'
  }

  private lendPlace(computer: Computer): void {
    environmentPlaceOf(this.scope.ctx)?.sleep(computer.at)
    this.slot?.pause()
  }

  private async within(ms: number, act: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const timeout = AbortSignal.timeout(Math.min(ms, 2 ** 31 - 1))
    const signal = AbortSignal.any([this.signal, timeout])
    await runAbortable(() => act(signal), signal, 'the computer did not answer in time')
  }

  /** The computer behind an environment that offers the whole pair. */
  private computer(environment: SleepingEnvironment | undefined): Computer | undefined {
    if (environment?.sleep === undefined || environment.wake === undefined) return undefined
    const pair = { sleep: environment.sleep, wake: environment.wake }
    return {
      at: { provider: this.scope.provider.name, environmentId: environment.id },
      sleep: (signal) => pair.sleep.call(environment, { signal }),
      wake: (signal) => pair.wake.call(environment, { signal }),
    }
  }
}

/** When a wait that began at `since` ends without money. */
const waitEnd = (since: number, computer: Computer | undefined): number =>
  since +
  Math.min(
    runtimeLimitMs('money-wait-seconds'),
    computer === undefined ? AWAKE_WAIT_MS : Number.POSITIVE_INFINITY,
  )

/** A computer that was not started again, whatever kept its provider from it. */
const unwoken = (error: unknown, attempt: number): RefusedTurn => ({
  attempt,
  signal: 'wake-refused',
  cause: errorText(errMessage(error)),
  attemptMs: 0,
  madeProgress: false,
})
