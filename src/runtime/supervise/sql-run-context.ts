import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads'
import { InMemorySpawnJournal } from '../../durable/in-memory-spawn-stores'
import { parseJsonInSlices } from '../../durable/json-in-slices'
import { replaySlice } from '../../durable/replay-slice'
import { assertContentAddress, encodeDetachedResultBlob } from '../../durable/result-blob-codec'
import type { SqlAdapter } from '../../durable/sql-adapter'
import {
  parseSqlStoredBlob,
  type SqlBlobChunks,
  type SqlStoredBlob,
  sqlBlobChunks,
} from '../../durable/sql-blob-chunks'
import {
  copyParsedSqlBlob,
  DeferredSqlBlobText,
  decodeSqlRunRecord,
  SQL_INLINE_BLOB_CHARS,
  type SqlBlobEntry,
  type SqlStoredBlobEntry,
} from '../../durable/sql-result-blob'
import {
  openSqlRunStoreWithEncoder,
  SqlRunOwnershipError,
  type SqlRunStoreOptions,
} from '../../durable/sql-run-store'
import { ValidationError } from '../../errors'
import type { CoordinationEvent } from '../../mcp/tools/coordination-events'
import { type CoordinationOwnerId, foldCoordinationRecords } from './coordination-log'
import type { BusRecord } from './event-bus'
import {
  createInMemoryRunContext,
  type InMemoryRunContextOptions,
  type RunContext,
  type RunContextLease,
} from './run-context'
import { detachedSnapshot } from './snapshot'
import type { SpawnEvent } from './types'

export { SqlRunOwnershipError } from '../../durable/sql-run-store'

export interface SqlRunContextOptions extends SqlRunStoreOptions, InMemoryRunContextOptions {}

/** SQL stores are read-only outside an acquired ownership capability. runGraph acquires it. */
/** A `RunContext` bound to one fenced SQL ownership generation; read-only until acquired. */
export interface FencedSqlRunContext extends RunContext {
  readonly durability: 'sql'
  readonly runId: string
  /** Capture one read-only inspection cut. Reuse it within one inspection; call again to refresh.
   *  The returned capabilities cannot acquire a lease, execute work, or publish records. */
  readonly readSnapshot?: () => Promise<{
    readonly runId: string
    readonly namespace: string
    readonly head: string
    readonly revision: number
    readonly journal: Readonly<Pick<RunContext['journal'], 'loadTree'>>
    readonly blobs: Readonly<Pick<RunContext['blobs'], 'get'>>
    readonly coordinationLog: Readonly<Pick<NonNullable<RunContext['coordinationLog']>, 'load'>>
  }>
  acquire(signal?: AbortSignal): Promise<RunContextLease>
}

// Only a completed readSnapshot can register a reader. The map keeps the
// verified JSON private and releases it with the reader.
type SnapshotValue = { readonly value: unknown; readonly private: boolean }
const snapshotReaders = new WeakMap<
  object,
  { resolve: (ref: string) => Promise<SnapshotValue | undefined>; large: WeakSet<object> }
>()

/**
 * Copy selected fields from a verified SQL snapshot.
 *
 * Pass the exact `blobs` returned by `readSnapshot()`. A missing ref returns
 * undefined. An array, scalar or null returns null. The result has a null
 * prototype and includes only requested own fields. Explicit nulls stay present.
 * @experimental
 */
export async function getSqlSnapshotBlobFields(
  blobs: Readonly<Pick<RunContext['blobs'], 'get'>>,
  ref: string,
  names: readonly string[],
): Promise<Record<string, unknown> | null | undefined> {
  const reader = snapshotReaders.get(blobs)
  if (!reader) throw new TypeError('Expected the blob reader from a verified SQL snapshot')
  const resolved = await reader.resolve(ref)
  if (resolved === undefined) return undefined
  const { value } = resolved
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const fields: Record<string, unknown> = Object.create(null)
  const checkpoint = replaySlice()
  for (const name of new Set(names)) {
    if (typeof name !== 'string') throw new TypeError('Expected a field name')
    const pending = checkpoint()
    if (pending) await pending
    if (Object.hasOwn(value, name)) {
      const field = Reflect.get(value, name)
      fields[name] = resolved.private ? field : await copyParsedSqlBlob(field, reader.large)
    }
  }
  return fields
}

type Entry =
  | { kind: 'begin'; root: string; at: string }
  | { kind: 'events'; root: string; events: SpawnEvent[] }
  | SqlBlobEntry
  | SqlStoredBlobEntry
  | {
      kind: 'coordination'
      runId: string
      ownerId?: CoordinationOwnerId
      record: BusRecord<CoordinationEvent>
    }

type CoordinationRecord = Extract<Entry, { kind: 'coordination' }>

/**
 * A cross-machine run context on the existing autocommit SqlAdapter. Reuse the same database,
 * tablePrefix and runId on every host; no runDir or shared filesystem is required.
 *
 * Each ownership generation gets fresh store capabilities. The public context can inspect SQL
 * at any time, but cannot write without acquire(). runGraph/supervise acquire and release it.
 * Retained provider execution supplies external admission/result idempotency; SQL does not turn
 * an arbitrary unkeyed network effect into an exactly-once operation.
 * @experimental
 */
export async function createFencedSqlRunContext(
  db: SqlAdapter,
  runId: string,
  options: SqlRunContextOptions = {},
): Promise<FencedSqlRunContext> {
  const store = await openSqlRunStoreWithEncoder<Entry, string>(
    db,
    runId,
    options,
    (text) => text,
    decodeSqlRunRecord,
  )
  // The store validated the prefix. Large blob text lives beside the records, out of line.
  const chunks = sqlBlobChunks(db, `${options.tablePrefix ?? 'agent_run'}_blobs`, runId)
  await chunks.ensure()
  const { executors } = createInMemoryRunContext({
    withDriver: options.withDriver ?? true,
  })
  const cold = async () => {
    const cut = await store.readSnapshot()
    const view = await projection(cut.records, chunks)
    return Object.freeze({
      runId,
      namespace: cut.namespace,
      head: cut.head,
      revision: cut.revision,
      journal: Object.freeze({
        loadTree: (root: string, hint?: { forNode: string }) => view.journal.loadTree(root, hint),
      }),
      blobs: view.snapshotBlobs(),
      coordinationLog: Object.freeze({
        load: async (id: string, owner?: CoordinationOwnerId) =>
          structuredClone(await view.loadCoordination(id, owner)),
      }),
    })
  }
  const unowned = async (): Promise<never> => {
    throw new SqlRunOwnershipError(`SQL run '${runId}' requires an acquired lease before writing`)
  }
  const context: FencedSqlRunContext = {
    durability: 'sql',
    runId,
    namespace: store.namespace,
    resume: true,
    executors,
    readSnapshot: cold,
    journal: {
      loadTree: async (root, hint) => (await cold()).journal.loadTree(root, hint),
      beginTree: unowned,
      appendEvent: unowned,
      appendEvents: unowned,
    },
    blobs: {
      get: async (ref) => (await cold()).blobs.get(ref),
      put: unowned,
    },
    coordinationLog: {
      load: async (id, owner) => (await cold()).coordinationLog.load(id, owner),
      append: unowned,
    },
    async acquire(signal) {
      const lease = await store.acquire(signal)
      try {
        const failureController = new AbortController()
        const leaseSignal = AbortSignal.any([lease.signal, failureController.signal])
        const view = await projection(lease.records, chunks)
        let tail: Promise<void> = Promise.resolve()
        let copies: MessageChannel | undefined
        let accepting = true
        let failed: unknown
        let hasFailed = false
        const check = () => {
          leaseSignal.throwIfAborted()
          if (hasFailed) throw failed
        }
        const read = async <T>(operation: () => Promise<T>): Promise<T> => {
          await tail
          check()
          return operation()
        }
        const enqueue = (operation: () => Promise<void>) => {
          const write = tail.then(() => {
            check()
            return operation()
          })
          tail = write.catch((error) => {
            hasFailed = true
            failed = error
            failureController.abort(error)
          })
          return write
        }
        const commit = (entry: Exclude<Entry, SqlStoredBlobEntry>): Promise<void> => {
          if (!accepting) return unowned()
          if (entry.kind === 'blobs') {
            // Split the two halves of structuredClone. The send captures mutable input
            // synchronously. The single writer receives in the same order, on a fresh
            // turn if capture used the slice. A refused send queues no data or write.
            copies ??= new MessageChannel()
            const { port1, port2 } = copies
            const slice = replaySlice()
            try {
              port1.postMessage(entry)
            } catch (cause) {
              throw new ValidationError('SQL run record: input must be structured-cloneable', {
                cause,
              })
            }
            return enqueue(async () => {
              const pending = slice()
              if (pending) await pending
              const captured = receiveMessageOnPort(port2)!.message as SqlBlobEntry
              const ready = slice()
              if (ready) await ready
              return view.put(captured, lease.append, leaseSignal)
            })
          }
          const captured = detachedSnapshot(entry, 'SQL run record')
          return enqueue(async () => {
            if (await view.apply(captured)) await lease.append(JSON.stringify(captured))
          })
        }
        const bound: RunContext = {
          durability: 'sql',
          runId,
          namespace: store.namespace,
          resume: true,
          executors,
          journal: {
            loadTree: (root, hint) => read(() => view.journal.loadTree(root, hint)),
            beginTree: (root, at) => commit({ kind: 'begin', root, at }),
            appendEvent: (root, event) => commit({ kind: 'events', root, events: [event] }),
            appendEvents: (root, events) => commit({ kind: 'events', root, events: [...events] }),
          },
          blobs: {
            get: (ref) => read(() => view.blobs.get(ref)),
            put: (ref, value) => commit({ kind: 'blobs', ref, value }),
          },
          coordinationLog: {
            load: (id, owner) => read(() => view.loadCoordination(id, owner)),
            append: (id, record, ownerId) =>
              commit({
                kind: 'coordination',
                runId: id,
                record,
                ...(ownerId === undefined ? {} : { ownerId }),
              }),
          },
        }
        return {
          context: Object.freeze(bound),
          signal: leaseSignal,
          async release() {
            accepting = false
            await tail
            copies?.port1.close()
            copies?.port2.close()
            await lease.release()
          },
        }
      } catch (error) {
        await lease.release().catch(() => undefined)
        throw error
      }
    },
  }
  return Object.freeze(context)
}

/** Reuse the existing journal's uniqueness/sequence rules and blob hash validation verbatim.
 * Large blobs stay unparsed here: a read fetches, verifies and parses one in slices. */
async function projection(entries: readonly Entry[], chunks: SqlBlobChunks) {
  const journal: RunContext['journal'] = new InMemorySpawnJournal()
  type Held = { inline: unknown } | { deferred: string } | { stored: SqlStoredBlob }
  const values = new Map<string, Held>()
  const large = new WeakSet<object>()
  // Refs whose deferred or stored text this view has already matched to its content address.
  const verified = new Set<string>()
  /** The verified value: the shared inline one, or a private parse of large text. Every
   * large read parses its own copy, so nothing large stays resident. */
  const resolve = async (ref: string): Promise<SnapshotValue | undefined> => {
    const held = values.get(ref)
    if (held === undefined) return undefined
    if ('inline' in held) return { value: held.inline, private: false }
    const text = 'stored' in held ? await chunks.read(held.stored) : held.deferred
    const value = await parseJsonInSlices(text)
    if (!verified.has(ref)) {
      await assertContentAddress(ref, value)
      verified.add(ref)
    }
    return { value, private: true }
  }
  const blobs = {
    async get(ref: string) {
      const resolved = await resolve(ref)
      if (resolved === undefined) return undefined
      return resolved.private ? resolved.value : copyParsedSqlBlob(resolved.value, large)
    },
  }
  const beginnings = new Map<string, string>()
  const coordination: CoordinationRecord[] = []
  const apply = async (entry: Entry): Promise<boolean> => {
    switch (entry.kind) {
      case 'begin': {
        const prior = beginnings.get(entry.root)
        await journal.beginTree(entry.root, entry.at)
        beginnings.set(entry.root, entry.at)
        return prior === undefined
      }
      case 'events':
        for (const event of entry.events) await journal.appendEvent(entry.root, event)
        return entry.events.length > 0
      case 'blobs': {
        if (typeof entry.ref !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(entry.ref))
          throw new Error('result blob must name a content address')
        if ('stored' in entry && entry.stored !== undefined) {
          values.set(entry.ref, { stored: parseSqlStoredBlob(entry.stored) })
          return true
        }
        const { value } = entry as SqlBlobEntry
        if (value instanceof DeferredSqlBlobText) {
          values.set(entry.ref, { deferred: value.text })
          return true
        }
        if (value === undefined) throw new Error('result blob must contain JSON')
        await assertContentAddress(entry.ref, value, { large })
        values.set(entry.ref, { inline: value })
        return true
      }
      case 'coordination':
        if (entry.record.event.type === 'settled') return false
        coordination.push(entry)
        return true
      default:
        throw new Error('Unknown SQL run record kind')
    }
  }
  // The SQL reader already verified every link and parsed the small private JSON values.
  // Check their content addresses once; deferred and stored blobs are checked when read.
  // Only new writes need detachment and a serialization round trip.
  const checkpoint = replaySlice()
  for (const entry of entries) {
    await checkpoint()
    await apply(entry)
  }
  return {
    journal,
    blobs,
    snapshotBlobs() {
      const reader = Object.freeze({ get: blobs.get })
      snapshotReaders.set(reader, { resolve, large })
      return reader
    },
    async put(
      { ref, value }: SqlBlobEntry,
      append: (text: string) => Promise<void>,
      signal?: AbortSignal,
    ) {
      const { snapshot, parts } = await encodeDetachedResultBlob(ref, value, {
        largeSnapshots: large,
        refuseSharedMemory: true,
      })
      if (values.has(ref)) return
      if (parts.reduce((n, part) => n + part.length, 0) <= SQL_INLINE_BLOB_CHARS) {
        const text = parts.join('')
        await append(`{"kind":"blobs","ref":${JSON.stringify(ref)},"value":${text}}`)
        values.set(ref, { inline: snapshot })
        return
      }
      // Bounded staging rows first; the small record that names them publishes them.
      const stored = await chunks.write(parts, signal)
      await append(JSON.stringify({ kind: 'blobs', ref, stored }))
      values.set(ref, { stored })
      verified.add(ref)
    },
    apply,
    loadCoordination(id: string, ownerId?: CoordinationOwnerId) {
      return foldCoordinationRecords(
        coordination.map(({ runId, ownerId, record }) => ({
          runId,
          ...record,
          ...(ownerId === undefined ? {} : { ownerId }),
        })),
        id,
        ownerId,
      )
    },
  }
}
