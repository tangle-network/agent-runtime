/**
 * The child→parent message bus: the one pipe for every message a worker, sub-driver or analyst
 * sends up to the driver (settled outputs, questions and trace-analyst findings), in two lanes:
 *
 *   - PASS-THROUGH (`subscribe`): every published event reaches subscribers immediately, for online
 *     steering and live observation.
 *   - STANDBY (`pull`): events also queue so the driver consumes them on its own cadence. The queue
 *     is PRIORITY-ordered: a higher-`priority` event (a blocking question) is bumped ahead of queued
 *     settles and findings; ties resolve FIFO by publish order.
 *
 * Every event is stamped with a monotonic `seq` and wall-clock `at`; `history()` keeps this
 * process's ordered log and `stats()` counts published and pulled events by kind.
 *
 * @experimental
 */

/** Every bus event is a discriminated union member keyed by `type`. */
export interface BusEvent {
  readonly type: string
}

/** A published event stamped for ordering and observability. `seq` is the monotonic publish index;
 *  `priority` drives pull order (higher = bumped ahead); `at` is the wall-clock publish time (ms). */
export interface BusRecord<E extends BusEvent> {
  readonly seq: number
  readonly at: number
  readonly priority: number
  readonly event: E
}

export interface PublishOptions {
  /** Higher = pulled ahead of lower-priority queued events (default 0). A blocking question sets
   *  this so it bumps to the front of the driver's inbox. */
  readonly priority?: number
  /** Whether the event enters the pull queue (default true). Set `false` for record-only events —
   *  the parent→child down-leg (steer / answer / resume): they belong in `history()` and reach
   *  `subscribe` observers, but the parent must never `pull` its own outbound message back. */
  readonly queue?: boolean
}

export interface BusStats {
  readonly published: number
  readonly pulled: number
  /** Count published per event `type`. */
  readonly byKind: Readonly<Record<string, number>>
}

/** The child→parent coordination bus surface: publish, priority-ordered pull, pass-through subscribe, history, and stats.
 * @experimental In-process only — the durable cross-process mailbox this interface is designed
 * to admit is not implemented (docs/agent-managed-compute/README.md). */
export interface EventBus<E extends BusEvent> {
  /** Stamp the event, await every subscriber in order, then make it pull-visible. A subscriber
   *  failure leaves the event invisible and retrying the SAME event object reuses the exact stamp.
   *  This lets an awaited product observer commit its record before a supervisor can consume it. */
  publish(event: E, opts?: PublishOptions): Promise<BusRecord<E>>
  /** {@link EventBus.pullRecord}'s event alone. */
  pull(kinds?: ReadonlyArray<E['type']>): E | undefined
  /** Remove and return the highest-priority QUEUED record whose type is in `kinds` (any if omitted),
   *  ties broken FIFO by `seq`; `undefined` when nothing matches. */
  pullRecord(kinds?: ReadonlyArray<E['type']>): BusRecord<E> | undefined
  /** Remove and return the queued record with this `seq`, which its consumer read another way. */
  take?(seq: number): BusRecord<E> | undefined
  /** The queued, not-yet-pulled records in publish order (filtered by `kinds` when given), as a
   *  copy: reading it never changes what `pullRecord` returns next. */
  queued(kinds?: ReadonlyArray<E['type']>): ReadonlyArray<BusRecord<E>>
  /** Register a pass-through handler; it receives the stamped record of every event published after
   *  registration. Returns an unsubscribe fn. */
  subscribe(handler: (record: BusRecord<E>) => void | Promise<void>): () => void
  /** Register a handler called once an event has entered the pull queue, after every subscriber
   *  acknowledged it — the moment a waiting consumer can pull it. Returns an unsubscribe fn. */
  onQueued(handler: (record: BusRecord<E>) => void): () => void
  /** Count of queued, not-yet-pulled events (filtered by `kinds` when given). */
  pending(kinds?: ReadonlyArray<E['type']>): number
  /** The full ordered log of every event published in this process (audit evidence, not replay). */
  history(): ReadonlyArray<BusRecord<E>>
  /** Throughput counters for observability dashboards. */
  stats(): BusStats
}

/** The same value with every half character in its text replaced by `�`; the value itself when there is none. An event's
 *  text comes from workers, tools and providers, and the digest that identifies an event refuses half a character. */
function wholeCharacters<T>(value: T): T {
  // One copy for each object, so a cycle or a shared object keeps its shape. The map is also the worklist: walking it
  // reaches what is added on the way, and a deeply nested outcome cannot end the stack.
  const copies = new Map<object, object>()
  let cut = false
  const whole = (part: unknown): unknown => {
    if (typeof part === 'string') {
      if (part.isWellFormed()) return part
      cut = true
      return part.toWellFormed()
    }
    if (part === null || typeof part !== 'object') return part
    const kind = Object.getPrototypeOf(part)
    if (kind !== Array.prototype && kind !== Object.prototype && kind !== null) return part
    const known = copies.get(part)
    if (known) return known
    const copy: object = Array.isArray(part) ? new Array(part.length) : Object.create(kind)
    copies.set(part, copy)
    return copy
  }
  const root = whole(value)
  for (const [source, copy] of copies) {
    for (const [key, part] of Object.entries(source)) {
      // Defined, not assigned: assigning `__proto__` would change the prototype.
      Object.defineProperty(copy, key, {
        value: whole(part),
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
  }
  return cut ? (root as T) : value
}

/** Create the child→parent coordination bus: one typed pipe for settled outputs, questions, and analyst findings, with a priority-ordered pull queue and a pass-through subscribe lane.
 * @experimental In-process queue; durability is a transport swap that does not exist yet. */
export function createEventBus<E extends BusEvent>(now: () => number = Date.now): EventBus<E> {
  const queue: BusRecord<E>[] = []
  const log: BusRecord<E>[] = []
  const subscribers: Array<(record: BusRecord<E>) => void | Promise<void>> = []
  const queuedHandlers: Array<(record: BusRecord<E>) => void> = []
  const byKind: Record<string, number> = {}
  // A failed publication is staged, not published. Coordination retains and retries the same event
  // object, so the exact BusRecord survives a lost acknowledgement and downstream idempotency keys
  // do not change between attempts.
  const staged = new WeakMap<object, BusRecord<E>>()
  let seq = 0
  let published = 0
  let pulled = 0

  const matches = (r: BusRecord<E>, kinds?: ReadonlyArray<E['type']>) =>
    !kinds || kinds.includes(r.event.type)

  // Index of the highest-priority matching record; ties resolve to the earliest `seq` (the queue is
  // maintained in publish order, so the first scan hit at the max priority is the oldest).
  const bestIndex = (kinds?: ReadonlyArray<E['type']>): number => {
    let best = -1
    let bestPriority = Number.NEGATIVE_INFINITY
    for (let i = 0; i < queue.length; i++) {
      const r = queue[i]
      if (!r || !matches(r, kinds)) continue
      if (r.priority > bestPriority) {
        best = i
        bestPriority = r.priority
      }
    }
    return best
  }

  const pullAt = (i: number): BusRecord<E> | undefined => {
    if (i < 0) return undefined
    pulled++
    return queue.splice(i, 1)[0]
  }
  const pullRecord = (kinds?: ReadonlyArray<E['type']>) => pullAt(bestIndex(kinds))

  return {
    async publish(event, opts) {
      const record =
        staged.get(event) ??
        ({
          seq: seq++,
          at: now(),
          priority: opts?.priority ?? 0,
          event: wholeCharacters(event),
        } satisfies BusRecord<E>)
      staged.set(event, record)
      // Sequential, not Promise.all: transaction observers must see causal order. Nothing enters
      // the pull queue or successful history until all observers acknowledge the record.
      for (const handler of subscribers) await handler(record)
      staged.delete(event)
      // Record-only events (the down-leg) skip the pull queue but still hit the log + subscribers.
      if (opts?.queue !== false) queue.push(record)
      log.push(record)
      published += 1
      byKind[event.type] = (byKind[event.type] ?? 0) + 1
      if (opts?.queue !== false) for (const handler of [...queuedHandlers]) handler(record)
      return record
    },
    pull: (kinds) => pullRecord(kinds)?.event,
    pullRecord,
    take: (seq) => pullAt(queue.findIndex((r) => r.seq === seq)),
    queued(kinds) {
      return queue.filter((r) => matches(r, kinds))
    },
    subscribe(handler) {
      subscribers.push(handler)
      return () => {
        const i = subscribers.indexOf(handler)
        if (i >= 0) subscribers.splice(i, 1)
      }
    },
    onQueued(handler) {
      queuedHandlers.push(handler)
      return () => {
        const i = queuedHandlers.indexOf(handler)
        if (i >= 0) queuedHandlers.splice(i, 1)
      }
    },
    pending(kinds) {
      return kinds ? queue.filter((r) => matches(r, kinds)).length : queue.length
    },
    history() {
      return log
    },
    stats() {
      return { published, pulled, byKind: { ...byKind } }
    },
  }
}
