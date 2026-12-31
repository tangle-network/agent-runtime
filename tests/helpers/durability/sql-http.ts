import { createServer, type IncomingMessage } from 'node:http'
import type { SqlAdapter } from '../../../src/durable/sql-adapter'
import type { SpawnEvent } from '../../../src/runtime'
import { openSql } from './sql-adapter'

interface SqlCall {
  readonly sql: string
  readonly params: readonly unknown[]
}

/**
 * Called before and after each row group becomes the run's history, with a name for each row in it:
 * `lead:execution-admitted-intent`, `hull:settled`, `coordination:submission`, `blob`.
 * Answers false when the process that asked is dead: `before` then applies nothing, and neither
 * side sends a reply.
 */
type SqlCheckpoint = (when: 'before' | 'after', rows: readonly string[], host: string) => boolean

const PUBLISH = / SET head = \?/

/** The run's SQL store as two HTTP calls, `/exec` and `/query`, over one SQLite file. */
export async function serveSql(path: string, checkpoint: SqlCheckpoint) {
  const { database, adapter } = openSql(path)
  const labels = new Map<string, string>()
  const staged = new Map<unknown, readonly string[]>()
  /** Every row that became the run's history, in order. */
  const published: string[] = []
  /** Statements that changed the run's ownership or history, by the process that sent them. */
  const changes = new Map<string, number>()
  const traffic = { calls: 0, bytes: 0 }
  const rowsOf = (payload: string): readonly string[] => {
    const entry = JSON.parse(payload) as {
      kind: string
      events?: SpawnEvent[]
      record?: { event: { type: string } }
    }
    if (entry.kind === 'coordination') return [`coordination:${entry.record!.event.type}`]
    if (entry.kind !== 'events') return [entry.kind === 'blobs' ? 'blob' : entry.kind]
    return entry.events!.map((event) => {
      if (event.kind === 'spawned')
        labels.set(event.id, event.parent === undefined ? 'lead' : event.label)
      const kind =
        event.kind === 'execution-admitted' ? `${event.kind}-${event.admission.phase}` : event.kind
      return 'id' in event ? `${labels.get(event.id) ?? event.id}:${kind}` : kind
    })
  }
  const answer = async (request: IncomingMessage): Promise<unknown> => {
    const host = String(request.headers['x-fixture-host'] ?? '')
    let text = ''
    for await (const chunk of request.setEncoding('utf8')) text += chunk
    traffic.calls += 1
    traffic.bytes += Buffer.byteLength(text)
    const { sql, params } = JSON.parse(text) as SqlCall
    if (request.url === '/query') return adapter.query(sql, params)
    if (sql.startsWith('INSERT INTO agent_run_records'))
      staged.set(params[1], rowsOf(params.at(-1) as string))
    const rows = PUBLISH.test(sql) ? (staged.get(params[0]) ?? []) : []
    if (rows.length > 0 && !checkpoint('before', rows, host)) return undefined
    const result = await adapter.exec(sql, params)
    if (result.rowsAffected > 0 && sql.startsWith('UPDATE agent_run_heads'))
      changes.set(host, (changes.get(host) ?? 0) + 1)
    if (rows.length > 0 && result.rowsAffected > 0) {
      published.push(...rows)
      if (!checkpoint('after', rows, host)) return undefined
    }
    return result
  }
  const server = createServer((request, response) => {
    answer(request).then(
      (value) => {
        if (value === undefined) request.destroy()
        else response.end(JSON.stringify(value))
      },
      (error) => response.writeHead(500).end(String(error)),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('the SQL service did not bind')
  return {
    url: `http://127.0.0.1:${address.port}`,
    published,
    traffic,
    changedBy: (host: string) => changes.get(host) ?? 0,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
      database.close()
    },
  }
}

/** The other end of {@link serveSql}, in the process that hosts the run. */
export function httpSqlAdapter(url: string, host: string): SqlAdapter {
  const call = async <T>(path: string, sql: string, params: readonly unknown[] = []) => {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'x-fixture-host': host },
      body: JSON.stringify({ sql, params }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`SQL service: ${text}`)
    return JSON.parse(text) as T
  }
  return {
    exec: (sql, params) => call<{ rowsAffected: number }>('/exec', sql, params),
    query: <TRow>(sql: string, params?: readonly unknown[]) =>
      call<TRow[]>('/query', sql, params),
  }
}
