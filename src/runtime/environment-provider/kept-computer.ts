/**
 * A worker's computer that can stop and start again with its files, and what is known of it.
 *
 * A stop or a start without a clear answer leaves it `unsure`: it may run and be billed, so it
 * keeps its environment place and its worker slot. Only a confirmed stop lends them, and only after
 * `confirmed`, in which the owner journals it. A start that is refused for money or for room is
 * clear: it still sleeps.
 *
 * The first confirmed stop names the files of the computer, and every wake has to find those again.
 */

import {
  type AgentEnvironment,
  type AgentEnvironmentProvider,
  isEnvironmentProviderError,
} from '@tangle-network/agent-interface/environment-provider'
import { environmentMissing } from '../retained-interactive-lifecycle'
import { runAbortable } from '../supervise/abortable'
import {
  type EnvironmentPlace,
  type EnvironmentRef,
  environmentPlaceOf,
} from '../supervise/environment-places'
import type { RetainedExecutorPause } from '../supervise/retained-executor'
import type { ExecutorContext } from '../supervise/types'
import { refusedForRoom, unaffordableSignal } from '../supervise/upstream-unavailable'
import { type WorkerSlotYield, workerSlotSeamKey } from '../supervise/worker-slots'
import type { ProviderExecutorScope } from './provider-executor-state'

/** How long the provider may take to stop a computer or to start it. */
export const SWITCH_MS = 5 * 60_000

/** The optional pair of an environment whose computer can stop and start again with its files. A
 *  later agent-interface than the pinned one declares it in `AgentEnvironment`. */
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

/** The files that a wake has to find, by the first confirmed stop or the last rebuild. `restored`
 *  until a turn tells the worker. */
type ComputerFiles = RetainedExecutorPause['files']

/** What the computer's worker holds while it runs, and lends while it is stopped. */
export interface ComputerHolder {
  readonly place?: EnvironmentPlace | undefined
  readonly slot?: WorkerSlotYield | undefined
}

/** What the node of this executor holds. */
export const computerHolder = (ctx: ExecutorContext): ComputerHolder => ({
  place: environmentPlaceOf(ctx),
  slot: ctx.seams?.[workerSlotSeamKey] as WorkerSlotYield | undefined,
})

export class KeptComputer {
  private stopping: Promise<unknown> | undefined

  private constructor(
    readonly at: EnvironmentRef,
    /** Its environment's pair. A wake asks for a fresh one. */
    private readonly pair: (
      signal: AbortSignal,
      fresh?: boolean,
    ) => Promise<SleepingPair | undefined>,
    /** `unsure`: a stop or a start was asked for and not confirmed. */
    public state: 'awake' | 'unsure' | 'stopped',
    public files: ComputerFiles,
  ) {}

  /** The running computer behind an environment, when it offers the whole pair. */
  static of(
    provider: string,
    environment: SleepingEnvironment | undefined,
    files?: ComputerFiles,
  ): KeptComputer | undefined {
    const pair = sleepingPair(environment)
    if (environment === undefined || pair === undefined) return undefined
    const at = { provider, environmentId: environment.id }
    return new KeptComputer(at, async () => pair, 'awake', files)
  }

  /** One that an earlier process kept. A provider can start a stopped computer to answer a lookup,
   *  so only a stop or a wake looks for it. `found` gets each environment a lookup returns. */
  static named(
    provider: AgentEnvironmentProvider,
    { provider: name, environmentId }: EnvironmentRef,
    state: KeptComputer['state'],
    files: ComputerFiles,
    found: (environment: AgentEnvironment) => void,
  ): KeptComputer {
    let known: SleepingEnvironment | undefined
    return new KeptComputer(
      { provider: name, environmentId },
      async (signal, fresh) => {
        if (known === undefined || fresh) {
          const environment = await provider.get?.(environmentId, { signal })
          // Not the same as one without the pair, which runs all the time.
          if (environment === null) throw new Error('its provider has it no longer')
          known = environment
          if (known !== undefined) found(known)
        }
        return sleepingPair(known)
      },
      state,
      files,
    )
  }

  /** Ask for the stop once. False when it is not confirmed; an abort throws. */
  sleep(
    holder: ComputerHolder,
    signal: AbortSignal,
    confirmed?: () => Promise<void>,
  ): Promise<boolean> {
    const stop = this.stop(holder, signal, confirmed)
    this.stopping = stop.catch(() => undefined)
    return stop
  }

  private async stop(
    holder: ComputerHolder,
    signal: AbortSignal,
    confirmed: (() => Promise<void>) | undefined,
  ): Promise<boolean> {
    if (this.state === 'stopped') return true
    this.state = 'unsure'
    try {
      await within(SWITCH_MS, signal, (bound) => this.askToStop(bound))
    } catch {
      signal.throwIfAborted()
      return false
    }
    this.state = 'stopped'
    await confirmed?.()
    this.lend(holder)
    return true
  }

  /** Queue for a worker slot and then for a place, as every start does, and wake the computer.
   *  `starting` runs before the provider is asked to start one that was stopped. */
  async wake(
    holder: ComputerHolder,
    signal: AbortSignal,
    withinMs: number,
    starting?: () => Promise<void>,
  ): Promise<void> {
    // A stop that is under way is let finish: a start beside it could lose to it.
    await runAbortable(async () => this.stopping, signal, 'the wait for its stop was aborted')
    try {
      await within(withinMs, signal, async (bound) => {
        await holder.slot?.resume()
        await holder.place?.wake(this.at, bound)
      })
    } catch (error) {
      // Its provider was not asked, so it still sleeps and gives back what it got or queues for.
      if (this.state === 'stopped' && !signal.aborted) this.lend(holder)
      throw error
    }
    const slept = this.state === 'stopped'
    if (slept) {
      this.state = 'unsure'
      await starting?.()
    }
    try {
      await within(SWITCH_MS, signal, (bound) => this.askToStart(bound))
    } catch (error) {
      if (slept && refusedToStart(error) && !signal.aborted) {
        this.state = 'stopped'
        this.lend(holder)
      }
      throw error
    }
    this.state = 'awake'
  }

  private async askToStop(signal: AbortSignal): Promise<void> {
    let pair: SleepingPair | undefined
    try {
      pair = await this.pair(signal)
    } catch (error) {
      // Its provider would have to start it to answer, and refused: it is stopped.
      if (refusedToStart(error)) return
      throw error
    }
    if (pair === undefined) throw new Error('its provider cannot stop it')
    await this.nameFiles(pair, signal)
  }

  private async askToStart(signal: AbortSignal): Promise<void> {
    const pair = await this.pair(signal, true)
    if (pair === undefined) return
    // No stop has named its files yet, as when the answer of one was lost.
    const { filesystemId } = this.files ?? (await this.nameFiles(pair, signal))
    const back = await pair.wake({ filesystemId, signal })
    if (back.files === 'restored') this.files = { filesystemId: back.filesystemId, restored: true }
  }

  /** Stop the computer. The first stop names its files: a later one could name those of a wake that
   *  failed. */
  private async nameFiles(pair: SleepingPair, signal: AbortSignal) {
    const { filesystemId } = await pair.sleep({ signal })
    this.files ??= { filesystemId }
    return this.files
  }

  /** Give the place and the slot of the stopped computer to another worker. */
  lend({ place, slot }: ComputerHolder): void {
    place?.sleep(this.at)
    slot?.pause()
  }
}

/** The computer of the environment that this executor's worker runs in now, when it can sleep. One
 *  whose machine was lost goes on in another environment. */
export function computerOf(
  { state, provider, retention }: ProviderExecutorScope,
  environment: AgentEnvironment | undefined,
): KeptComputer | undefined {
  // A restart knows a computer by its name only, so it can hold one here that cannot sleep.
  if (sleepingPair(environment) === undefined) state.kept = undefined
  else if (state.kept?.at.environmentId !== environment?.id) {
    const { moneyWait, priorSession } = retention ?? {}
    const files = priorSession?.environmentId === environment?.id ? moneyWait?.files : undefined
    state.kept = KeptComputer.of(provider.name, environment, files)
  }
  return state.kept
}

/** Refused for money or for room, a computer was not started. One that runs needs neither. */
const refusedToStart = (error: unknown): boolean =>
  unaffordableSignal(error) !== undefined || refusedForRoom(error)

/** Why no later wake can succeed: the computer came back with other files than the last stop left,
 *  or its provider has it no longer. */
export type LostComputer = 'other files' | 'gone'

/** Whether this failure to wake is for good. Any other failure can pass. */
export async function lostComputer(
  provider: AgentEnvironmentProvider,
  { at, state }: KeptComputer,
  error: unknown,
  signal: AbortSignal,
): Promise<LostComputer | undefined> {
  if (isEnvironmentProviderError(error) && error.code === 'conflict') return 'other files'
  // A lookup could start a computer that sleeps.
  if (state === 'stopped') return undefined
  return (await environmentMissing(provider, at.environmentId, signal)) ? 'gone' : undefined
}

async function within(
  ms: number,
  signal: AbortSignal,
  act: (signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
  const bound = AbortSignal.any([signal, AbortSignal.timeout(Math.min(ms, 2 ** 31 - 1))])
  await runAbortable(() => act(bound), bound, 'the computer did not answer in time')
}
