import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import type { SqlAdapter } from '../../../src/durable/sql-adapter'
import { SqlRunOwnershipError } from '../../../src/runtime/supervise/sql-run-context'

export type SqlBoundary = (
  when: 'before' | 'after',
  sql: string,
  params: readonly unknown[],
) => void | Promise<void>

/**
 * The run-context lease the SQL durability tests hold. The heartbeat must land within the lease
 * even when the test host stalls the event loop: at 400 ms a loaded CI runner let a live owner's
 * lease expire mid-run. A takeover after a SIGKILL waits out at most one lease.
 */
export const TEST_LEASE = { leaseMs: 2_000, heartbeatMs: 250 } as const

/** Preserve unrelated driver failures; SQLite BUSY is a real competing-writer denial. */
export function isSqlOwnershipDenial(error: unknown): error is Error {
  return (
    error instanceof SqlRunOwnershipError ||
    (error instanceof Error &&
      'code' in error &&
      error.code === 'ERR_SQLITE_ERROR' &&
      'errcode' in error &&
      error.errcode === 5)
  )
}

/**
 * Real independent sqlite connections, not a SQL interpreter mock. This driver runs on the
 * caller's event loop, and with synchronous=FULL every commit's fsync holds the loop: a single
 * lease UPDATE took 219 ms on a loaded Beelink (15 Dec). Consumers should run SQLite on a worker
 * thread, as Platform's sqlite-worker-client does; {@link openSqlOffLoop} is that shape.
 */
export function openSql(path: string, boundary?: SqlBoundary) {
  const database = new DatabaseSync(path)
  database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 10000')
  const adapter: SqlAdapter = {
    async exec(sql, params = []) {
      await boundary?.('before', sql, params)
      const result = database.prepare(sql).run(...(params as never[]))
      await boundary?.('after', sql, params)
      return { rowsAffected: Number(result.changes) }
    },
    async query<Row>(sql: string, params: readonly unknown[] = []): Promise<Row[]> {
      return database.prepare(sql).all(...(params as never[])) as Row[]
    },
  }
  return { database, adapter }
}

// The worker owns one node:sqlite connection with the same pragmas as openSql. Plain JS, so it
// loads in an eval worker with no TypeScript loader.
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { DatabaseSync } = require('node:sqlite')
const database = new DatabaseSync(workerData.path)
database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 10000')
parentPort.on('message', ({ id, kind, sql, params }) => {
  try {
    if (kind === 'close') {
      database.close()
      parentPort.postMessage({ id, ok: true })
      return
    }
    const statement = database.prepare(sql)
    const value =
      kind === 'exec' ? { rowsAffected: Number(statement.run(...params).changes) } : statement.all(...params)
    parentPort.postMessage({ id, ok: true, value })
  } catch (error) {
    parentPort.postMessage({
      id,
      ok: false,
      error: { message: String(error && error.message), code: error && error.code, errcode: error && error.errcode },
    })
  }
})
`

/**
 * The same sqlite connection as {@link openSql}, durability included (WAL, synchronous=FULL),
 * run on a worker thread the way Platform runs its local database (agent-container
 * products/platform/api/src/lib/db.ts, createSqliteWorkerClient): a commit's fsync blocks the
 * worker, never the caller's event loop.
 */
export function openSqlOffLoop(path: string) {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { path } })
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  let next = 0
  type Reply = {
    id: number
    ok: boolean
    value?: unknown
    error?: { message: string; code?: unknown; errcode?: unknown }
  }
  worker.on('message', ({ id, ok, value, error }: Reply) => {
    const call = pending.get(id)
    if (!call) return
    pending.delete(id)
    if (ok) call.resolve(value)
    else
      call.reject(
        Object.assign(new Error(error?.message), { code: error?.code, errcode: error?.errcode }),
      )
  })
  worker.on('error', (error) => {
    for (const call of pending.values()) call.reject(error)
    pending.clear()
  })
  const call = (kind: 'exec' | 'query' | 'close', sql = '', params: readonly unknown[] = []) =>
    new Promise<unknown>((resolve, reject) => {
      const id = next++
      pending.set(id, { resolve, reject })
      worker.postMessage({ id, kind, sql, params })
    })
  const adapter: SqlAdapter = {
    async exec(sql, params = []) {
      return (await call('exec', sql, params)) as { rowsAffected: number }
    },
    async query<Row>(sql: string, params: readonly unknown[] = []): Promise<Row[]> {
      return (await call('query', sql, params)) as Row[]
    },
  }
  return {
    adapter,
    async close() {
      await call('close')
      await worker.terminate()
    },
  }
}
