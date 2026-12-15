import type { FileHandle } from 'node:fs/promises'
import { detachedSnapshot } from '../../runtime/supervise/snapshot'
import type { NodeId, SpawnEvent, SpawnJournal } from '../../runtime/supervise/types'
import { journalFileStamp } from '../jsonl-append'
import { appendCommittedJsonLine, isNoEntError, readCommittedJsonLines } from '../jsonl-file'
import { captureRunWriteContext } from '../run-fence'
import { SpawnEventIndex } from './event-index'
import { spawnJournalRecordEvents } from './record-events'

/**
 * Append every event as one grouped publication where the journal supports it (`appendEvents`),
 * preserving legacy per-event appends otherwise — the SQL contexts' fenced head advances once.
 * @internal
 */
export async function appendSpawnEvents(
  journal: SpawnJournal,
  root: NodeId,
  events: ReadonlyArray<SpawnEvent>,
): Promise<void> {
  if (journal.appendEvents !== undefined) return journal.appendEvents(root, events)
  for (const event of events) await journal.appendEvent(root, event)
}

/**
 * Keep node selection exact on stores that predate indexed reads.
 * @internal
 */
export async function loadNodeEvents(
  journal: Pick<SpawnJournal, 'loadTree'>,
  root: NodeId,
  id: NodeId,
): Promise<SpawnEvent[]> {
  const events = await journal.loadTree(root, { forNode: id })
  return events?.filter((event) => event.id === id) ?? []
}

interface RecordRange {
  start: number
  end: number
}

/** The append validator already visits each envelope once. Keep its byte boundaries,
 * never its payload. A grouped envelope has one span even if a node occurs twice. */
class IndexedTree {
  readonly index: SpawnEventIndex
  private readonly ranges = new Map<NodeId | undefined, RecordRange[]>()

  constructor(
    root: NodeId,
    readonly begunAt: string,
  ) {
    this.index = new SpawnEventIndex(root)
  }

  record(events: readonly SpawnEvent[], { start, end }: RecordRange): void {
    const range = { start, end }
    for (const id of new Set([undefined, ...events.map((event) => event.id)])) {
      const list = this.ranges.get(id)
      if (!list) this.ranges.set(id, [range])
      else {
        const last = list[list.length - 1]!
        // Replace, never extend a range already handed to a prefix reader.
        if (last.end === start) list[list.length - 1] = { start: last.start, end }
        else list.push(range)
      }
    }
  }

  records(forNode?: NodeId): RecordRange[] {
    return this.ranges.get(forNode)?.slice() ?? []
  }
}

/**
 * JSONL on disk. One line per record: the first record is `begin`, subsequent records
 * are `event` or atomic `events` envelopes. `loadTree` replays the requested
 * records of the validated file prefix. Cold and changed files get the same
 * corruption checks as the in-memory store. Each append fsyncs so a crash between
 * writes never loses an acknowledged event.
 *
 * @stable
 */
export class FileSpawnJournal implements SpawnJournal {
  private readonly writeContext = captureRunWriteContext()
  private appendTail: Promise<void> = Promise.resolve()
  // Rebuildable validation state, not another journal or a copy of event payloads.
  private appendIndex: { stamp: string | undefined; trees: Map<NodeId, IndexedTree> } | undefined

  constructor(private readonly path: string) {}

  // The concrete API reads a complete tree. Only the journal adapter supplies a read hint.
  loadTree(root: NodeId): Promise<SpawnEvent[] | undefined>
  async loadTree(
    root: NodeId,
    hint: { forNode: NodeId } | undefined = undefined,
  ): Promise<SpawnEvent[] | undefined> {
    const forNode = hint?.forNode
    // A local writer may have written a complete line but still be syncing it. Take the
    // descriptor, stamp and immutable range snapshot between writes, then release the
    // queue before reading any bytes. A cold or externally changed file still replays.
    const prefix = await this.serializeAppend(async () => {
      const fs = await import('node:fs/promises')
      let handle: FileHandle
      try {
        handle = await fs.open(this.path, 'r')
      } catch (error) {
        if (isNoEntError(error)) return undefined
        throw error
      }
      try {
        const stat = await handle.stat({ bigint: true })
        const stamp = journalFileStamp(stat)
        const current = this.appendIndex
        const observed = current?.stamp
        const ranges =
          current?.stamp === stamp ? current.trees.get(root)?.records(forNode) : undefined
        return { handle, stamp, current, observed, end: Number(stat.size), ranges }
      } catch (error) {
        await handle.close()
        throw error
      }
    }, 'prefix')
    if (prefix === undefined) return undefined
    const { handle, stamp, current, observed, end, ranges } = prefix
    try {
      const events: SpawnEvent[] = []
      if (observed !== stamp) {
        // Do not displace an index that a concurrent writer has advanced.
        const { trees, complete } = await replay(this.path, {
          handle,
          end,
          root,
          forNode,
          events,
        })
        if (complete && current === this.appendIndex && current?.stamp === observed)
          this.appendIndex = { stamp, trees }
        return trees.has(root) ? events : undefined
      }
      if (!ranges) return undefined
      for (const { start, end } of ranges) {
        for await (const record of readCommittedJsonLines<SpawnJournalRecord>(this.path, {
          handle,
          start,
          end,
        })) {
          if (record.root !== root) throw new Error('spawn journal changed during indexed read')
          for (const event of spawnJournalRecordEvents(record)) {
            if (forNode === undefined || event.id === forNode) events.push(event)
          }
        }
      }
      return events
    } finally {
      await handle.close()
    }
  }

  async beginTree(root: NodeId, at: string): Promise<void> {
    return this.serializeAppend(async () => {
      const state = await this.validationIndex()
      const existing = state.trees.get(root)
      if (existing) {
        if (existing.begunAt !== at) {
          throw new Error(
            `spawn tree '${root}' already begun in ${this.path} at ${existing.begunAt}; refusing to overwrite with ${at}`,
          )
        }
        return
      }
      state.stamp = (await this.writeRecord({ kind: 'begin', root, at })).stamp
      state.trees.set(root, new IndexedTree(root, at))
    })
  }

  async appendEvent(root: NodeId, ev: SpawnEvent): Promise<void> {
    const event = detachedSnapshot(ev, 'spawn event')
    return this.serializeAppend(async () => {
      const state = await this.validationIndex()
      const tree = state.trees.get(root)
      if (tree === undefined) {
        throw new Error(`appendEvent called for unknown spawn tree '${root}'; call beginTree first`)
      }
      tree.index.assert(event)
      const committed = await this.writeRecord({ kind: 'event', root, event })
      state.stamp = committed.stamp
      tree.record([event], committed)
      // An unacknowledged append cannot advance validation state. A failed write invalidates
      // the index, so recovery reads the actual committed bytes before admitting another event.
      tree.index.add(event)
    })
  }

  async appendEvents(root: NodeId, events: ReadonlyArray<SpawnEvent>): Promise<void> {
    const captured = detachedSnapshot(events, 'spawn events')
    return this.serializeAppend(async () => {
      const state = await this.validationIndex()
      const tree = state.trees.get(root)
      if (tree === undefined) {
        throw new Error(
          `appendEvents called for unknown spawn tree '${root}'; call beginTree first`,
        )
      }
      try {
        // This queue exclusively owns the private index. Stage validation without copying the
        // entire tree per spawn; any rejection discards it before another append can use it.
        for (const event of captured) {
          tree.index.assert(event)
          tree.index.add(event)
        }
        const committed = await this.writeRecord({ kind: 'events', root, events: captured })
        state.stamp = committed.stamp
        tree.record(captured, committed)
      } catch (error) {
        this.appendIndex = undefined
        throw error
      }
    })
  }

  private async validationIndex() {
    const stamp = await this.fileStamp()
    if (this.appendIndex && this.appendIndex.stamp === stamp) return this.appendIndex
    this.appendIndex = undefined
    const trees =
      stamp === undefined ? new Map<NodeId, IndexedTree>() : (await replay(this.path)).trees
    if ((await this.fileStamp()) !== stamp) {
      throw new Error('spawn journal changed while rebuilding its append index')
    }
    this.appendIndex = { stamp, trees }
    return this.appendIndex
  }

  private async fileStamp(): Promise<string | undefined> {
    const fs = await import('node:fs/promises')
    try {
      return journalFileStamp(await fs.stat(this.path, { bigint: true }))
    } catch (error) {
      if (isNoEntError(error)) return undefined
      throw error
    }
  }

  private serializeAppend<T>(
    operation: () => Promise<T>,
    kind: 'write' | 'prefix' = 'write',
  ): Promise<T> {
    // Reads participate in ordering without capturing or changing a run's write claim.
    const result = this.appendTail.then(() =>
      kind === 'write' ? this.writeContext(operation) : operation(),
    )
    this.appendTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async writeRecord(record: SpawnJournalRecord) {
    const fs = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    try {
      await fs.mkdir(dirname(this.path), { recursive: true })
      return await appendCommittedJsonLine(this.path, record, { journalStamp: true })
    } catch (error) {
      this.appendIndex = undefined
      throw error
    }
  }
}

async function replay(
  path: string,
  read?: {
    handle: FileHandle
    end: number
    root: NodeId
    forNode: NodeId | undefined
    events: SpawnEvent[]
  },
) {
  const trees = new Map<NodeId, IndexedTree>()
  let complete = true
  let start = 0
  let end = 0
  for await (const record of readCommittedJsonLines<SpawnJournalRecord>(path, {
    ...(read && { handle: read.handle, end: read.end }),
    onCommit(offset) {
      start = end
      end = offset
    },
  })) {
    const selected = read?.root === record.root
    if (!complete && !selected) continue
    if (record.kind === 'begin') {
      if (!trees.has(record.root)) trees.set(record.root, new IndexedTree(record.root, record.at))
      continue
    }
    try {
      const tree = trees.get(record.root)
      if (!tree)
        throw new Error(
          `spawn journal corrupted: event for tree '${record.root}' precedes its begin record`,
        )
      const events = spawnJournalRecordEvents(record)
      for (const event of events) {
        tree.index.assert(event)
        tree.index.add(event)
        if (read && selected && (read.forNode === undefined || read.forNode === event.id))
          read.events.push(event)
      }
      tree.record(events, { start, end })
    } catch (error) {
      // Reads validate their requested tree. A damaged sibling must never
      // authorize a write or populate the shared index.
      if (!read || selected) throw error
      complete = false
    }
  }
  return { trees, complete }
}

type SpawnJournalRecord =
  | { kind: 'begin'; root: NodeId; at: string }
  | { kind: 'event'; root: NodeId; event: SpawnEvent }
  | { kind: 'events'; root: NodeId; events: ReadonlyArray<SpawnEvent> }
