import type { PostgresListen } from '../../../src/durable/derive-store'
import type { SqlAdapter } from '../../../src/durable/sql-adapter'

/** The Postgres the derivation tests run against; the gate starts one in a container. */
export const POSTGRES_URL = process.env.DERIVE_POSTGRES_URL

interface PgClient {
  connect(): Promise<void>
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>
  on(
    event: 'notification',
    listener: (message: { channel: string; payload?: string }) => void,
  ): void
  on(event: 'error', listener: (error: Error) => void): void
  end(): Promise<void>
}
interface PgDriver {
  Pool: new (options: { connectionString: string; max: number }) => Omit<PgClient, 'connect'>
  Client: new (options: { connectionString: string }) => PgClient
}

/** `pg` is not a dependency: only a run with DERIVE_POSTGRES_URL loads it, so the SQLite cases run without it. */
async function loadPg(): Promise<PgDriver> {
  const name = 'pg'
  const loaded = (await import(/* @vite-ignore */ name)) as { default?: PgDriver } & PgDriver
  return loaded.default ?? loaded
}

/** Map Runtime's `?` placeholders to Postgres `$n`. The ledger's SQL has no `?` in literals. */
function numbered(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

/** A real pooled Postgres adapter plus a dedicated LISTEN connection. */
export async function openPostgres(url: string) {
  const pg = await loadPg()
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  // An idle client the server drops surfaces here; the next query opens another.
  pool.on('error', () => undefined)
  const listeners: PgClient[] = []
  const adapter: SqlAdapter = {
    async exec(sql, params = []) {
      const result = await pool.query(numbered(sql), params as unknown[])
      return { rowsAffected: result.rowCount ?? 0 }
    },
    async query<Row>(sql: string, params: readonly unknown[] = []): Promise<Row[]> {
      const result = await pool.query(numbered(sql), params as unknown[])
      return result.rows as Row[]
    },
  }
  const listen: PostgresListen = async (channel, onPayload) => {
    const client = new pg.Client({ connectionString: url })
    // A dropped LISTEN connection leaves waiters on their poll; it must not crash the process.
    client.on('error', () => undefined)
    await client.connect()
    listeners.push(client)
    client.on('notification', (message) => {
      if (message.channel === channel && message.payload !== undefined) onPayload(message.payload)
    })
    await client.query(`LISTEN "${channel}"`)
    return async () => {
      await client.query(`UNLISTEN "${channel}"`).catch(() => undefined)
      await client.end().catch(() => undefined)
    }
  }
  return {
    adapter,
    listen,
    async close() {
      await Promise.all(listeners.map((client) => client.end().catch(() => undefined)))
      await pool.end()
    },
  }
}
