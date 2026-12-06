import pg from 'pg'
import type { SqlAdapter } from '../../../src/durable/sql-adapter'
import type { PostgresListen } from '../../../src/durable/derive-store'

/** The Postgres the derivation tests run against; the gate starts one in a container. */
export const POSTGRES_URL = process.env.DERIVE_POSTGRES_URL

/** Map Runtime's `?` placeholders to Postgres `$n`. The ledger's SQL has no `?` in literals. */
function numbered(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

/** A real pooled Postgres adapter plus a dedicated LISTEN connection. */
export function openPostgres(url: string) {
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  // An idle client the server drops surfaces here; the next query opens another.
  pool.on('error', () => undefined)
  const listeners: pg.Client[] = []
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
