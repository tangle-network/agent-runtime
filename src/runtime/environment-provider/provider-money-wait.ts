/**
 * A worker whose payer could not afford its turn waits for the money, for at most
 * `money-wait-seconds` from the first refusal.
 *
 * The first two refusals can be a refund that comes late, so it tries again after seconds. From the
 * third on its computer sleeps, where the provider can stop one and start it again with its files:
 * a sleeping computer costs nothing, and gives its environment place and its worker slot to another
 * worker. Each try wakes it and sends one turn, which the payer's router refuses before any model
 * runs. Where a computer cannot sleep, the worker waits only as long as its manager would.
 */

import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import { environmentMissing } from '../retained-interactive-lifecycle'
import { runtimeLimitMs } from '../runtime-limits'
import { runAbortable } from '../supervise/abortable'
import { endsWithItsRun } from '../supervise/deadline'
import { environmentPlaceOf, type EnvironmentRef } from '../supervise/environment-places'
import { errMessage, errorText } from '../supervise/error-message'
import type { RetainedExecutorContext } from '../supervise/retained-executor'
import type { MoneyRefusal } from '../supervise/run-money'
import type { UsageEvent } from '../supervise/types'
import {
  DEFAULT_INITIAL_BACKOFF_MS,
  LONG_PAUSE_FIRST_MS,
  LONG_PAUSE_MAX_MS,
  placementRefusal,
  unaffordableSignal,
  unavailablePauseMs,
  unavailableResumeAt,
} from '../supervise/upstream-unavailable'
import { type WorkerSlotYield, workerSlotSeamKey } from '../supervise/worker-slots'
import { sleep } from '../util'
import type { ProviderExecutorScope } from './provider-executor-state'

/** Refusals that a late refund can explain. The computer stays awake for them. */
const SHORT_PAUSES = 2
/** How long the provider may take to stop a computer or to start it. */
const SWITCH_MS = 5 * 60_000

const CANNOT_SLEEP =
  'Its provider cannot let its computer sleep, so the computer runs on, only while another agent ' +
  'of the run works or a refund can still come'

/** The optional pair of an environment whose computer can stop and start again with its files. */
type SleepingEnvironment = AgentEnvironment & {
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
  /** When the provider said that the money comes back (epoch ms). */
  readonly resetAt?: number
}

const iso = (ms: number): string => new Date(ms).toISOString()

export class MoneyWait {
  /** When the wait began that the running turn is to end. */
  private since: number | undefined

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

  /** Go on with a wait that a restart cut. The computer may still sleep, so it is woken first. */
  async afterRestart(retention: RetainedExecutorContext | undefined): Promise<void> {
    if (retention?.moneySince === undefined || retention.refusedForMoney === undefined) return
    this.since = Date.parse(retention.moneySince)
    const { priorSession, admissions } = retention
    // An admitted turn was sent to a computer that was awake.
    if (priorSession === undefined || admissions.length > 0) return
    const { state, provider } = this.scope
    const { environmentId } = priorSession
    let found: SleepingEnvironment | null | undefined
    const computer: Computer = {
      at: { provider: provider.name, environmentId },
      sleep: async () => {},
      // A provider can start a stopped computer to answer a lookup, so the lookup is the wake.
      wake: async (signal) => {
        found = await provider.get?.(environmentId, { signal })
        await found?.wake?.({ signal })
        if (found) state.environment = found
      },
    }
    state.asleep = true
    try {
      await this.wake(computer, SWITCH_MS)
    } catch (error) {
      this.throwIfAborted()
      // Without the pair or a refusal by name, this is a lookup that failed, as in any recovery.
      if (found?.wake === undefined && !refusedByName(error)) {
        state.asleep = false
        return
      }
      const money = retention.refusedForMoney(false)
      const end = await this.wait(refusedWake(error, 0), retention, money, computer)
      // The refused turn's result is the journal's, not this process's, so the end is an error.
      if (end !== undefined) throw new Error(end)
    }
  }

  /** Pass a turn's events on, and tell the owner that the money is back once the model works. */
  async *untilServed<Ended extends { readonly madeProgress: boolean }>(
    turn: AsyncGenerator<UsageEvent, Ended>,
    attempt: number,
    retention: RetainedExecutorContext | undefined,
  ): AsyncGenerator<UsageEvent, Ended> {
    try {
      for (;;) {
        const next = await turn.next()
        const served = next.done
          ? next.value.madeProgress
          : next.value.kind === 'progress' && next.value.progress.kind === 'tool_call'
        if (served && this.since !== undefined) {
          const line = `The payer has money again, after a wait since ${iso(this.since)}.`
          this.since = undefined
          await retention?.onPause?.(lastRow(attempt, line))
        }
        if (next.done) return next.value
        yield next.value
      }
    } finally {
      await turn.return(undefined as never)
    }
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
    const until = money.since + runtimeLimitMs('money-wait-seconds')
    this.since = money.since
    let last = turn
    try {
      // A computer that sleeps already was refused as often as it takes to let it sleep.
      for (let refusals = Math.max(money.inARow, state.asleep ? SHORT_PAUSES + 1 : 0); ; ) {
        const moneySince = iso(money.since)
        const left = until - now()
        if (left <= 0) return await this.timeIsUp(last, retention, moneySince, computer)
        if (computer === undefined && money.answer === 'gone')
          return await this.end(
            last,
            retention,
            `The payer has had no money for this worker since ${moneySince}. Its provider cannot ` +
              'let its computer sleep, so it waited no longer.',
          )
        const reset =
          computer === undefined ? undefined : unavailableResumeAt(last.resetAt, Date.now())
        const sleeps = computer !== undefined && (refusals > SHORT_PAUSES || reset !== undefined)
        const wanted =
          reset === undefined
            ? this.pauseMs(sleeps ? refusals - SHORT_PAUSES : undefined, money.streak)
            : Math.max(1_000, reset - Date.now())
        const pauseMs = Math.min(wanted, left)
        const { resetAt: _resetAt, ...row } = last
        const tell = async (computerNow: string): Promise<void> => {
          const ends = computer !== undefined && Number.isFinite(until)
          const note =
            `Waiting for the payer's money since ${moneySince}. ${computerNow}. ` +
            `Next try at ${iso(now() + pauseMs)}` +
            (ends ? `; without money it ends at ${iso(until)}.` : '.')
          state.waitingNote = note
          await retention.onPause?.({ ...row, pauseMs, moneySince, note })
        }
        // Before the computer stops: a process that dies here leaves a wait that a resume goes on.
        if (computer === undefined) await tell(CANNOT_SLEEP)
        else if (!sleeps) await tell('Its computer runs on for a short wait')
        else {
          await tell('Its computer sleeps with its files')
          // One that could not be stopped is asked again after the next refusal.
          if (!(await this.sleep(computer))) await tell('Its computer did not confirm its stop')
        }
        await this.pause(pauseMs, money)
        if (!state.asleep || computer === undefined) return undefined
        try {
          await this.wake(computer, Math.max(SWITCH_MS, until - now()))
          return undefined
        } catch (error) {
          this.throwIfAborted()
          // Not asked after a refusal by name: a lookup can itself start the computer.
          if (
            !refusedByName(error) &&
            (await environmentMissing(provider, computer.at.environmentId, this.signal))
          ) {
            state.asleep = false
            return await this.end(
              last,
              retention,
              'The computer of this worker is gone at its provider. The worker had waited for ' +
                `the payer's money since ${moneySince}.`,
            )
          }
          last = refusedWake(error, turn.attempt)
          refusals += 1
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

  /** The end of the longest wait: the files stay in the computer, which sleeps. */
  private async timeIsUp(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    since: string,
    computer: Computer | undefined,
  ): Promise<string> {
    let line = `The payer has had no money for this worker since ${since}, the longest it waits.`
    if (computer !== undefined) {
      const slept = await this.sleep(computer)
      this.scope.state.keptForItsFiles = true
      line +=
        ` Its files are kept in environment ${computer.at.environmentId} of ` +
        `${computer.at.provider}, ${slept ? 'which sleeps' : 'which did not confirm its stop'}.`
    }
    return await this.end(last, retention, line)
  }

  /** Tell the owner why the worker ends, and settle it with that line before the refusal. */
  private async end(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    line: string,
  ): Promise<string> {
    const { state } = this.scope
    this.since = undefined
    await retention.onPause?.(lastRow(last.attempt, line))
    const { artifact } = state
    if (artifact?.outcome !== undefined) {
      const error = `${line} ${artifact.outcome.error ?? ''}`.trim()
      state.artifact = { ...artifact, outcome: { ...artifact.outcome, error } }
    }
    return line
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

  private async sleep(computer: Computer): Promise<boolean> {
    const { state } = this.scope
    if (state.asleep) return true
    // From here on nothing may be asked of the computer: a request would wake it.
    state.asleep = true
    try {
      await this.within(SWITCH_MS, (signal) => computer.sleep(signal))
    } catch {
      state.asleep = false
      this.throwIfAborted()
      return false
    }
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
      await this.within(SWITCH_MS, (signal) => computer.wake(signal))
    } catch (error) {
      if (!this.signal.aborted) this.lendPlace(computer)
      throw error
    }
    state.asleep = false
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

/** Whether the provider said that it has no room for the computer, or its payer no money. */
const refusedByName = (error: unknown): boolean =>
  unaffordableSignal(error) !== undefined || placementRefusal(error) !== undefined

/** A computer that was not started again: its host has no room, or its payer still no money. */
const refusedWake = (error: unknown, attempt: number): RefusedTurn => {
  const room = placementRefusal(error)
  return {
    attempt,
    signal:
      unaffordableSignal(error) ??
      (room === undefined ? 'wake-refused' : String(Reflect.get(room, 'code')).toLowerCase()),
    cause: errorText(errMessage(error)),
    attemptMs: 0,
    madeProgress: false,
  }
}

/** The row that ends a wait. It has no `moneySince`, so a resume finds none to go on with. */
const lastRow = (attempt: number, note: string) => ({
  attempt,
  signal: 'money-wait-ended',
  cause: note,
  attemptMs: 0,
  pauseMs: 0,
  madeProgress: false,
  note,
})
