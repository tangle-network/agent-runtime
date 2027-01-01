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
 * It then keeps its place and its slot, the stop is asked for again, and no turn is sent before a
 * wake is confirmed. A start that is refused for money or for room is clear: it still sleeps. The
 * journal says `stopped` only from a confirmed stop to the next start, so a restart lends no place
 * of a computer that may still run.
 *
 * A computer that was rebuilt from a backup goes on, and the next turn tells the worker. One that
 * came back with any other files gets no turn: it is stopped and kept for the run's owner, because
 * what it has can be the only copy. At the end of the longest wait the computer is kept too, unless
 * the worker was called back and has not begun: then the earlier worker's saved result covers it.
 */

import { runtimeLimitMs } from '../runtime-limits'
import { endsWithItsRun } from '../supervise/deadline'
import { environmentPlaceOf } from '../supervise/environment-places'
import { errMessage, errorText } from '../supervise/error-message'
import { afterRebuild } from '../supervise/leaf-continuation'
import {
  type RetainedExecutorContext,
  type RetainedExecutorPause,
  type RetainedMoneyWait,
  TurnNotStartedError,
} from '../supervise/retained-executor'
import type { MoneyRefusal } from '../supervise/run-money'
import {
  DEFAULT_INITIAL_BACKOFF_MS,
  LONG_PAUSE_FIRST_MS,
  LONG_PAUSE_MAX_MS,
  unavailablePauseMs,
} from '../supervise/upstream-unavailable'
import { sleep } from '../util'
import {
  computerHolder,
  computerOf,
  type KeptComputer,
  type LostComputer,
  lostComputer,
  SWITCH_MS,
} from './kept-computer'
import type { ProviderExecutorScope } from './provider-executor-state'

/** Refusals that a late refund can explain. The computer stays awake for them. */
const SHORT_PAUSES = 2

/** The longest wait with a computer that cannot sleep: it runs, and each hour costs money. The
 *  run's `money-wait-seconds` applies too. */
const AWAKE_WAIT_MS = 60 * 60_000

const CANNOT_SLEEP =
  'Its provider cannot let its computer sleep, so waiting costs money: the worker waits an hour ' +
  'at most, and less once no other agent of the run can give money back. Its computer and its ' +
  'files are then deleted'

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
  /** Its provider has the computer no longer, so no later process can go on in it. */
  private gone = false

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
    const computer = computerOf(this.scope, this.scope.state.environment)
    return (await this.wait(turn, retention, money, computer)) === undefined
  }

  /** Go on with a wait that a restart cut before its next turn was admitted. */
  async afterRestart(
    retention: RetainedExecutorContext,
    { since, keptEnvironment }: RetainedMoneyWait,
  ): Promise<void> {
    const { refusedForMoney } = retention
    if (keptEnvironment === undefined || refusedForMoney === undefined) return
    const { state } = this.scope
    const computer = state.kept
    if (computer === undefined) return
    const holder = computerHolder(this.scope.ctx)
    const moneySince = iso(Date.parse(since))
    const cut: RefusedTurn = {
      attempt: 0,
      signal: 'runtime-restarted',
      cause: 'Runtime stopped while the worker waited for money',
      attemptMs: 0,
      madeProgress: false,
    }
    const report: Report = (what, pauseMs) => {
      const row = { ...cut, pauseMs, moneySince }
      return this.report(retention, row, `${waitLine(moneySince, what)}.`, computer)
    }
    state.harnessStopped = true
    try {
      // A recovered worker starts with a slot, past the bound if need be. It keeps slot and place
      // while its computer may run: the last process can have died before the stop was confirmed,
      // or between a start and its turn.
      if (computer.state === 'stopped') computer.lend(holder)
      else await this.sleep(computer, report)
      const left = waitEnd(Date.parse(since), computer) - (retention.now ?? Date.now)()
      await this.wake(computer, Math.max(SWITCH_MS, left), report)
    } catch (error) {
      this.throwIfAborted()
      const lost = await lostComputer(this.scope.provider, computer, error, this.signal)
      if (lost !== undefined) throw await this.lost(lost, error, retention, computer, moneySince)
      await this.untilAwake(error, retention, refusedForMoney(false))
    } finally {
      state.waitingNote = undefined
    }
  }

  /** Wait for the money that the kept computer needs to start. A worker whose own turn was not
   *  refused in this process has no result to settle with, so the end is an error. */
  async untilAwake(
    refused: unknown,
    retention: RetainedExecutorContext,
    money: MoneyRefusal,
  ): Promise<void> {
    const end = await this.wait(unwoken(refused, 0), retention, money, this.scope.state.kept)
    if (end !== undefined) throw this.ended(end, retention)
  }

  /** End a worker that was to go on in a computer which is lost. */
  async lost(
    how: LostComputer,
    error: unknown,
    retention: RetainedExecutorContext,
    computer: KeptComputer,
    moneySince?: string,
  ): Promise<Error> {
    const end = await this.endLost(how, unwoken(error, 0), retention, moneySince, computer)
    return this.ended(end, retention)
  }

  /** The error of a worker without a refused turn to settle with. A later resume has nothing to do
   *  for one that never began or whose computer is gone, unless a turn of it may run. */
  private ended(end: string, retention: RetainedExecutorContext): Error {
    const sent = retention.admissions.length > 0
    if (sent || !(this.gone || notBegun(retention))) return new Error(end)
    this.scope.state.pending = false
    return new TurnNotStartedError(end, true)
  }

  /** A run that stops while a row of the wait or the next turn's input is still to be written
   *  leaves the environment to its resume. */
  async keptOnStop<T>(next: () => Promise<T>): Promise<T> {
    try {
      return await next()
    } catch (error) {
      this.throwIfAborted()
      throw error
    }
  }

  /** The task of the turn after a wake. It begins with the rebuild, when the worker does not know
   *  of it yet. */
  nextTask(task: unknown): unknown {
    const { kept } = this.scope.state
    if (kept?.files?.restored === undefined) return task
    kept.files = { filesystemId: kept.files.filesystemId }
    return afterRebuild(task)
  }

  /** Tell the owner what the wait does now, and journal it with a computer that is stopped. */
  private async report(
    retention: RetainedExecutorContext,
    row: Omit<RetainedExecutorPause, 'note' | 'keptEnvironment'>,
    note: string,
    computer: KeptComputer | undefined,
  ): Promise<void> {
    const { state } = this.scope
    state.waitingNote = note
    const asleep = computer !== undefined && state.computer === 'stopped'
    const kept = asleep && { keptEnvironment: { ...computer.at, state: 'stopped' as const } }
    const files = computer?.files && { files: computer.files }
    await this.keptOnStop(async () => retention.onPause?.({ ...row, note, ...kept, ...files }))
  }

  /** Undefined once the turn may be tried again, else the line that ended the worker. */
  private async wait(
    turn: RefusedTurn,
    retention: RetainedExecutorContext,
    money: MoneyRefusal,
    computer: KeptComputer | undefined,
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
        const next =
          `Next try at ${iso(now() + pauseMs)}` +
          (Number.isFinite(until) ? `; without money it ends by ${iso(until)}.` : '.')
        const line = (what: string): string => `${waitLine(moneySince, what)}. ${next}`
        const report: Report = (what, ms) =>
          this.report(retention, { ...last, pauseMs: ms, moneySince }, line(what), computer)
        if (!sleeps)
          await report(
            computer === undefined ? CANNOT_SLEEP : 'Its computer runs on for a short wait',
            pauseMs,
          )
        else if (state.computer === 'stopped') await report(ASLEEP, pauseMs)
        else {
          // Before the stop: a process that dies here leaves a wait that a resume goes on with.
          await report('Its computer is asked to sleep with its files', pauseMs)
          if (!(await this.sleep(computer, report)))
            state.waitingNote = line('Its provider did not confirm that its computer stopped')
        }
        await this.pause(pauseMs, money)
        if (computer === undefined || state.computer === 'awake') return undefined
        try {
          await this.wake(computer, Math.max(SWITCH_MS, until - now()), report)
          return undefined
        } catch (error) {
          this.throwIfAborted()
          last = unwoken(error, turn.attempt)
          const lost = await lostComputer(provider, computer, error, this.signal)
          if (lost !== undefined)
            return await this.endLost(lost, last, retention, moneySince, computer)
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

  /** The end of the day. */
  private async timeIsUp(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    moneySince: string,
    computer: KeptComputer | undefined,
  ): Promise<string> {
    const line = `The payer has had no money for this worker since ${moneySince}`
    if (computer === undefined)
      return await this.end(
        last,
        retention,
        `${line}. It ended because its provider cannot let its computer sleep, and waiting there ` +
          'costs money. Its computer and its files are deleted.',
      )
    if (notBegun(retention))
      return await this.end(
        last,
        retention,
        `${line}, the longest it waits. It had not begun, so its computer is deleted. The result ` +
          'of the worker before it stays readable.',
      )
    const files = `${line}, the longest it waits. Its files are`
    return await this.leave(last, retention, moneySince, computer, files)
  }

  /** A computer that is gone, or came back with files that are not the worker's, gets no turn. */
  private endLost(
    how: LostComputer,
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    moneySince: string | undefined,
    computer: KeptComputer,
  ): Promise<string> {
    if (how === 'gone') {
      this.gone = true
      const gone = 'The computer of this worker is gone at its provider'
      const waited = moneySince ? `. It had waited for the payer's money since ${moneySince}` : ''
      return this.end(last, retention, `${gone}${waited}.`)
    }
    const line =
      'The computer of this worker did not come back with the files it had when it stopped, so ' +
      `it gets no further turn: ${last.cause}. What it has now is`
    return this.leave(last, retention, moneySince, computer, line)
  }

  /** End a worker whose computer can sleep. It stays, and the run's owner has it from here on. */
  private async leave(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    moneySince: string | undefined,
    computer: KeptComputer,
    line: string,
  ): Promise<string> {
    const { state, ctx } = this.scope
    const slept = await this.sleep(computer)
    state.keptForItsFiles = true
    state.pending = false
    const { provider, environmentId } = computer.at
    const end = await this.end(
      last,
      retention,
      `${line} kept in environment ${environmentId} of ${provider}, ` +
        `${slept ? 'which sleeps' : 'which did not confirm its stop'}.`,
      {
        keptEnvironment: { ...computer.at, state: 'left' },
        // Without its refused turn's result here, a restarted worker stays open for a later resume.
        ...(state.artifact === undefined && !notBegun(retention) && moneySince && { moneySince }),
        ...(computer.files && { files: computer.files }),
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
    kept: Pick<RetainedExecutorPause, 'keptEnvironment' | 'moneySince' | 'files'> = {},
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

  /** Ask for the stop until it is confirmed once. False when it is not. Its place is free only once
   *  the journal says that it stopped. */
  private async sleep(computer: KeptComputer, report?: Report): Promise<boolean> {
    if (computer.state === 'stopped') return true
    return await this.keptOnStop(() =>
      computer.sleep(computerHolder(this.scope.ctx), this.signal, async () => {
        this.scope.state.harnessStopped = true
        await report?.(ASLEEP, 0)
      }),
    )
  }

  private async wake(computer: KeptComputer, withinMs: number, report: Report): Promise<void> {
    await computer.wake(computerHolder(this.scope.ctx), this.signal, withinMs, () =>
      report('Its computer starts for the next try', 0),
    )
    if (computer.files?.restored) await report(REBUILT, 0)
  }
}

/** Whether this worker was to go on in another's computer and asked for no turn there yet. */
const notBegun = ({ continued, admissions }: RetainedExecutorContext): boolean =>
  continued !== undefined && admissions.length === 0

/** Tell the owner what the wait does now; `pauseMs` is the pause that begins with it. */
type Report = (what: string, pauseMs: number) => Promise<void>

const ASLEEP = 'Its computer sleeps with its files'

/** The owner's line on a computer that came back rebuilt. */
export const REBUILT =
  'Its computer was rebuilt from a backup: files outside its home directory may be missing, and ' +
  'the next turn begins with that'

const waitLine = (moneySince: string, what: string): string =>
  `Waiting for the payer's money since ${moneySince}. ${what}`

/** When a wait that began at `since` ends without money. */
const waitEnd = (since: number, computer: KeptComputer | undefined): number =>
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
