import { InMemorySpawnJournal } from '../../durable/in-memory-spawn-stores'
import { replaySlice } from '../../durable/replay-slice'
import { assertContentAddress } from '../../durable/spawn-journal/result-blob-store'
import type { SqlAdapter } from '../../durable/sql-adapter'
import { captureSqlBlob, copyParsedSqlBlob, type SqlBlobEntry } from '../../durable/sql-result-blob'
import {
  openSqlRunStore,
  SqlRunOwnershipError,
  type SqlRunStoreOptions,
} from '../../durable/sql-run-store'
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

type Entry =
  | { kind: 'begin'; root: string; at: string }
  | { kind: 'events'; root: string; events: SpawnEvent[] }
  | SqlBlobEntry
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
  const store = await openSqlRunStore<Entry>(db, runId, options)
  const { executors } = createInMemoryRunContext({
    withDriver: options.withDriver ?? true,
  })
  const cold = async () => {
    const cut = await store.readSnapshot?.()
    if (!cut) throw new Error('SQL run store does not support read snapshots')
    const view = await projection(cut.records)
    return Object.freeze({
      runId,
      namespace: cut.namespace,
      head: cut.head,
      revision: cut.revision,
      journal: Object.freeze({
        loadTree: (root: string, forNode?: string) => view.journal.loadTree(root, forNode),
      }),
      blobs: Object.freeze({ get: (ref: string) => view.blobs.get(ref) }),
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
      loadTree: async (root, forNode) => (await cold()).journal.loadTree(root, forNode),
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
        const view = await projection(lease.records)
        let tail: Promise<void> = Promise.resolve()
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
        const publish = async (record: Entry) => {
          if (await view.apply(record)) await lease.append(record)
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
        const commit = (entry: Entry): Promise<void> => {
          if (!accepting) return unowned()
          if (entry.kind === 'blobs') {
            const captured = captureSqlBlob(entry)
            return enqueue(async () => publish(await captured.decode())).finally(captured.close)
          }
          const captured = detachedSnapshot(entry, 'SQL run record')
          return enqueue(() => publish(captured))
        }
        const bound: RunContext = {
          durability: 'sql',
          runId,
          namespace: store.namespace,
          resume: true,
          executors,
          journal: {
            loadTree: (root, forNode) => read(() => view.journal.loadTree(root, forNode)),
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

/** Reuse the existing journal's uniqueness/sequence rules and blob hash validation verbatim. */
async function projection(entries: readonly Entry[]) {
  const journal = new InMemorySpawnJournal()
  const values = new Map<string, unknown>()
  const blobs = {
    get: (ref: string) => copyParsedSqlBlob(values.get(ref)),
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
        // New writes have passed their pre-serialization check. Check the parsed
        // value, including duplicate puts, before the lease can publish the record.
        await assertContentAddress(entry.ref, entry.value)
        if (values.has(entry.ref)) return false
        values.set(entry.ref, entry.value)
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
  // The SQL reader already verified every link and parsed private JSON values.
  // Check their content addresses once. Only new writes need detachment and a
  // serialization round trip. A reader always receives its own copy above.
  const checkpoint = replaySlice()
  for (const entry of entries) {
    await checkpoint()
    if (entry.kind === 'blobs') {
      if (entry.value === undefined) throw new Error('result blob must contain JSON')
      await assertContentAddress(entry.ref, entry.value)
      values.set(entry.ref, entry.value)
    } else await apply(entry)
  }
  return {
    journal,
    blobs,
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
