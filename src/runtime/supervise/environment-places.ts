/**
 * Environment places: the opt-in bound on how many worker environments are open at the same time.
 *
 * `workerSlots` bounds working agents. A manager that waits for its children lends them its slot but
 * keeps its environment, so a nested team holds more environments than it has working agents. With
 * `environmentPlaces` every provider environment below the root takes one place before it is created
 * and gives it back only when the provider confirms the environment gone: its delete was
 * acknowledged, or a lookup answers that it no longer exists. A create or a delete whose answer was
 * lost therefore keeps its place until it is reconciled. The root's own environment takes none.
 *
 * A worker past the bound waits. While one waits, a settled worker whose environment is not
 * confirmed gone is released again with growing pauses, and a manager that is idle until its
 * children report checkpoints its workspace and gives its environment back, to restore it for its
 * next turn. So a team of any depth finishes with one place. A manager whose environment failed or
 * expired has it deleted for the new one it continues in.
 *
 * An environment that cannot be given back only holds its place. Those who wait fail with an
 * {@link EnvironmentPlaceError} once every place is held that way, because no other can come free.
 *
 * A place is asked for after a worker slot, never before one, and no holder of a place waits for a
 * slot, so the two bounds cannot wait on each other.
 *
 * @experimental
 */

import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
  CreateAgentEnvironmentInput,
} from '@tangle-network/agent-interface/environment-provider'
import { closesCursorSlot } from '../../durable/spawn-journal/event-index'
import type { SpawnForest } from '../../durable/spawn-journal/spawn-forest'
import { ValidationError } from '../../errors'
import {
  assertNoUnprovenClose,
  assertProvenClose,
  UnprovenCloseError,
  unprovenClose,
  unprovenCloseIsFinal,
  unprovenCloseOf,
} from '../environment-close-answer'
import { awaitAbortable } from '../retained-run-binding'
import { bindRuntimeLimits } from '../runtime-limits'
import { causeChain, errMessage } from './error-message'
import { unanswered } from './host-restart'
import {
  classifyRetainedPendingCause,
  holdsBox,
  isSpentCreateKeyRefusal,
  provesNothingCreated,
  provisioningRefused,
} from './retained-executor'
import type { ExecutorContext, HeldEnvironment, NodeId, Scope, SpawnEvent } from './types'
import { cappedDoublingMs, placementRefusal, refusedForRoom } from './upstream-unavailable'

/** A bound on open worker environments, with a queue for the workers past it. */
export interface EnvironmentPlaces {
  /** The bound, or `undefined` when none is set. */
  readonly max: number | undefined
  /** Places held now: environments that are open, being created, or not confirmed gone. */
  readonly open: number
  /** Workers and managers that wait for a place. */
  readonly waiting: number
  /** Why held places do not come free for those who wait: what a later try waits for and until
   *  when, or why no try can succeed. Each names its node. Empty while nobody waits. */
  readonly waitsFor: ReadonlyArray<string>
}

interface HeldUp {
  readonly place: EnvironmentPlace
  readonly why: string
}

/** Places that do not come free. A reader within `run` gets its own places in full. Of other runs,
 *  which may belong to someone else, it learns only how many. */
function describeHeldUp(held: ReadonlyArray<HeldUp>, run?: RunEnvironmentPlaces): string[] {
  const shown = held.filter(({ place }) => run === undefined || place.run === run)
  const others = held.length - shown.length
  return [
    ...shown.map(({ place, why }) => `${place.describe()}: ${why}`),
    ...(others === 0 ? [] : [`${others} held by other runs that share this bound`]),
  ]
}

/** Every place is held by an environment that cannot be given back, so what waits cannot start. */
export class EnvironmentPlaceError extends ValidationError {
  constructor(message: string) {
    super(`environmentPlaces: ${message}`)
    this.name = 'EnvironmentPlaceError'
  }
}

/**
 * What one try to give an environment back came to. `wait` needs only time, and `waitsFor` says for
 * what. `retry` counts against {@link RETRY_LIMIT}, as a throw does. `kept` says why no later try
 * can succeed.
 */
export type EnvironmentRelease =
  | 'released'
  | 'wait'
  | 'retry'
  | { readonly waitsFor: string }
  | { readonly kept: string }

const waits = (outcome: EnvironmentRelease): outcome is 'wait' | { readonly waitsFor: string } =>
  outcome === 'wait' || (typeof outcome === 'object' && 'waitsFor' in outcome)

/** `ExecutorContext.seams` key of the place a node's environments take. @internal */
export const environmentPlaceSeamKey = 'runtime.environmentPlace'

const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 30_000
/** Failed tries, other than a provider out of reach, after which an environment is kept: 90 s. */
const RETRY_LIMIT = 8
const LOOKUP_MS = 30_000
/** How long a provider that lists nothing for a create without an answer may still be at it. */
const LEFT_CREATE_MS = 10 * 60_000

/** What an empty list leaves to wait for: it says only that nothing shows yet. */
const stillAtWork = (since = 0): string | undefined => {
  const until = since + LEFT_CREATE_MS
  if (Date.now() >= until) return undefined
  const at = new Date(until).toISOString()
  return `a create without an answer may still make a machine until ${at}, then counts as never made`
}

interface Waiter {
  readonly run: RunEnvironmentPlaces
  readonly depth: number
  readonly order: number
  readonly grant: () => void
  readonly fail: (error: Error) => void
}

interface Offer {
  readonly place: EnvironmentPlace
  readonly release: () => Promise<EnvironmentRelease>
  /** Its node goes on afterwards, so an ended node's environment is asked for first. */
  readonly lent: boolean
  retryAt: number
  tries: number
  failures: number
  waitsFor?: string
  running?: Promise<void>
}

interface AllocatorState {
  readonly max: number | undefined
  held: number
  order: number
  readonly waiters: Waiter[]
  readonly offers: Set<Offer>
  /** Places no try could free, with why. A new wait asks for them once more. */
  readonly kept: Map<EnvironmentPlace, { readonly why: string; readonly offer: Offer }>
  reclaiming: boolean
  timer?: ReturnType<typeof setTimeout>
}

const allocatorStates = new WeakMap<EnvironmentPlaces, AllocatorState>()

/**
 * Create a bound on open worker environments. Pass it as `environmentPlaces` to read `open`,
 * `waiting` and `waitsFor` while the run works, or to share one bound between runs in this process.
 * `max` omitted, `0`, or negative sets no bound and only counts.
 */
export function createEnvironmentPlaces(max?: number): EnvironmentPlaces {
  if (max !== undefined && max > 0 && !Number.isSafeInteger(max))
    throw new ValidationError(
      `environmentPlaces must be a positive safe integer, or 0 or less for no bound, got ${String(max)}`,
    )
  const state: AllocatorState = {
    max: max === undefined || !(max > 0) ? undefined : max,
    held: 0,
    order: 0,
    waiters: [],
    offers: new Set(),
    kept: new Map(),
    reclaiming: false,
  }
  return readout(state)
}

/** An allocator's counts, and why its held places do not come free, as `run` may read it. */
function readout(state: AllocatorState, run?: RunEnvironmentPlaces): EnvironmentPlaces {
  const places: EnvironmentPlaces = Object.freeze({
    max: state.max,
    get open() {
      return state.held
    },
    get waiting() {
      return state.waiters.length
    },
    get waitsFor() {
      if (state.waiters.length === 0) return []
      const waited = [...state.offers].flatMap(({ place, waitsFor }) =>
        waitsFor === undefined ? [] : [{ place, why: waitsFor }],
      )
      const kept = [...state.kept].map(([place, { why }]) => ({ place, why }))
      return describeHeldUp([...waited, ...kept], run)
    },
  })
  // Either one can bound another run.
  allocatorStates.set(places, state)
  return places
}

/** @internal Accept a bound or an allocator. */
export function resolveEnvironmentPlaces(
  value: number | EnvironmentPlaces | undefined,
): EnvironmentPlaces | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'number') return createEnvironmentPlaces(value)
  if (!allocatorStates.has(value))
    throw new ValidationError(
      'environmentPlaces must be a number or an allocator from createEnvironmentPlaces',
    )
  return value
}

function acquire(
  state: AllocatorState,
  { run, depth }: EnvironmentPlace,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const leave = () => {
      signal.removeEventListener('abort', onAbort)
      const at = state.waiters.indexOf(waiter)
      if (at >= 0) state.waiters.splice(at, 1)
    }
    const onAbort = () => {
      leave()
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)))
    }
    const waiter: Waiter = {
      run,
      depth,
      order: state.order++,
      grant: () => {
        leave()
        state.held += 1
        resolve()
      },
      fail: (error) => {
        leave()
        reject(error)
      },
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (state.max !== undefined && state.held >= state.max)
      for (const { offer } of state.kept.values()) {
        offer.retryAt = 0
        state.offers.add(offer)
        state.kept.delete(offer.place)
      }
    state.waiters.push(waiter)
    pump(state)
  })
}

/** Grant the deepest and then the oldest waiter while a place is free, then ask for one back. */
function pump(state: AllocatorState): void {
  while (state.waiters.length > 0 && (state.max === undefined || state.held < state.max)) {
    const next = state.waiters.reduce((best, waiter) =>
      waiter.depth > best.depth || (waiter.depth === best.depth && waiter.order < best.order)
        ? waiter
        : best,
    )
    next.grant()
  }
  if (state.waiters.length === 0 || state.max === undefined) {
    if (state.timer !== undefined) clearTimeout(state.timer)
    state.timer = undefined
    return
  }
  const stuck = [...state.kept.keys()].reduce((sum, place) => sum + place.held, 0)
  if (stuck >= state.max) {
    const kept = [...state.kept].map(([place, { why }]) => ({ place, why }))
    const closed = kept.filter(({ place }) => place.closedUnproven).length
    let byHand = ''
    if (closed < kept.length)
      byHand +=
        '. To free one by hand, delete that environment at its provider; files that only it ' +
        'holds are then lost'
    if (closed > 0)
      byHand +=
        '. Where the provider closed an environment without proof that its agent stopped, ' +
        'deleting it frees nothing: resume with a larger `environmentPlaces`'
    for (const waiter of [...state.waiters])
      waiter.fail(
        new EnvironmentPlaceError(
          'every place is held by an environment that cannot be released: ' +
            `${describeHeldUp(kept, waiter.run).join('; ')}. A later resume of the run asks for ` +
            `each of them again, and frees its place once the reason is gone${byHand}`,
        ),
      )
    return
  }
  reclaim(state)
}

/** Ask one holder at a time to give its environment back: ended nodes first, then the oldest offer. */
function reclaim(state: AllocatorState): void {
  if (state.reclaiming) return
  if (state.timer !== undefined) clearTimeout(state.timer)
  state.timer = undefined
  const now = Date.now()
  const offers = [...state.offers]
  const due = offers.filter((candidate) => candidate.retryAt <= now)
  const offer = due.find((candidate) => !candidate.lent) ?? due[0]
  if (offer === undefined) {
    if (offers.length === 0) return
    const at = Math.min(...offers.map((candidate) => candidate.retryAt))
    state.timer = setTimeout(() => pump(state), Math.max(1, at - now))
    return
  }
  state.reclaiming = true
  offer.running = tryRelease(state, offer).finally(() => {
    offer.running = undefined
    state.reclaiming = false
    // Not from inside the settling promise: a withdrawal that awaits it goes first.
    setImmediate(() => pump(state))
  })
}

async function tryRelease(state: AllocatorState, offer: Offer): Promise<void> {
  let outcome: EnvironmentRelease
  let failure: unknown
  try {
    outcome = await offer.release()
  } catch (error) {
    outcome = 'retry'
    failure = error
  }
  if (offer.place.held === 0) state.offers.delete(offer)
  // Withdrawn while it ran.
  if (!state.offers.has(offer)) return
  offer.tries += 1
  if (outcome === 'released' || outcome === 'retry') {
    if (failure === undefined || !providerOutOfReach(failure)) offer.failures += 1
    if (offer.failures >= RETRY_LIMIT)
      outcome = {
        kept:
          failure === undefined
            ? `not confirmed gone after ${offer.failures} tries`
            : errMessage(failure),
      }
  }
  offer.waitsFor = typeof outcome === 'object' && waits(outcome) ? outcome.waitsFor : undefined
  // The provider answered, so failures on either side of a long wait do not add up.
  if (offer.waitsFor !== undefined) offer.failures = 0
  if (typeof outcome === 'object' && !waits(outcome)) {
    state.offers.delete(offer)
    state.kept.set(offer.place, { why: outcome.kept, offer })
    return
  }
  offer.retryAt = Date.now() + cappedDoublingMs(offer.tries, RETRY_FIRST_MS, RETRY_MAX_MS)
}

const providerOutOfReach = (error: unknown): boolean =>
  placementRefusal(error) !== undefined ||
  classifyRetainedPendingCause(error, 'execution') === 'transport'

/** @internal What names one environment. An id is unique only at the provider that gave it. */
export type EnvironmentRef = Pick<HeldEnvironment, 'provider' | 'environmentId'>

/** @internal Whether both name the same environment. */
export const sameEnvironment = (one: Partial<EnvironmentRef>, other: EnvironmentRef): boolean =>
  one.environmentId === other.environmentId && one.provider === other.provider

/** One environment of a node, by the idempotency key it is created under. */
interface Entry {
  /** `empty`: the place is held and nothing exists under the key. `asked`: a create was sent and its
   *  outcome is not known. `open`: the provider named the environment. */
  state: 'empty' | 'asked' | 'open'
  environmentId?: string
  /** The provider's name, known whenever the id is. */
  provider?: string
  /** The create as it was sent, to ask again for the environment a lost answer would have named. */
  create?: {
    readonly provider: AgentEnvironmentProvider
    readonly input: CreateAgentEnvironmentInput
  }
  /** Every ask under the key so far was refused outright. */
  refused?: boolean
  /** When this process took over a create that a dead one had sent. */
  adoptedAt?: number
  /** When asking again was refused for room too. Its environment is only looked for since. */
  leftAt?: number
  /** Its environment came to light after the caller of its create gave up, so no work ran in it. */
  unused?: boolean
  /** Its environment sleeps at its provider and holds no place. */
  asleep?: boolean
}

const wrappedBy = new WeakMap<EnvironmentPlace, WeakMap<object, AgentEnvironmentProvider>>()

/** @internal The places one node's environments take. */
export class EnvironmentPlace {
  /** Set by an executor that will open an environment, so its place is taken before its clock. */
  expected = false
  /** Set for a manager: delete the environments its journal calls terminal or retired, in which no
   *  turn of it runs again. `released` when none is left. */
  releaseRetired?: () => Promise<EnvironmentRelease>
  /** Set for a continuation that a restart brought back: give the environment to the worker it was
   *  to continue, whose workspace receipt then decides about it. False once that worker's place
   *  ended with its run, which then settles the environment here. */
  handBack?: () => boolean
  depth = 0
  private readonly entries = new Map<string, Entry>()
  private reserved = false
  /** Its run ended, and nothing asks for what is put here afterwards. */
  ended = false
  /** The node that goes on in its environment. */
  private heir: EnvironmentPlace | undefined

  constructor(
    private readonly state: AllocatorState,
    private readonly nodeId: NodeId,
    readonly run: RunEnvironmentPlaces,
  ) {}

  get held(): number {
    const awake = [...this.entries.values()].filter((entry) => !entry.asleep)
    return awake.length + (this.reserved ? 1 : 0)
  }

  describe(): string {
    const ids = [...this.entries.values()].flatMap((entry) => entry.environmentId ?? [])
    return `${this.nodeId}${ids.length === 0 ? '' : ` environment ${ids.join(', ')}`}`
  }

  /** What it holds that is known by id, also when only a list of the provider named it. */
  get environments(): EnvironmentRef[] {
    return [...this.entries.values()].flatMap(({ provider, environmentId }) =>
      provider === undefined || environmentId === undefined ? [] : [{ provider, environmentId }],
    )
  }

  /** Whether it holds an environment that was closed without proof that its agent stopped. */
  get closedUnproven(): boolean {
    return this.environments.some(
      ({ provider, environmentId: id }) => unprovenCloseOf({ provider, id }) !== undefined,
    )
  }

  /** Whether a place asked for now has to wait. */
  get mustWait(): boolean {
    return this.held === 0 && this.state.max !== undefined && this.state.held >= this.state.max
  }

  /** Whether a bound applies, so that what this node holds can keep another from starting. */
  get bounded(): boolean {
    return this.state.max !== undefined
  }

  /** Take a place before the node starts. The first environment it creates uses it. */
  async reserve(signal: AbortSignal): Promise<void> {
    if (this.held > 0) return
    await acquire(this.state, this, signal)
    this.reserved = true
  }

  /** Hold a place for the environment `key` names, waiting for one when the node has none free. */
  async enter(key: string, signal: AbortSignal): Promise<void> {
    if (this.entries.has(key)) return
    if (this.ended) throw new EnvironmentPlaceError(`the run of ${this.nodeId} ended`)
    const spare = [...this.entries].find(([, entry]) => entry.state === 'empty')
    if (spare !== undefined) this.entries.delete(spare[0])
    else if (this.reserved) this.reserved = false
    else if (this.entries.size === 0) await acquire(this.state, this, signal)
    else {
      // The node replaces an environment that is not confirmed gone, so it needs a second place,
      // or the first one back.
      const lent = this.lend(() =>
        this.releaseUnnamed('an earlier environment of the same worker is not confirmed gone'),
      )
      try {
        await acquire(this.state, this, signal)
      } finally {
        await lent.withdraw()
      }
    }
    this.entries.set(key, { state: 'empty' })
  }

  /** The provider as this node sees it: every environment it opens takes a place, and every
   *  confirmed end of one frees it. */
  provider(provider: AgentEnvironmentProvider): AgentEnvironmentProvider {
    this.run.providers.set(provider.name, provider)
    const known = wrappedBy.get(this) ?? new WeakMap<object, AgentEnvironmentProvider>()
    wrappedBy.set(this, known)
    const existing = known.get(provider)
    if (existing !== undefined) return existing
    let unkeyed = 0
    const wrapped = replacing(provider, {
      create: async (input: CreateAgentEnvironmentInput) => {
        const key = input.idempotencyKey ?? `unkeyed:${unkeyed++}`
        await this.enter(key, input.signal ?? new AbortController().signal)
        const entry = this.entries.get(key)!
        return this.environment(await sendCreate(entry, provider, input), provider.name)
      },
      ...(provider.get === undefined
        ? {}
        : {
            get: async (...args: Parameters<NonNullable<AgentEnvironmentProvider['get']>>) => {
              const environment = await provider.get!(...args)
              const at = { provider: provider.name, environmentId: environment?.id ?? args[0] }
              if (environment === null) this.missing(at)
              else this.found(at)
              return environment && this.environment(environment, provider.name)
            },
          }),
    })
    known.set(provider, wrapped)
    known.set(wrapped, wrapped)
    return wrapped
  }

  /** An environment of this node, whose confirmed end frees its place. */
  environment(environment: AgentEnvironment, provider: string): AgentEnvironment {
    if (environment.destroy === undefined) return environment
    return replacing(environment, {
      destroy: async (...args: Parameters<NonNullable<AgentEnvironment['destroy']>>) => {
        const answer: unknown = await environment.destroy!(...args)
        // Whoever asked judges the answer. Only one that leaves no agent in doubt frees the place.
        if (unprovenClose(answer) === undefined && (answer || !unprovenCloseOf(environment)))
          this.gone({ provider, environmentId: environment.id })
        return answer as Awaited<ReturnType<NonNullable<AgentEnvironment['destroy']>>>
      },
    })
  }

  /** A lookup found no such environment, which proves it gone unless its agent was left in doubt. */
  private missing(at: EnvironmentRef): void {
    if (unprovenCloseOf({ provider: at.provider, id: at.environmentId }) === undefined)
      this.gone(at)
  }

  /** The provider confirmed that it no longer holds this environment. */
  private gone(at: EnvironmentRef): void {
    for (const [key, entry] of this.entries) if (sameEnvironment(entry, at)) this.free(key)
  }

  /** A lookup answered with an environment this process did not create, such as a recovered one. */
  private found(at: EnvironmentRef): void {
    const entries = [...this.entries.values()]
    if (entries.some((entry) => sameEnvironment(entry, at))) return
    const empty = entries.find((entry) => entry.state === 'empty')
    if (empty === undefined) return
    Object.assign(empty, { state: 'open', ...at })
  }

  /** This environment sleeps: it keeps its files, and gives its place to another. */
  sleep(at: EnvironmentRef): void {
    const entry = [...this.entries.values()].find((known) => sameEnvironment(known, at))
    // A stop that this node asked for can be confirmed after another node took the environment.
    if (entry === undefined) this.heir?.sleep(at)
    if (entry === undefined || entry.asleep) return
    entry.asleep = true
    this.state.held -= 1
    // Nothing is left to ask back, and a release would delete the files.
    if (this.held === 0) this.dropOffers()
    pump(this.state)
  }

  /** Its worker ended and left it, asleep and with its files, to the run's owner. */
  leave(at: EnvironmentRef): void {
    this.gone(at)
  }

  /** Wait for a place for this environment again, before it is woken. */
  async wake(at: EnvironmentRef, signal: AbortSignal): Promise<void> {
    const entry = [...this.entries.values()].find((known) => sameEnvironment(known, at))
    if (!entry?.asleep) return
    // A node that starts in it took its place before it started.
    if (this.reserved) this.reserved = false
    else await acquire(this.state, this, signal)
    entry.asleep = false
  }

  private free(key: string): void {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    this.entries.delete(key)
    if (!entry.asleep) this.state.held -= 1
    if (this.held === 0) this.dropOffers()
    pump(this.state)
  }

  /** @internal Hold the environments an earlier process or run may have left open under this node. */
  adopt(environments: ReadonlyArray<OpenEnvironment>): void {
    for (const { key, environmentId, provider, asleep = false } of environments) {
      if (this.entries.has(key)) continue
      const counted = this.fromEndedRun(key)
      if (counted !== undefined && !counted.asleep) this.state.held -= 1
      if (!asleep) this.state.held += 1
      const id = environmentId ?? counted?.environmentId
      this.entries.set(key, {
        ...counted,
        state: id === undefined ? 'asked' : 'open',
        provider,
        adoptedAt: Date.now(),
        asleep,
        // The resume may work in an environment that is known.
        ...(id === undefined ? {} : { environmentId: id, unused: false }),
      })
    }
  }

  /** The run that ended in this process still counts what its resume now takes over. */
  private fromEndedRun(key: string): Entry | undefined {
    const { kept, offers } = this.state
    for (const place of new Set([...kept.keys(), ...[...offers].map((offer) => offer.place)])) {
      const entry = place.ended ? place.entries.get(key) : undefined
      if (entry === undefined) continue
      place.entries.delete(key)
      if (place.held === 0) place.dropOffers()
      return entry
    }
    return undefined
  }

  /** A later node continues in this node's environment. */
  handOver(to: EnvironmentPlace): void {
    for (const [key, entry] of this.entries) to.entries.set(key, entry)
    this.entries.clear()
    this.dropOffers()
    this.heir = to
    to.heir = undefined
  }

  private dropOffers(): void {
    this.state.kept.delete(this)
    for (const offer of this.state.offers) if (offer.place === this) this.state.offers.delete(offer)
  }

  private offer(release: () => Promise<EnvironmentRelease>, lent: boolean): Offer {
    const offer: Offer = {
      place: this,
      // A worker of another run on the same bound may be the one that asks.
      release: bindRuntimeLimits(release),
      lent,
      retryAt: 0,
      tries: 0,
      failures: 0,
    }
    this.state.offers.add(offer)
    pump(this.state)
    return offer
  }

  /** Offer this node's environment to whoever waits for a place, until `withdraw`. */
  lend(release: () => Promise<EnvironmentRelease>): { withdraw(): Promise<void> } {
    if (this.held === 0) return { withdraw: async () => {} }
    // A place taken for an environment that does not exist yet needs nothing given back.
    const offer = this.offer(async () => {
      if (this.dropUnused()) return 'released'
      // An environment that ended goes first: its place may be enough, and the one the node
      // continues in may have to stay. Whatever becomes of it, the other is still asked for.
      const retire = async (): Promise<EnvironmentRelease> => this.releaseRetired?.() ?? 'released'
      const [retired] = await Promise.allSettled([retire()])
      if (this.held === 0) return 'released'
      if (this.state.waiters.length === 0) return 'wait'
      const [current] = await Promise.allSettled([release()])
      if (this.held === 0) return 'released'
      // `kept` ends the tries for both, so it waits until neither can still be freed.
      if (retired.status === 'rejected') {
        if (current.status === 'rejected') throw current.reason
        if (waits(current.value)) return current.value
        throw retired.reason
      }
      const ended = retired.value
      if (waits(ended)) return ended
      if (current.status === 'rejected') throw current.reason
      const continued = current.value
      if (ended === 'released' || waits(continued) || continued === 'retry') return continued
      if (continued === 'released' || ended === 'retry') return ended
      return { kept: `${continued.kept}; ${ended.kept}` }
    }, true)
    return {
      withdraw: async () => {
        this.state.offers.delete(offer)
        if (this.state.kept.get(this)?.offer === offer) this.state.kept.delete(this)
        await offer.running
      },
    }
  }

  /** Free each place under which nothing exists. True when the node holds none afterwards. */
  private dropUnused(): boolean {
    if (this.reserved) {
      this.reserved = false
      this.state.held -= 1
    }
    for (const [key, entry] of [...this.entries]) if (entry.state === 'empty') this.free(key)
    return this.held === 0
  }

  /** The node ended. A place with nothing in it is free; any other waits for `release`. */
  settle(release: () => Promise<EnvironmentRelease>): void {
    if (this.ended) return
    this.dropUnused()
    this.dropOffers()
    if (this.entries.size > 0) this.offer(release, false)
    else pump(this.state)
  }

  /**
   * The run ended. What it still holds counts until its provider answers that it is gone, or until a
   * resume in this process takes it over. Nothing here deletes an environment that did work: a
   * resume or a sweeper owns those.
   */
  async close(resumable: boolean): Promise<void> {
    if (this.ended) return
    const running = [...this.state.offers].flatMap((offer) =>
      offer.place === this && offer.running !== undefined ? [offer.running] : [],
    )
    this.dropOffers()
    await Promise.all(running)
    if (!resumable) await this.deleteUnanswered()
    this.settle(() =>
      this.releaseUnnamed(
        resumable
          ? 'its run ended and left it for a resume'
          : 'its run ended before its provider confirmed it gone',
        () => true,
        !resumable,
      ),
    )
    this.ended = true
  }

  /** Look once for what cut creates made: without a waiting worker, nobody asks after the run. */
  private async deleteUnanswered(): Promise<void> {
    for (const [key, entry] of [...this.entries]) {
      if (entry.create === undefined || (entry.state !== 'asked' && !entry.unused)) continue
      const { provider } = entry.create
      try {
        if (entry.environmentId === undefined) await this.findMade(key, entry, provider)
        if (entry.environmentId === undefined) continue
        const signal = AbortSignal.timeout(LOOKUP_MS)
        const at = { provider: provider.name, environmentId: entry.environmentId }
        const made = await awaitAbortable(
          Promise.resolve(provider.get?.(at.environmentId, { signal })),
          signal,
        )
        if (made === null) this.missing(at)
        else if (made !== undefined) await this.destroyExact(made, provider)
      } catch {
        // Its place stays held. For the next worker that waits, the machine is asked for again, or
        // deleted when it is known, because its entry says that it is unused.
      }
    }
  }

  /** The environment that a create without an answer made under `key`, if its provider lists it. */
  private async findMade(
    key: string,
    entry: Entry,
    provider: AgentEnvironmentProvider,
  ): Promise<AgentEnvironment | undefined> {
    const signal = AbortSignal.timeout(LOOKUP_MS)
    const query = { metadata: { retainedIdempotencyKey: key } }
    // A provider that ignores the signal must not hold the end of a run.
    const listed = await awaitAbortable(Promise.resolve(provider.list?.(query, { signal })), signal)
    for (const { id } of listed ?? []) {
      const found = Promise.resolve(provider.get?.(id, { signal }))
      const environment = await awaitAbortable(found, signal)
      // A provider may apply the filter loosely, and only this key's environment is ours.
      if (!environment || environment.metadata?.retainedIdempotencyKey !== key) continue
      const at = { environmentId: id, provider: provider.name }
      Object.assign(entry, { state: 'open', unused: true, ...at })
      return environment
    }
    return undefined
  }

  /**
   * Settle what no executor can: an environment that is already gone, and a create whose answer was
   * lost or came after its caller gave up. Asking again under the same key returns the same
   * environment, or makes the one that never existed, and either is deleted at once. Once that ask
   * is refused for room, the environment is only looked for: each further ask could itself be cut
   * off and leave one. An environment that `named` knows did work, so only its own executor deletes
   * it, unless the entry says that it is `unused`. `kept` ends the tries when something is left.
   * `ask` false asks for nothing and leaves what it finds.
   */
  async releaseUnnamed(
    kept?: string,
    named: (at: EnvironmentRef) => boolean = () => true,
    ask = true,
  ): Promise<EnvironmentRelease> {
    let waitsFor: string | undefined
    let unproven: string | undefined
    for (const [key, entry] of [...this.entries]) {
      const signal = AbortSignal.timeout(LOOKUP_MS)
      const provider = entry.create?.provider ?? this.run.providers.get(entry.provider ?? '')
      if (entry.environmentId !== undefined) {
        const environment = await provider?.get?.(entry.environmentId, { signal })
        if (environment === null) {
          const name = { provider: provider!.name, id: entry.environmentId }
          this.missing({ provider: name.provider, environmentId: name.id })
          if (unprovenCloseIsFinal(name)) unproven ??= unprovenCloseOf(name)
        } else if (
          environment !== undefined &&
          entry.create &&
          ((ask && entry.unused) ||
            !named({ provider: entry.create.provider.name, environmentId: entry.environmentId }))
        )
          await this.destroyExact(environment, entry.create.provider)
        continue
      }
      if (!ask || entry.create === undefined) continue
      const { provider: asked, input } = entry.create
      let environment: AgentEnvironment | undefined
      if (entry.leftAt === undefined) {
        try {
          environment = await sendCreate(entry, asked, { ...input, signal })
          entry.unused = true
        } catch (error) {
          // `sendCreate` read this refusal as proof that nothing exists under the key.
          if (unmade(entry)) continue
          if (!refusedForRoom(error)) throw error
          // What is parked still exists, however long nothing lists it, so it is asked for again.
          const parked = namesParked(error)
          if (!parked) entry.leftAt = Date.now()
          environment = await this.findMade(key, entry, asked)
          if (environment === undefined && parked) {
            waitsFor ??= 'its provider names a parked machine'
            continue
          }
        }
      } else environment = await this.findMade(key, entry, asked)
      if (environment !== undefined) {
        await this.destroyExact(environment, asked)
        continue
      }
      const wait = stillAtWork(entry.leftAt)
      if (wait === undefined) this.free(key)
      waitsFor ??= wait
    }
    if (this.dropUnused()) return 'released'
    if (waitsFor !== undefined) return { waitsFor }
    const why = unproven ?? kept
    return why === undefined ? 'retry' : { kept: why }
  }

  /** Release what a prior process left under a node that no process will run again. */
  async releaseLeft(
    evidence: (environmentId: string) => Promise<string | undefined>,
    released: (receipt: EnvironmentRef) => Promise<void>,
  ): Promise<EnvironmentRelease> {
    let waitsFor: string | undefined
    let failed: unknown
    let kept: string | undefined
    // What holds one of them says nothing about the others, which may still run.
    for (const [key, entry] of [...this.entries]) {
      const provider = this.run.providers.get(entry.provider ?? '')
      if (provider?.get === undefined) {
        kept ??= `provider ${entry.provider ?? 'unknown'} cannot be asked for it`
        continue
      }
      let { environmentId } = entry
      if (environmentId === undefined && provider.list === undefined) {
        kept ??= `provider ${provider.name} cannot list what create ${key} opened`
        continue
      }
      try {
        environmentId ??= (await this.findMade(key, entry, provider))?.id
        if (environmentId === undefined) {
          const wait = stillAtWork(entry.adoptedAt)
          if (wait === undefined) this.free(key)
          waitsFor ??= wait
          continue
        }
        const signal = AbortSignal.timeout(LOOKUP_MS)
        const environment = await provider.get(environmentId, { signal })
        if (environment === null)
          assertNoUnprovenClose({ provider: provider.name, id: environmentId })
        else {
          const why = await evidence(environmentId)
          if (why !== undefined) {
            kept ??= why
            continue
          }
          await this.destroyExact(environment, provider)
        }
        await released({ provider: provider.name, environmentId })
        this.free(key)
      } catch (error) {
        // Any other failure may pass, so it decides about the next try first.
        if (failed === undefined || failed instanceof UnprovenCloseError) failed = error
      }
    }
    if (waitsFor !== undefined) return { waitsFor }
    if (failed !== undefined) throw failed
    return kept === undefined ? 'released' : { kept }
  }

  private async destroyExact(
    environment: AgentEnvironment,
    provider: AgentEnvironmentProvider,
  ): Promise<void> {
    const signal = AbortSignal.timeout(LOOKUP_MS)
    try {
      if (environment.destroy === undefined) throw new Error('the environment cannot be destroyed')
      // Read inside the awaited work: an answer that comes after this wait still counts.
      const closed = Promise.resolve(environment.destroy({ signal })).then((answer: unknown) =>
        assertProvenClose(environment, answer),
      )
      await awaitAbortable(closed, signal)
    } catch (error) {
      if (unprovenCloseOf(environment) !== undefined) throw error
      const left = Promise.resolve(provider.get?.(environment.id, { signal }))
      if ((await awaitAbortable(left, signal)) !== null) throw error
    }
    this.gone({ provider: provider.name, environmentId: environment.id })
  }
}

/** Send one create and record what is known about its key afterwards. */
async function sendCreate(
  entry: Entry,
  provider: AgentEnvironmentProvider,
  input: CreateAgentEnvironmentInput,
): Promise<AgentEnvironment> {
  // A refusal proves only that ITS request made nothing. An earlier one may have.
  const first = entry.state === 'empty'
  entry.state = entry.environmentId === undefined ? 'asked' : entry.state
  // Without a key, asking again would make another environment.
  if (input.idempotencyKey !== undefined) entry.create = { provider, input }
  try {
    const environment = await provider.create(input)
    Object.assign(entry, {
      state: 'open',
      environmentId: environment.id,
      provider: provider.name,
      // Nobody takes an answer after its caller gave up, unless a second create under the key did.
      unused: input.signal?.aborted === true && (entry.unused ?? true),
    })
    return environment
  } catch (error) {
    if (entry.state === 'asked') {
      const outright = refusedOutright(error)
      // Two refusals running of the same keyed create: a standing environment would have answered
      // the second. A create without a key cannot be asked again, so its one refusal has to do.
      const twice = outright && (entry.refused === true || entry.create === undefined)
      entry.refused = outright && (first || entry.refused === true)
      if (keyIsSpent(error) || twice || (first && madeNothing(error, input.signal)))
        entry.state = 'empty'
    }
    throw error
  }
}

const unmade = (entry: Entry): boolean => entry.state === 'empty'

const keyIsSpent = (error: unknown): boolean => causeChain(error).some(isSpentCreateKeyRefusal)

/** `HOST_SLOT_UNAVAILABLE` names a parked environment that still exists. */
const namesParked = (error: unknown): boolean =>
  causeChain(error).some(
    (cause) => String(Reflect.get(cause, 'code')).toLowerCase() === 'host_slot_unavailable',
  )

/** A client asks again inside one create. Cut off by a limit or by `signal`, it throws the earlier
 *  refusal as the cause, and the request without an answer may have made a machine. */
const madeNothing = (error: unknown, signal: AbortSignal | undefined): boolean =>
  provesNothingCreated(error) ||
  (refusedForRoom(error) &&
    signal?.aborted !== true &&
    !namesParked(error) &&
    !causeChain(error).some(unanswered))

/** A client error the provider answered for good. The refusals that can leave an environment behind,
 *  or that say only "not now", are none, nor is one that ended several creates of one request. */
function refusedOutright(error: unknown): boolean {
  const chain = causeChain(error)
  if (provisioningRefused(error) || placementRefusal(error) !== undefined || chain.some(holdsBox))
    return false
  if (chain.some((cause) => Reflect.get(cause, 'createAttempts') !== undefined)) return false
  const status = chain
    .map((cause): unknown => Reflect.get(cause, 'status') ?? Reflect.get(cause, 'statusCode'))
    .find((value) => typeof value === 'number')
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    ![408, 409, 425, 429].includes(status)
  )
}

/** `target` with some members replaced, its live getters kept. */
function replacing<T extends object>(target: T, members: Partial<T>): T {
  const own = Object.getOwnPropertyDescriptors(target) as Record<string, PropertyDescriptor>
  for (const [name, value] of Object.entries(members))
    own[name] = { value, writable: true, enumerable: true, configurable: true }
  return Object.create(Object.getPrototypeOf(target), own) as T
}

interface OpenEnvironment {
  readonly key: string
  readonly environmentId?: string
  readonly provider: string
  /** Its computer is stopped while its worker waits for money. */
  readonly asleep?: boolean
}

/** What the journal cannot prove closed under one node. */
interface LeftOpen {
  readonly nodeId: NodeId
  readonly treeRoot: NodeId
  /** Whether no process will run the node again. */
  readonly ended: boolean
  /** The worker in whose environment this one was started to go on. */
  continues?: LeftOpen
  readonly environments: Map<string, OpenEnvironment>
}

/** Every environment the journal of a run admitted below its root and does not prove gone. */
export function environmentsLeftOpen(forest: SpawnForest): LeftOpen[] {
  const nodes = new Map<NodeId, LeftOpen>()
  const treeEnded = new Map<NodeId, boolean>()
  // A tree comes after the tree that holds its owner.
  for (const tree of forest.trees) {
    const closed = new Set(tree.events.filter(closesCursorSlot).map((event) => event.id))
    const managers = new Set(
      tree.events.flatMap((event) =>
        event.kind === 'spawned' && event.ownedTreeRoot !== undefined ? [event.id] : [],
      ),
    )
    const answered = new Set<NodeId>()
    for (const event of tree.events) {
      if (event.kind === 'execution-input') answered.delete(event.id)
      if (event.kind === 'execution-result') answered.add(event.id)
      // Refused for money, it goes on in the same environment once there is some.
      if (event.kind === 'paused' && event.moneySince !== undefined) answered.delete(event.id)
    }
    const above = tree.ownerNodeId === undefined ? false : (treeEnded.get(tree.root) ?? false)
    const ended = (id: NodeId): boolean =>
      above ||
      (id !== tree.ownerNodeId && (closed.has(id) || (!managers.has(id) && answered.has(id))))
    for (const event of tree.events) {
      if (event.kind === 'spawned' && event.ownedTreeRoot !== undefined)
        treeEnded.set(event.ownedTreeRoot, ended(event.id))
      if (event.id === forest.root) continue
      note(nodes, tree.root, event, ended(event.id))
    }
  }
  return [...nodes.values()].filter((node) => node.environments.size > 0)
}

function note(
  nodes: Map<NodeId, LeftOpen>,
  treeRoot: NodeId,
  event: SpawnEvent,
  ended: boolean,
): void {
  const node = nodes.get(event.id) ?? {
    nodeId: event.id,
    treeRoot,
    ended,
    environments: new Map<string, OpenEnvironment>(),
  }
  if (event.kind === 'teardown-confirmed') node.environments.clear()
  if (event.kind === 'environment-teardown' && event.destroyed) take(nodes, event)
  if (event.kind === 'paused') {
    const { keptEnvironment: kept, moneySince } = event
    // Its worker ended, and it stays with the run's owner with the only copy of its files.
    if (kept?.state === 'left' && (ended || moneySince === undefined)) take(nodes, kept)
    for (const [key, open] of node.environments)
      node.environments.set(key, {
        ...open,
        asleep: kept?.state === 'stopped' && sameEnvironment(open, kept),
      })
  }
  if (event.kind === 'spawned' && event.continues !== undefined && !ended) {
    // It continues in the environment of a worker that ended, so that one is still in use, also
    // before the first admission says so. One that ended first leaves it to that worker, whose
    // workspace receipt then decides.
    const { ofWorker, environmentId } = event.continues
    const earlier = nodes.get(ofWorker)
    // The record names no provider. The worker it names holds the environment, and that one does.
    const held = [...(earlier?.environments.values() ?? [])].find(
      (open) => open.environmentId === environmentId,
    )
    if (held === undefined) return
    take(nodes, { provider: held.provider, environmentId })
    node.environments.set(held.key, held)
    node.continues = earlier
    nodes.set(event.id, node)
  }
  if (event.kind !== 'execution-admitted') return
  const { admission } = event
  const at =
    admission.phase === 'dispatched'
      ? {
          environmentId: admission.controlRef.environmentId,
          provider: admission.controlRef.provider,
        }
      : admission.phase === 'environment'
        ? { environmentId: admission.environmentId, provider: admission.provider }
        : { provider: admission.provider }
  // A keyed continuation runs in the environment of the node before it.
  if (at.environmentId !== undefined) take(nodes, at, node)
  const known = node.environments.get(admission.idempotencyKey)
  node.environments.set(admission.idempotencyKey, {
    ...known,
    key: admission.idempotencyKey,
    ...at,
    asleep: false,
  })
  nodes.set(event.id, node)
}

/** Take one environment from every node but `keep`. */
function take(nodes: ReadonlyMap<NodeId, LeftOpen>, at: EnvironmentRef, keep?: LeftOpen): void {
  for (const node of nodes.values()) {
    if (node === keep) continue
    for (const [key, open] of node.environments)
      if (sameEnvironment(open, at)) node.environments.delete(key)
  }
}

/** @internal One run's nodes and their places. */
export class RunEnvironmentPlaces {
  private readonly state: AllocatorState
  private readonly nodes = new Map<NodeId, EnvironmentPlace>()
  private readonly unclaimed = new Set<NodeId>()
  /** By name, for an environment that a restarted process knows only by id. */
  readonly providers = new Map<string, AgentEnvironmentProvider>()
  /** The allocator as an agent of this run may read it. */
  readonly places: EnvironmentPlaces

  constructor(
    places: EnvironmentPlaces,
    /** Aborted when the run is interrupted: what is open then belongs to its resume. */
    readonly signal: AbortSignal,
    /** The run's `retainedAtSettlement: 'keep'`: a resume recovers its unfinished executions. */
    readonly keeps: boolean,
  ) {
    this.state = allocatorStates.get(places)!
    this.places = readout(this.state, this)
  }

  /** The places of one spawned node, with what a prior process left open under it. */
  of(nodeId: NodeId, depth: number): EnvironmentPlace {
    const place = this.nodes.get(nodeId) ?? new EnvironmentPlace(this.state, nodeId, this)
    this.nodes.set(nodeId, place)
    this.unclaimed.delete(nodeId)
    place.depth = depth
    return place
  }

  /** Hold every environment a prior process may have left, before this one admits anything. */
  restore(
    left: ReadonlyArray<LeftOpen>,
    release: (node: LeftOpen, place: EnvironmentPlace) => Promise<EnvironmentRelease>,
  ): void {
    for (const node of left) {
      const place = this.of(node.nodeId, 0)
      place.adopt([...node.environments.values()])
      const { continues } = node
      if (continues !== undefined) {
        // Known from here on, so that the end of the run ends it too.
        const earlier = this.of(continues.nodeId, 0)
        place.handBack = () => {
          if (earlier.ended) return false
          place.handOver(earlier)
          earlier.settle(() => this.unlessInterrupted(() => release(continues, earlier)))
          return true
        }
      }
      if (node.ended) place.settle(() => this.unlessInterrupted(() => release(node, place)))
      else this.unclaimed.add(node.nodeId)
    }
  }

  /** Recovery is over: a node it did not claim is in doubt, and only its provider can free it. */
  recovered(): void {
    for (const nodeId of this.unclaimed) {
      const place = this.nodes.get(nodeId)!
      place.settle(() => place.releaseUnnamed('its worker is in doubt and cannot be recovered'))
    }
    this.unclaimed.clear()
  }

  async unlessInterrupted(release: () => Promise<EnvironmentRelease>): Promise<EnvironmentRelease> {
    // A run that keeps nothing asks once more as it ends, so until then its place is only busy.
    if (this.signal.aborted)
      return this.keeps ? { kept: 'the run was interrupted and its resume recovers it' } : 'wait'
    return release()
  }

  /** The run ended. `resumable`: a later one may continue it. A second call changes nothing. */
  async close(resumable: boolean): Promise<void> {
    await Promise.all([...this.nodes.values()].map((place) => place.close(resumable)))
  }
}

/** @internal The place a Scope gave the node this executor runs, when its run bounds them. */
export function environmentPlaceOf(ctx: ExecutorContext | undefined): EnvironmentPlace | undefined {
  return ctx?.seams?.[environmentPlaceSeamKey] as EnvironmentPlace | undefined
}

/** The places of the node that owns a nested scope. The root owns none. */
const ownerPlaces = new WeakMap<object, EnvironmentPlace>()

/** @internal */
export function bindScopeEnvironmentPlace(scope: Scope<unknown>, place: EnvironmentPlace): void {
  ownerPlaces.set(scope, place)
}

/** @internal */
export function scopeEnvironmentPlace(scope: Scope<unknown>): EnvironmentPlace | undefined {
  return ownerPlaces.get(scope)
}
