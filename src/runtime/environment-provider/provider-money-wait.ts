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
 * The first confirmed stop names the files of the computer, and every wake has to find those again.
 * A computer that was rebuilt from a backup goes on, and the next turn tells the worker. One that
 * came back with any other files gets no turn: the wait ends.
 */

import {
  type AgentEnvironment,
  isEnvironmentProviderError,
} from '@tangle-network/agent-interface/environment-provider'
import { environmentMissing } from '../retained-interactive-lifecycle'
import { runtimeLimitMs } from '../runtime-limits'
import { runAbortable } from '../supervise/abortable'
import { endsWithItsRun } from '../supervise/deadline'
import { environmentPlaceOf, type EnvironmentRef } from '../supervise/environment-places'
import { errMessage, errorText } from '../supervise/error-message'
import { REBUILT_COMPUTER_NOTICE } from '../supervise/leaf-continuation'
import type {
  RetainedExecutorContext,
  RetainedExecutorPause,
  RetainedMoneyWait,
} from '../supervise/retained-executor'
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

/** The optional pair of an environment whose computer can stop and start again with its files, as
 *  `AgentEnvironment` declares it from agent-interface 5.11.0 on. No earlier release has it. */
export type SleepingEnvironment = AgentEnvironment & {
  sleep?(options?: { signal?: AbortSignal }): Promise<{ filesystemId: string }>
  wake?(options: {
    filesystemId: string
    signal?: AbortSignal
  }): Promise<{ files: 'same' | 'restored'; filesystemId: string }>
}

type SleepingPair = Required<Pick<SleepingEnvironment, 'sleep' | 'wake'>>

/** The environment, when it offers the whole pair. */
export const sleepingPair = (
  environment: SleepingEnvironment | undefined,
): SleepingPair | undefined =>
  environment?.sleep === undefined || environment.wake === undefined
    ? undefined
    : (environment as SleepingPair)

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
  /** The files that a wake has to find, by the first confirmed stop or the last rebuild. */
  private files: RetainedExecutorPause['files']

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

  /** Go on with a wait that a restart cut before its next turn was admitted. */
  async afterRestart(
    retention: RetainedExecutorContext,
    { since, keptEnvironment, files }: RetainedMoneyWait,
  ): Promise<void> {
    this.files = files
    const { refusedForMoney } = retention
    if (keptEnvironment === undefined || refusedForMoney === undefined) return
    const { provider: name, environmentId } = keptEnvironment
    const { state, provider } = this.scope
    let found: SleepingEnvironment | undefined
    // A provider can start a stopped computer to answer a lookup, so only a wake or a stop asks for
    // one.
    const lookup = async (signal: AbortSignal): Promise<SleepingEnvironment | undefined> => {
      found = (await provider.get?.(environmentId, { signal })) ?? undefined
      state.environment = found ?? state.environment
      return found
    }
    const computer: Computer = {
      at: { provider: name, environmentId },
      sleep: async (signal) => {
        let environment = found
        try {
          environment ??= await lookup(signal)
        } catch (error) {
          // Its provider would have to start it to answer, and refused: it is stopped.
          if (refusedToStart(error)) return
          throw error
        }
        const pair = sleepingPair(environment)
        if (pair === undefined) throw new Error('its provider cannot stop it')
        await this.stop(pair, signal)
      },
      wake: async (signal) => {
        const pair = sleepingPair(await lookup(signal))
        if (pair !== undefined) await this.start(pair, signal)
      },
    }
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
      if (state.computer === 'stopped') this.lendPlace(computer)
      else await this.sleep(computer, report)
      const left = waitEnd(Date.parse(since), computer) - (retention.now ?? Date.now)()
      await this.wake(computer, Math.max(SWITCH_MS, left), report)
    } catch (error) {
      this.throwIfAborted()
      const last = unwoken(error, 0)
      const end = hasOtherFiles(error)
        ? await this.endWithOtherFiles(last, retention, moneySince, computer)
        : await this.wait(last, retention, refusedForMoney(false), computer)
      // The refused turn's result is the journal's, not this process's, so the end is an error.
      if (end !== undefined) throw new Error(end)
    } finally {
      state.waitingNote = undefined
    }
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

  /** The task of the turn after the wait. It begins with the rebuild, when the worker does not know
   *  of it yet. */
  nextTask(task: unknown): unknown {
    if (this.files?.restored === undefined) return task
    this.files = { filesystemId: this.files.filesystemId }
    return `${REBUILT_COMPUTER_NOTICE} ${task}`
  }

  /** Tell the owner what the wait does now, and journal it with a computer that is stopped. */
  private async report(
    retention: RetainedExecutorContext,
    row: Omit<RetainedExecutorPause, 'note' | 'keptEnvironment'>,
    note: string,
    computer: Computer | undefined,
  ): Promise<void> {
    const { state } = this.scope
    state.waitingNote = note
    const asleep = computer !== undefined && state.computer === 'stopped'
    const kept = asleep && { keptEnvironment: { ...computer.at, state: 'stopped' as const } }
    const files = this.files && { files: this.files }
    await this.keptOnStop(async () => retention.onPause?.({ ...row, note, ...kept, ...files }))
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
          if (hasOtherFiles(error))
            return await this.endWithOtherFiles(last, retention, moneySince, computer)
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
    computer: Computer | undefined,
  ): Promise<string> {
    const line = `The payer has had no money for this worker since ${moneySince}`
    if (computer === undefined)
      return await this.end(
        last,
        retention,
        `${line}. It ended because its provider cannot let its computer sleep, and waiting there ` +
          'costs money. Its computer and its files are deleted.',
      )
    const files = `${line}, the longest it waits. Its files are`
    return await this.leave(last, retention, moneySince, computer, files)
  }

  /** A computer that came back with files that are not the worker's gets no turn. */
  private endWithOtherFiles(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    moneySince: string,
    computer: Computer,
  ): Promise<string> {
    const line =
      'The computer of this worker did not come back with the files it had when it stopped, so ' +
      `it gets no further turn: ${last.cause}. What it has now is`
    return this.leave(last, retention, moneySince, computer, line)
  }

  /** End a worker whose computer can sleep. It stays, and the run's owner has it from here on. */
  private async leave(
    last: RefusedTurn,
    retention: RetainedExecutorContext,
    moneySince: string,
    computer: Computer,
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
        ...(state.artifact === undefined ? { moneySince } : {}),
        ...(this.files && { files: this.files }),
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

  private get slot(): WorkerSlotYield | undefined {
    return this.scope.ctx.seams?.[workerSlotSeamKey] as WorkerSlotYield | undefined
  }

  /** Ask for the stop until it is confirmed once. False when it is not. Its place is free only once
   *  the journal says that it stopped. */
  private async sleep(computer: Computer, report?: Report): Promise<boolean> {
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
    await report?.(ASLEEP, 0)
    this.lendPlace(computer)
    return true
  }

  /** Queue for a worker slot and then for a place, as every start does, and wake the computer. */
  private async wake(computer: Computer, withinMs: number, report: Report): Promise<void> {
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
    if (slept) {
      state.computer = 'unsure'
      await report('Its computer starts for the next try', 0)
    }
    try {
      await this.within(SWITCH_MS, (signal) => computer.wake(signal))
    } catch (error) {
      if (slept && refusedToStart(error) && !this.signal.aborted) {
        state.computer = 'stopped'
        this.lendPlace(computer)
      }
      throw error
    }
    state.computer = 'awake'
    if (this.files?.restored) await report(REBUILT, 0)
  }

  /** Stop the computer. The first stop names its files: a later one could name those of a wake that
   *  failed. */
  private async stop(pair: SleepingPair, signal: AbortSignal) {
    const { filesystemId } = await pair.sleep({ signal })
    this.files ??= { filesystemId }
    return this.files
  }

  /** Start the computer and compare its files. */
  private async start(pair: SleepingPair, signal: AbortSignal): Promise<void> {
    // No stop has named them yet, as when its answer was lost.
    const { filesystemId } = this.files ?? (await this.stop(pair, signal))
    const back = await pair.wake({ filesystemId, signal })
    if (back.files === 'restored') this.files = { filesystemId: back.filesystemId, restored: true }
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
    const pair = sleepingPair(environment)
    if (environment === undefined || pair === undefined) return undefined
    return {
      at: { provider: this.scope.provider.name, environmentId: environment.id },
      sleep: async (signal) => void (await this.stop(pair, signal)),
      wake: (signal) => this.start(pair, signal),
    }
  }
}

/** Tell the owner what the wait does now; `pauseMs` is the pause that begins with it. */
type Report = (what: string, pauseMs: number) => Promise<void>

const ASLEEP = 'Its computer sleeps with its files'

const REBUILT =
  'Its computer was rebuilt from a backup: files outside its home directory may be missing, and ' +
  'the next turn begins with that'

const waitLine = (moneySince: string, what: string): string =>
  `Waiting for the payer's money since ${moneySince}. ${what}`

/** Refused for money or for room, a computer was not started. One that runs needs neither. */
const refusedToStart = (error: unknown): boolean =>
  unaffordableSignal(error) !== undefined || refusedForRoom(error)

/** A wake that found other files than the last stop left, or a provider that names none. */
const hasOtherFiles = (error: unknown): boolean =>
  isEnvironmentProviderError(error) && error.code === 'conflict'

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
