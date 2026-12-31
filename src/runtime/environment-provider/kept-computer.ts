/**
 * A worker's computer that can stop and start again with its files, and what is known of it.
 *
 * A stop or a start without a clear answer leaves it `unsure`: it may run and be billed, so it
 * keeps its environment place and its worker slot. Only a confirmed stop lends them, and only after
 * `confirmed`, in which the owner journals it. A start that is refused for money or for room is
 * clear: it still sleeps.
 */

import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { runAbortable } from '../supervise/abortable'
import {
  type EnvironmentPlace,
  type EnvironmentRef,
  environmentPlaceOf,
} from '../supervise/environment-places'
import type { ExecutorContext } from '../supervise/types'
import { refusedForRoom, unaffordableSignal } from '../supervise/upstream-unavailable'
import { type WorkerSlotYield, workerSlotSeamKey } from '../supervise/worker-slots'

/** How long the provider may take to stop a computer or to start it. */
export const SWITCH_MS = 5 * 60_000

/** The optional pair of an environment whose computer can stop and start again with its files. */
export type SleepingEnvironment = AgentEnvironment & {
  sleep?(options?: { readonly signal?: AbortSignal }): Promise<void>
  wake?(options?: { readonly signal?: AbortSignal }): Promise<void>
}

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

interface Switches {
  sleep(signal: AbortSignal): Promise<unknown>
  wake(signal: AbortSignal): Promise<unknown>
}

export class KeptComputer {
  private stopping: Promise<unknown> | undefined

  private constructor(
    readonly at: EnvironmentRef,
    private readonly switches: Switches,
    /** `unsure`: a stop or a start was asked for and not confirmed. */
    public state: 'awake' | 'unsure' | 'stopped',
  ) {}

  /** The running computer behind an environment, when it offers the whole pair. */
  static of(
    provider: string,
    environment: SleepingEnvironment | undefined,
  ): KeptComputer | undefined {
    if (environment?.sleep === undefined || environment.wake === undefined) return undefined
    const pair = { sleep: environment.sleep, wake: environment.wake }
    return new KeptComputer(
      { provider, environmentId: environment.id },
      {
        sleep: (signal) => pair.sleep.call(environment, { signal }),
        wake: (signal) => pair.wake.call(environment, { signal }),
      },
      'awake',
    )
  }

  /** One that an earlier process kept. A provider can start a stopped computer to answer a lookup,
   *  so only a stop or a wake looks for it. `found` gets each environment a lookup returns. */
  static named(
    provider: AgentEnvironmentProvider,
    at: EnvironmentRef,
    state: 'unsure' | 'stopped',
    found: (environment: AgentEnvironment) => void,
  ): KeptComputer {
    let known: SleepingEnvironment | undefined
    const lookup = async (signal: AbortSignal): Promise<SleepingEnvironment | undefined> => {
      known = (await provider.get?.(at.environmentId, { signal })) ?? undefined
      if (known !== undefined) found(known)
      return known
    }
    return new KeptComputer(
      { provider: at.provider, environmentId: at.environmentId },
      {
        sleep: async (signal) => {
          let environment = known
          try {
            environment ??= await lookup(signal)
          } catch (error) {
            // Its provider would have to start it to answer, and refused: it is stopped.
            if (refusedToStart(error)) return
            throw error
          }
          if (environment?.sleep === undefined) throw new Error('its provider cannot stop it')
          await environment.sleep({ signal })
        },
        wake: async (signal) => (await lookup(signal))?.wake?.({ signal }),
      },
      state,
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
      await within(SWITCH_MS, signal, this.switches.sleep)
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
      await within(SWITCH_MS, signal, this.switches.wake)
    } catch (error) {
      if (slept && refusedToStart(error) && !signal.aborted) {
        this.state = 'stopped'
        this.lend(holder)
      }
      throw error
    }
    this.state = 'awake'
  }

  /** Give the place and the slot of the stopped computer to another worker. */
  lend({ place, slot }: ComputerHolder): void {
    place?.sleep(this.at)
    slot?.pause()
  }
}

/** Refused for money or for room, a computer was not started. One that runs needs neither. */
const refusedToStart = (error: unknown): boolean =>
  unaffordableSignal(error) !== undefined || refusedForRoom(error)

async function within(
  ms: number,
  signal: AbortSignal,
  act: (signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
  const bound = AbortSignal.any([signal, AbortSignal.timeout(Math.min(ms, 2 ** 31 - 1))])
  await runAbortable(() => act(bound), bound, 'the computer did not answer in time')
}
