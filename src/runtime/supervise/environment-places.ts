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
 * A worker past the bound waits. While one waits, a manager that is idle until its children report
 * checkpoints its workspace and gives its environment back, and its next turn restores it. A settled
 * worker whose environment is not confirmed gone is released, again and again with growing pauses.
 * So a team of any depth finishes with one place.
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
  unprovenClose,
  unprovenCloseIsFinal,
  unprovenCloseOf,
} from '../environment-close-answer'
import { causeChain, errMessage } from './error-message'
import {
  classifyRetainedPendingCause,
  isSpentCreateKeyRefusal,
  provesNothingCreated,
} from './retained-executor'
import type { ExecutorContext, NodeId, Scope, SpawnEvent } from './types'
import { cappedDoublingMs, placementRefusal, refusedForRoom } from './upstream-unavailable'

/** A bound on open worker environments, with a queue for the workers past it. */
export interface EnvironmentPlaces {
  /** The bound, or `undefined` when none is set. */
  readonly max: number | undefined
  /** Places held now: environments that are open, being created, or not confirmed gone. */
  readonly open: number
  /** Workers and managers that wait for a place. */
  readonly waiting: number
}

/** An environment that cannot be given back keeps the work that waits for its place from starting. */
export class EnvironmentPlaceError extends ValidationError {
  constructor(message: string) {
    super(`environmentPlaces: ${message}`)
    this.name = 'EnvironmentPlaceError'
  }
}

/** What one try to give an environment back came to. `kept` says why no later try can succeed. */
export type EnvironmentRelease = 'released' | 'retry' | { readonly kept: string }

/** `ExecutorContext.seams` key of the place a node's environments take. @internal */
export const environmentPlaceSeamKey = 'runtime.environmentPlace'

const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 30_000
/** Failed tries, other than a provider out of reach, before a manager's give-back is refused. */
const RETRY_LIMIT = 5
const LOOKUP_MS = 30_000

interface Waiter {
  readonly depth: number
  readonly order: number
  readonly grant: () => void
  readonly fail: (error: Error) => void
}

interface Offer {
  readonly place: EnvironmentPlace
  readonly release: () => Promise<EnvironmentRelease>
  /** A live manager hears that its environment cannot be given back; a settled node has no one. */
  readonly refused?: (error: Error) => void
  retryAt: number
  failures: number
  running?: Promise<void>
}

interface AllocatorState {
  readonly max: number | undefined
  held: number
  order: number
  readonly waiters: Waiter[]
  readonly offers: Set<Offer>
  /** Places no try can free, with why. */
  readonly kept: Map<EnvironmentPlace, string>
  reclaiming: boolean
  timer?: ReturnType<typeof setTimeout>
}

const allocatorStates = new WeakMap<EnvironmentPlaces, AllocatorState>()

/**
 * Create a bound on open worker environments. Pass it as `environmentPlaces` to read `open` and
 * `waiting` while the run works, or to share one bound between runs in this process. `max` omitted,
 * `0`, or negative sets no bound and only counts.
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
  const places: EnvironmentPlaces = Object.freeze({
    max: state.max,
    get open() {
      return state.held
    },
    get waiting() {
      return state.waiters.length
    },
  })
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

function acquire(state: AllocatorState, depth: number, signal: AbortSignal): Promise<void> {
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
    const error = new EnvironmentPlaceError(
      `every place is held by an environment that cannot be released: ${[...state.kept]
        .map(([place, why]) => `${place.describe()} (${why})`)
        .join('; ')}`,
    )
    for (const waiter of [...state.waiters]) waiter.fail(error)
    return
  }
  reclaim(state)
}

/** Ask one holder at a time to give its environment back, oldest offer first. */
function reclaim(state: AllocatorState): void {
  if (state.reclaiming) return
  if (state.timer !== undefined) clearTimeout(state.timer)
  state.timer = undefined
  const now = Date.now()
  const offers = [...state.offers]
  const offer = offers.find((candidate) => candidate.retryAt <= now)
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
  if (offer.place.held === 0) {
    state.offers.delete(offer)
    return
  }
  if (outcome === 'released') outcome = 'retry'
  offer.failures += 1
  if (outcome === 'retry' && offer.refused !== undefined && offer.failures >= RETRY_LIMIT) {
    const waits =
      failure !== undefined &&
      (placementRefusal(failure) !== undefined ||
        classifyRetainedPendingCause(failure, 'execution') === 'transport')
    if (!waits)
      outcome = {
        kept:
          failure === undefined
            ? `not confirmed gone after ${offer.failures} tries`
            : errMessage(failure),
      }
  }
  if (outcome === 'retry') {
    offer.retryAt = Date.now() + cappedDoublingMs(offer.failures, RETRY_FIRST_MS, RETRY_MAX_MS)
    return
  }
  state.offers.delete(offer)
  if (offer.refused === undefined) state.kept.set(offer.place, outcome.kept)
  else
    offer.refused(
      new EnvironmentPlaceError(
        `${offer.place.describe()} cannot be given back while its manager waits: ${outcome.kept}`,
      ),
    )
}

/** One environment of a node, by the idempotency key it is created under. */
interface Entry {
  /** `empty`: the place is held and nothing exists under the key. `asked`: a create was sent and its
   *  outcome is not known. `open`: the provider named the environment. */
  state: 'empty' | 'asked' | 'open'
  environmentId?: string
  providerName?: string
  /** The create as it was sent, to ask again for the environment a lost answer would have named. */
  create?: { readonly provider: AgentEnvironmentProvider; readonly input: CreateAgentEnvironmentInput }
}

const wrappedBy = new WeakMap<EnvironmentPlace, WeakMap<object, AgentEnvironmentProvider>>()

/** @internal The places one node's environments take. */
export class EnvironmentPlace {
  /** Set by an executor that will open an environment, so its place is taken before its clock. */
  expected = false
  depth = 0
  private readonly entries = new Map<string, Entry>()
  private reserved = false
  private offer: Offer | undefined

  constructor(
    private readonly state: AllocatorState,
    private readonly nodeId: NodeId,
    /** Providers of this run by name, for an environment a restarted process knows only by id. */
    private readonly providers: Map<string, AgentEnvironmentProvider>,
  ) {}

  get held(): number {
    return this.entries.size + (this.reserved ? 1 : 0)
  }

  describe(): string {
    const ids = [...this.entries.values()].flatMap((entry) => entry.environmentId ?? [])
    return `${this.nodeId}${ids.length === 0 ? '' : ` environment ${ids.join(', ')}`}`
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
    await acquire(this.state, this.depth, signal)
    this.reserved = true
  }

  /** Hold a place for the environment `key` names, waiting for one when the node has none free. */
  async enter(key: string, signal: AbortSignal): Promise<void> {
    if (this.entries.has(key)) return
    const spare = [...this.entries].find(([, entry]) => entry.state === 'empty')
    if (spare !== undefined) this.entries.delete(spare[0])
    else if (this.reserved) this.reserved = false
    else if (this.entries.size === 0) await acquire(this.state, this.depth, signal)
    else {
      // The node replaces an environment that is not confirmed gone, so it needs a second place.
      const lent = this.lend(() =>
        this.releaseUnnamed('an earlier environment of the same worker is not confirmed gone'),
      )
      try {
        await acquire(this.state, this.depth, AbortSignal.any([signal, lent.signal]))
      } finally {
        await lent.withdraw()
      }
    }
    this.entries.set(key, { state: 'empty' })
  }

  /** The provider as this node sees it: every environment it opens takes a place, and every
   *  confirmed end of one frees it. */
  provider(provider: AgentEnvironmentProvider): AgentEnvironmentProvider {
    this.providers.set(provider.name, provider)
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
        return this.environment(await sendCreate(entry, provider, input))
      },
      ...(provider.get === undefined
        ? {}
        : {
            get: async (...args: Parameters<NonNullable<AgentEnvironmentProvider['get']>>) => {
              const environment = await provider.get!(...args)
              if (environment === null) this.missing(provider.name, args[0])
              else this.found(environment.id, provider.name)
              return environment && this.environment(environment)
            },
          }),
    })
    known.set(provider, wrapped)
    known.set(wrapped, wrapped)
    return wrapped
  }

  private environment(environment: AgentEnvironment): AgentEnvironment {
    if (environment.destroy === undefined) return environment
    return replacing(environment, {
      destroy: async (...args: Parameters<NonNullable<AgentEnvironment['destroy']>>) => {
        const answer: unknown = await environment.destroy!(...args)
        // Whoever asked judges the answer. Only one that leaves no agent in doubt frees the place.
        if (unprovenClose(answer) === undefined && (answer || !unprovenCloseOf(environment)))
          this.gone(environment.id)
        return answer as Awaited<ReturnType<NonNullable<AgentEnvironment['destroy']>>>
      },
    })
  }

  /** A lookup found no such environment, which proves it gone unless its agent was left in doubt. */
  private missing(provider: string, id: string): void {
    if (unprovenCloseOf({ provider, id }) === undefined) this.gone(id)
  }

  /** The provider confirmed that it no longer holds this environment. */
  private gone(environmentId: string): void {
    for (const [key, entry] of this.entries)
      if (entry.environmentId === environmentId) this.free(key)
  }

  /** A lookup answered with an environment this process did not create, such as a recovered one. */
  private found(environmentId: string, providerName: string): void {
    const entries = [...this.entries.values()]
    if (entries.some((entry) => entry.environmentId === environmentId)) return
    const empty = entries.find((entry) => entry.state === 'empty')
    if (empty === undefined) return
    Object.assign(empty, { state: 'open', environmentId, providerName })
  }

  private free(key: string): void {
    if (!this.entries.delete(key)) return
    this.state.held -= 1
    if (this.held === 0) {
      this.state.kept.delete(this)
      if (this.offer !== undefined && this.offer.running === undefined)
        this.state.offers.delete(this.offer)
    }
    pump(this.state)
  }

  /** @internal Hold the environments a prior process may have left open under this node. */
  adopt(environments: ReadonlyArray<OpenEnvironment>): void {
    for (const { key, environmentId, provider } of environments) {
      if (this.entries.has(key)) continue
      this.state.held += 1
      this.entries.set(key, {
        state: environmentId === undefined ? 'asked' : 'open',
        providerName: provider,
        ...(environmentId === undefined ? {} : { environmentId }),
      })
    }
  }

  /** A later node continues in this node's environment. */
  handOver(to: EnvironmentPlace): void {
    for (const [key, entry] of this.entries) to.entries.set(key, entry)
    this.entries.clear()
    this.dropOffers()
  }

  /** Also an offer whose lender ended before it could withdraw it. */
  private dropOffers(): void {
    for (const offer of this.state.offers) if (offer.place === this) this.state.offers.delete(offer)
    this.offer = undefined
  }

  /** Offer this node's environment to whoever waits for a place, until `withdraw`. `signal` aborts
   *  with an {@link EnvironmentPlaceError} when the environment can never be given back. */
  lend(release: () => Promise<EnvironmentRelease>): {
    readonly signal: AbortSignal
    withdraw(): Promise<void>
  } {
    const refusal = new AbortController()
    if (this.held === 0) return { signal: refusal.signal, withdraw: async () => {} }
    const offer: Offer = {
      place: this,
      // A place taken for an environment that does not exist yet needs nothing given back.
      release: async () => (this.dropUnused() ? 'released' : release()),
      refused: (error) => refusal.abort(error),
      retryAt: 0,
      failures: 0,
    }
    this.state.offers.add(offer)
    pump(this.state)
    return {
      signal: refusal.signal,
      withdraw: async () => {
        this.state.offers.delete(offer)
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
    this.dropUnused()
    this.dropOffers()
    this.state.kept.delete(this)
    if (this.entries.size > 0) {
      this.offer = { place: this, release, retryAt: 0, failures: 0 }
      this.state.offers.add(this.offer)
    }
    pump(this.state)
  }

  /** Stop releasing for others: what is still held is kept for a later process or a sweeper. */
  async close(): Promise<void> {
    const { offer } = this
    if (offer === undefined) return
    this.state.offers.delete(offer)
    await offer.running
    if (this.held > 0 && this.state.waiters.length > 0) {
      this.state.kept.set(this, 'its run ended')
      pump(this.state)
    }
  }

  /**
   * Settle what no executor can: an environment that is already gone, and a create whose answer was
   * lost or came after its caller gave up. Asking again under the same key returns the same
   * environment, or makes the one that never existed, and either is deleted at once. An environment
   * that `named` knows did work, so only its own executor deletes it. `kept` ends the tries when
   * something is left.
   */
  async releaseUnnamed(
    kept?: string,
    named: (environmentId: string) => boolean = () => true,
  ): Promise<EnvironmentRelease> {
    for (const entry of [...this.entries.values()]) {
      const signal = AbortSignal.timeout(LOOKUP_MS)
      const provider = entry.create?.provider ?? this.providers.get(entry.providerName ?? '')
      if (entry.environmentId !== undefined) {
        const environment = await provider?.get?.(entry.environmentId, { signal })
        if (environment === null) {
          const name = { provider: provider!.name, id: entry.environmentId }
          this.missing(name.provider, name.id)
          if (unprovenCloseIsFinal(name)) return { kept: unprovenCloseOf(name)! }
        } else if (environment !== undefined && entry.create && !named(entry.environmentId))
          await this.destroyExact(environment, entry.create.provider)
        continue
      }
      if (entry.create === undefined) continue
      const environment = await sendCreate(entry, entry.create.provider, {
        ...entry.create.input,
        signal,
      })
      await this.destroyExact(environment, entry.create.provider)
    }
    if (this.dropUnused()) return 'released'
    return kept === undefined ? 'retry' : { kept }
  }

  /** Release what a prior process left under a node that no process will run again. */
  async releaseLeft(
    evidence: (environmentId: string) => Promise<string | undefined>,
    released: (receipt: { provider: string; environmentId: string }) => Promise<void>,
  ): Promise<EnvironmentRelease> {
    for (const [key, entry] of [...this.entries]) {
      const provider = this.providers.get(entry.providerName ?? '')
      if (provider?.get === undefined)
        return { kept: `provider ${entry.providerName ?? 'unknown'} cannot be asked for it` }
      const signal = AbortSignal.timeout(LOOKUP_MS)
      let ids = entry.environmentId === undefined ? undefined : [entry.environmentId]
      if (ids === undefined) {
        if (provider.list === undefined)
          return { kept: `provider ${provider.name} cannot list what create ${key} opened` }
        const listed = await provider.list({ metadata: { retainedIdempotencyKey: key } }, { signal })
        ids = listed.map((environment) => environment.id)
      }
      for (const environmentId of ids) {
        const environment = await provider.get(environmentId, { signal })
        if (environment === null) {
          assertNoUnprovenClose({ provider: provider.name, id: environmentId })
          continue
        }
        const kept = await evidence(environmentId)
        if (kept !== undefined) return { kept }
        await this.destroyExact(environment, provider)
      }
      for (const environmentId of ids) await released({ provider: provider.name, environmentId })
      this.free(key)
    }
    return 'released'
  }

  private async destroyExact(
    environment: AgentEnvironment,
    provider: AgentEnvironmentProvider,
  ): Promise<void> {
    const signal = AbortSignal.timeout(LOOKUP_MS)
    try {
      if (environment.destroy === undefined) throw new Error('the environment cannot be destroyed')
      assertProvenClose(environment, await environment.destroy({ signal }))
    } catch (error) {
      if (unprovenCloseOf(environment) !== undefined) throw error
      if ((await provider.get?.(environment.id, { signal })) !== null) throw error
    }
    this.gone(environment.id)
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
      providerName: provider.name,
    })
    return environment
  } catch (error) {
    if (entry.state === 'asked' && (keyIsSpent(error) || (first && madeNothing(error))))
      entry.state = 'empty'
    throw error
  }
}

const keyIsSpent = (error: unknown): boolean => causeChain(error).some(isSpentCreateKeyRefusal)

/** `HOST_SLOT_UNAVAILABLE` names a parked environment that still exists. */
const madeNothing = (error: unknown): boolean =>
  provesNothingCreated(error) ||
  (refusedForRoom(error) &&
    !causeChain(error).some(
      (cause) => String(Reflect.get(cause, 'code')).toLowerCase() === 'host_slot_unavailable',
    ))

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
}

/** What the journal cannot prove closed under one node. */
interface LeftOpen {
  readonly nodeId: NodeId
  readonly treeRoot: NodeId
  /** Whether no process will run the node again. */
  readonly ended: boolean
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
  if (event.kind === 'environment-teardown' && event.destroyed) {
    for (const [key, open] of node.environments)
      if (open.environmentId === event.environmentId) node.environments.delete(key)
  }
  if (event.kind !== 'execution-admitted') return
  const { admission } = event
  const at =
    admission.phase === 'dispatched'
      ? { environmentId: admission.controlRef.environmentId, provider: admission.controlRef.provider }
      : admission.phase === 'environment'
        ? { environmentId: admission.environmentId, provider: admission.provider }
        : { provider: admission.provider }
  // A keyed continuation runs in the environment of the node before it.
  if ('environmentId' in at)
    for (const other of nodes.values())
      if (other !== node)
        for (const [key, open] of other.environments)
          if (open.environmentId === at.environmentId) other.environments.delete(key)
  const known = node.environments.get(admission.idempotencyKey)
  node.environments.set(admission.idempotencyKey, {
    ...known,
    key: admission.idempotencyKey,
    ...at,
  })
  nodes.set(event.id, node)
}

/** @internal One run's nodes and their places. */
export class RunEnvironmentPlaces {
  private readonly state: AllocatorState
  private readonly nodes = new Map<NodeId, EnvironmentPlace>()
  private readonly unclaimed = new Set<NodeId>()
  private readonly providers = new Map<string, AgentEnvironmentProvider>()

  constructor(
    readonly places: EnvironmentPlaces,
    /** Aborted when the run is interrupted: what is open then belongs to its resume. */
    readonly signal: AbortSignal,
  ) {
    this.state = allocatorStates.get(places)!
  }

  /** The places of one spawned node, with what a prior process left open under it. */
  of(nodeId: NodeId, depth: number): EnvironmentPlace {
    const place =
      this.nodes.get(nodeId) ?? new EnvironmentPlace(this.state, nodeId, this.providers)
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
      if (node.ended) place.settle(() => this.unlessInterrupted(() => release(node, place)))
      else this.unclaimed.add(node.nodeId)
    }
  }

  /** Recovery is over: a node it did not claim is in doubt, and only its provider can free it. */
  recovered(): void {
    for (const nodeId of this.unclaimed) {
      const place = this.nodes.get(nodeId)!
      place.settle(() =>
        place.releaseUnnamed('its worker is in doubt and cannot be recovered'),
      )
    }
    this.unclaimed.clear()
  }

  async unlessInterrupted(
    release: () => Promise<EnvironmentRelease>,
  ): Promise<EnvironmentRelease> {
    if (this.signal.aborted) return { kept: 'the run was interrupted and its resume recovers it' }
    return release()
  }

  async close(): Promise<void> {
    await Promise.all([...this.nodes.values()].map((place) => place.close()))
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
