import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDerivationLedger } from '../../../src/durable/derive'
import {
  createPostgresDerivationStore,
  createSqliteDerivationStore,
} from '../../../src/durable/derive-store'
import { createPrivateCasArtifactPort } from '../../../src/runtime/private-cas'
import { openPostgres } from './postgres-adapter'
import { openSql } from './sql-adapter'

/**
 * One process deriving the contention key. It reports when its transform starts, holds it until
 * the parent says `finish`, and reports the outcome. On `pause` it stops itself with SIGSTOP until
 * the parent sends SIGCONT: from the event loop, between statements, so a SQLite child never
 * stops holding the database's write lock, which would block its successor's writes instead of
 * its lease.
 */
const [backend, location, prefix, shared, label] = process.argv.slice(2)
if (!backend || !location || !prefix || !shared || !label) throw new Error('missing arguments')

const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const CONTENTION_REQUEST = {
  transform: { id: 'contended', codeDigest: digest('contended v1'), kind: 'code' as const },
  inputs: [{ name: 'source', digest: digest('contended source') }],
}

const connection =
  backend === 'postgres'
    ? await openPostgres(location)
    : (() => {
        const { database, adapter } = openSql(location)
        return { adapter, listen: undefined, close: async () => database.close() }
      })()
const store =
  backend === 'postgres'
    ? await createPostgresDerivationStore(connection.adapter, {
        tablePrefix: prefix,
        ...(connection.listen === undefined ? {} : { listen: connection.listen }),
      })
    : await createSqliteDerivationStore(connection.adapter, { tablePrefix: prefix })
const ledger = openDerivationLedger({
  store,
  objects: createPrivateCasArtifactPort(join(shared, 'cas'), 'derive'),
  leaseMs: 2_000,
  heartbeatMs: 250,
  pollMs: 50,
})
const finish = new Promise<void>((resolve) =>
  process.on('message', (message) => {
    if (message === 'finish') resolve()
    if (message === 'pause') process.kill(process.pid, 'SIGSTOP')
  }),
)
const outcome = await ledger.derive(CONTENTION_REQUEST, async ({ fence, putObject }) => {
  appendFileSync(join(shared, 'computations.log'), `${label} ${fence}\n`)
  await putObject('blob', new TextEncoder().encode(`computed by ${label}`))
  process.send!({ type: 'running', label, fence })
  await finish
  return { result: { by: label, fence } }
})
process.send!({
  type: 'outcome',
  label,
  outcome:
    outcome.status === 'done'
      ? {
          status: outcome.status,
          hit: outcome.hit,
          result: outcome.result,
          fencedAttempts: outcome.fencedAttempts,
          outputs: outcome.outputs,
        }
      : { status: outcome.status },
})
await ledger.close()
await connection.close()
process.disconnect?.()
