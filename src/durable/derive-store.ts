import { DerivationValidationError } from './derive'
import type { SqlAdapter } from './sql-adapter'

/** Who may read a derivation's inputs: a transform that reads an input to USE it, to EXCLUDE what
 *  it names (a split reads held-out groups to keep them out), or to OBSERVE the world. */
export type DerivationInputRole = 'uses' | 'excludes' | 'observes'

/** One declared input edge: the input's name within the transform, its content digest and role,
 *  and the derivation that produced it when the claimant named one. */
export interface DerivationEdge {
  readonly key: string
  readonly name: string
  readonly digest: string
  readonly role: DerivationInputRole
  readonly producer?: string
}

/** One published output: the inline result (`name: 'result'`) or a bulk object in the object
 *  store, named by the transform. `ref` is the object store's locator, as JSON. */
export interface DerivationOutputRow {
  readonly key: string
  readonly name: string
  readonly digest: string
  readonly byteLength?: number
  readonly ref?: unknown
}

/** `running` is held by one fenced owner; `done` and `failed` are terminal and replayed; `open`
 *  was released (a transient or budget failure, or an abandoned claim) and is claimable again. */
export type DerivationState = 'running' | 'done' | 'failed' | 'open'

/** A derivation row exactly as stored. JSON columns are parsed. */
export interface StoredDerivation {
  readonly key: string
  readonly transformId: string
  readonly transformKind: string
  readonly codeDigest: string
  readonly modelId?: string
  readonly state: DerivationState
  readonly owner: string
  readonly fence: number
  readonly pulse: number
  readonly leaseMs: number
  readonly attempts: number
  /** The last failure: sticky when `state` is `failed`, informational when `open`. */
  readonly failure?: unknown
  readonly result?: unknown
  readonly resultDigest?: string
  readonly record?: unknown
  readonly createdAt: string
  readonly updatedAt: string
}

/** The fields a claim writes when it creates a derivation row. */
export interface DerivationClaimRow {
  readonly key: string
  readonly transformId: string
  readonly transformKind: string
  readonly codeDigest: string
  readonly modelId?: string
  readonly owner: string
  readonly leaseMs: number
  readonly at: string
  readonly inputs: ReadonlyArray<Omit<DerivationEdge, 'key'>>
}

/** A fenced write: it changes the row only while `owner` still holds `fence` and the row runs. */
export interface DerivationFencedWrite {
  readonly key: string
  readonly fence: number
  readonly owner: string
  readonly at: string
}

/** Options for a lineage closure. `roles` limits which input edges the walk follows. */
export interface DerivationClosureOptions {
  readonly roles?: ReadonlyArray<DerivationInputRole>
}

/**
 * Where a derivation ledger keeps its rows. Every write that changes a running row is a
 * compare-and-set on `(key, fence, owner)`, so a holder that lost its lease cannot publish, fail
 * or release a key another holder now owns. Outputs are staged under the writer's fence and are
 * visible only once the row is `done` under that same fence.
 *
 * `createSqliteDerivationStore` and `createPostgresDerivationStore` implement it over the
 * deployment's own `SqlAdapter`. A host whose own rows must appear together with a derivation
 * tags them with the derivation key and fence and reads them joined to a `done` row of that fence,
 * the rule this store applies to its own outputs.
 */
export interface DerivationStore {
  /** The row for `key`, or undefined. */
  read(key: string): Promise<StoredDerivation | undefined>
  /** Insert the input edges and a `running` row at fence 1 owned by `row.owner`. Returns the
   *  fence when this call created the row, or the row that already exists. */
  claim(
    row: DerivationClaimRow,
  ): Promise<
    | { readonly claimed: true; readonly fence: number }
    | { readonly claimed: false; readonly current: StoredDerivation }
  >
  /** Take over a row observed in `state` at `fence` and `pulse`: an `open` row at once, a
   *  `running` row only after its holder made no progress for its lease. The new owner holds
   *  `fence + 1`. Returns the new fence, or undefined when the row moved since it was observed. */
  takeover(input: {
    readonly key: string
    readonly owner: string
    readonly state: 'open' | 'running'
    readonly fence: number
    readonly pulse: number
    readonly leaseMs: number
    readonly at: string
  }): Promise<number | undefined>
  /** Advance the holder's progress counter, and the attempt count when `attempt` is set. False
   *  when the holder no longer owns the fence. */
  heartbeat(write: DerivationFencedWrite & { readonly attempt?: boolean }): Promise<boolean>
  /** Stage outputs under the writer's fence. Staged outputs stay invisible until `publish`. */
  stageOutputs(
    key: string,
    fence: number,
    outputs: ReadonlyArray<Omit<DerivationOutputRow, 'key'>>,
  ): Promise<void>
  /** Make the result and the outputs staged under `fence` visible: `running` to `done`. */
  publish(
    write: DerivationFencedWrite & {
      readonly result: unknown
      readonly resultDigest: string
      readonly record: unknown
    },
  ): Promise<boolean>
  /** Move a `failed` row to `open`, keeping its failure as information. False when the row is not
   *  `failed`. */
  reopen(input: { readonly key: string; readonly at: string }): Promise<boolean>
  /** End the holder's claim: `failed` keeps the failure sticky; `open` releases the key. */
  settle(
    write: DerivationFencedWrite & {
      readonly state: 'failed' | 'open'
      readonly failure?: unknown
    },
  ): Promise<boolean>
  /** What `key` read: its input edges, once its row exists. */
  inputs(key: string): Promise<DerivationEdge[]>
  /** Which derivations read `digest`, optionally only through some roles. */
  readers(digest: string, options?: DerivationClosureOptions): Promise<DerivationEdge[]>
  /** The visible outputs of a `done` derivation, the inline result included. */
  outputs(key: string): Promise<DerivationOutputRow[]>
  /** Which `done` derivations published `digest`. */
  producers(digest: string): Promise<string[]>
  /** Every derivation that read `digest` or, transitively, an output of one that did. An edge that
   *  names its producer is followed only from that producer's outputs; one that names none is
   *  followed from any derivation that published its digest. */
  descendants(digest: string, options?: DerivationClosureOptions): Promise<string[]>
  /** Every `done` derivation whose output `key` read, transitively, by the same edge rule. */
  ancestors(key: string, options?: DerivationClosureOptions): Promise<string[]>
  /** Wake waiters on `key` in every process. A store without cross-process notification omits
   *  this, and waiters poll. */
  notify?(key: string): Promise<void>
  /** Receive `notify` calls from every process. Returns the unsubscribe. */
  subscribe?(listener: (key: string) => void): Promise<() => Promise<void>>
}

/** A dedicated Postgres connection's LISTEN: call `onPayload` for each NOTIFY on `channel`.
 *  Returns the UNLISTEN. Pooled connections cannot hold a LISTEN; the host passes its own. */
export type PostgresListen = (
  channel: string,
  onPayload: (payload: string) => void,
) => Promise<() => Promise<void>>

export interface SqlDerivationStoreOptions {
  /** Table name prefix; the store owns `<prefix>_derivations`, `_derivation_inputs` and
   *  `_derivation_outputs`. Default `agent_derive`. */
  readonly tablePrefix?: string
}

export interface PostgresDerivationStoreOptions extends SqlDerivationStoreOptions {
  /** Wakes waiters in other processes the moment a key publishes, fails or is released. Without
   *  it, waiters poll. */
  readonly listen?: PostgresListen
}

/** A derivation store in SQLite over the caller's adapter (`node:sqlite`, libSQL, D1). Waiters in
 *  other processes poll; waiters in this process are woken by the ledger. */
export function createSqliteDerivationStore(
  db: SqlAdapter,
  options: SqlDerivationStoreOptions = {},
): Promise<DerivationStore> {
  return openSqlDerivationStore(db, options, undefined)
}

/**
 * A derivation store in Postgres over the caller's adapter. The adapter takes `?` placeholders
 * like every Runtime `SqlAdapter`; the host maps them to its driver's form. Every publish, failure
 * and release sends `NOTIFY <prefix>_derived` with the key, which `listen` delivers to waiters.
 */
export function createPostgresDerivationStore(
  db: SqlAdapter,
  options: PostgresDerivationStoreOptions = {},
): Promise<DerivationStore> {
  return openSqlDerivationStore(db, options, { listen: options.listen })
}

interface DerivationRow {
  key: string
  transform_id: string
  transform_kind: string
  code_digest: string
  model_id: string | null
  state: string
  owner: string
  fence: number | string
  pulse: number | string
  lease_ms: number | string
  attempts: number | string
  failure: string | null
  result: string | null
  result_digest: string | null
  record: string | null
  created_at: string
  updated_at: string
}

const STATES: ReadonlySet<string> = new Set(['running', 'done', 'failed', 'open'])
const ROLES: ReadonlySet<string> = new Set(['uses', 'excludes', 'observes'])

async function openSqlDerivationStore(
  db: SqlAdapter,
  options: SqlDerivationStoreOptions,
  postgres: { readonly listen: PostgresListen | undefined } | undefined,
): Promise<DerivationStore> {
  const prefix = options.tablePrefix ?? 'agent_derive'
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(prefix))
    throw new DerivationValidationError(
      'derivation store tablePrefix must be a SQL identifier of at most 40 characters',
    )
  const derivations = `${prefix}_derivations`
  const inputs = `${prefix}_derivation_inputs`
  const outputs = `${prefix}_derivation_outputs`
  const channel = `${prefix}_derived`
  // Postgres refuses one of two sessions that create the same table at once (a unique violation
  // on its catalog) despite IF NOT EXISTS; the retry finds the table the other session made.
  const ddl = (sql: string) => db.exec(sql).catch(() => db.exec(sql))
  await ddl(`CREATE TABLE IF NOT EXISTS ${derivations} (
    key TEXT PRIMARY KEY,
    transform_id TEXT NOT NULL,
    transform_kind TEXT NOT NULL,
    code_digest TEXT NOT NULL,
    model_id TEXT,
    state TEXT NOT NULL,
    owner TEXT NOT NULL,
    fence BIGINT NOT NULL,
    pulse BIGINT NOT NULL,
    lease_ms BIGINT NOT NULL,
    attempts BIGINT NOT NULL,
    failure TEXT,
    result TEXT,
    result_digest TEXT,
    record TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  await ddl(`CREATE TABLE IF NOT EXISTS ${inputs} (
    key TEXT NOT NULL,
    name TEXT NOT NULL,
    digest TEXT NOT NULL,
    role TEXT NOT NULL,
    producer TEXT,
    PRIMARY KEY (key, name)
  )`)
  // An input table created before edges named their producer lacks the column. The probe and
  // the ALTER are plain SQL on both dialects; a concurrent opener may add the column first.
  const hasProducer = async () => {
    try {
      await db.query(`SELECT producer FROM ${inputs} WHERE 1 = 0`)
      return true
    } catch {
      return false
    }
  }
  if (!(await hasProducer())) {
    try {
      await db.exec(`ALTER TABLE ${inputs} ADD COLUMN producer TEXT`)
    } catch (error) {
      if (!(await hasProducer())) throw error
    }
  }
  await ddl(`CREATE INDEX IF NOT EXISTS ${inputs}_digest ON ${inputs} (digest)`)
  await ddl(`CREATE TABLE IF NOT EXISTS ${outputs} (
    key TEXT NOT NULL,
    fence BIGINT NOT NULL,
    name TEXT NOT NULL,
    digest TEXT NOT NULL,
    byte_length BIGINT,
    ref TEXT,
    PRIMARY KEY (key, fence, name)
  )`)
  await ddl(`CREATE INDEX IF NOT EXISTS ${outputs}_digest ON ${outputs} (digest)`)

  const read = async (key: string): Promise<StoredDerivation | undefined> => {
    const [row] = await db.query<DerivationRow>(`SELECT * FROM ${derivations} WHERE key = ?`, [key])
    return row === undefined ? undefined : parseRow(row)
  }
  const notify = postgres
    ? async (key: string) => {
        await db.query('SELECT pg_notify(?, ?)', [channel, key])
      }
    : undefined
  // A notification only shortens a wait: every waiter also polls. A failed one after a committed
  // write must not report the write as failed.
  const wakeOthers = async (key: string) => {
    await notify?.(key).catch(() => undefined)
  }
  // An input edge the walk may follow from outputs published by `producer` (NULL: any producer).
  const follows = (edge: string, producer: string) =>
    `(${producer} IS NULL OR ${edge}.producer IS NULL OR ${edge}.producer = ${producer})`
  // Visible outputs: staged under the fence that published the row.
  const visible = `SELECT o.key, o.name, o.digest, o.byte_length, o.ref FROM ${outputs} o
    JOIN ${derivations} d ON d.key = o.key AND d.fence = o.fence AND d.state = 'done'`
  const roleFilter = (roles: ReadonlyArray<DerivationInputRole> | undefined, column: string) => {
    if (roles === undefined) return { sql: '', params: [] as string[] }
    for (const role of roles)
      if (!ROLES.has(role))
        throw new DerivationValidationError(`unknown derivation input role ${role}`)
    if (roles.length === 0) return { sql: ' AND 1 = 0', params: [] as string[] }
    return { sql: ` AND ${column} IN (${roles.map(() => '?').join(', ')})`, params: [...roles] }
  }
  const fenced = 'WHERE key = ? AND fence = ? AND owner = ? AND state = ?'
  const fencedParams = (write: DerivationFencedWrite) => [
    write.key,
    write.fence,
    write.owner,
    'running',
  ]

  const store: DerivationStore = {
    read,
    async claim(row) {
      if (row.inputs.length > 0) {
        await db.exec(
          `INSERT INTO ${inputs} (key, name, digest, role, producer) VALUES ${row.inputs
            .map(() => '(?, ?, ?, ?, ?)')
            .join(', ')} ON CONFLICT (key, name) DO NOTHING`,
          row.inputs.flatMap((input) => [
            row.key,
            input.name,
            input.digest,
            input.role,
            input.producer ?? null,
          ]),
        )
      }
      let created = false
      try {
        const result = await db.exec(
          `INSERT INTO ${derivations} (key, transform_id, transform_kind, code_digest, model_id,
             state, owner, fence, pulse, lease_ms, attempts, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'running', ?, 1, 0, ?, 0, ?, ?) ON CONFLICT (key) DO NOTHING`,
          [
            row.key,
            row.transformId,
            row.transformKind,
            row.codeDigest,
            row.modelId ?? null,
            row.owner,
            row.leaseMs,
            row.at,
            row.at,
          ],
        )
        created = result.rowsAffected === 1
      } catch (error) {
        // A lost acknowledgement is read back: the owner names exactly one claimant.
        const current = await read(row.key).catch(() => undefined)
        if (current?.owner !== row.owner || current.fence !== 1) throw error
        created = true
      }
      if (created) return { claimed: true, fence: 1 }
      const current = await read(row.key)
      if (current === undefined) throw new Error(`derivation ${row.key} vanished during its claim`)
      if (current.owner === row.owner && current.fence === 1 && current.state === 'running')
        return { claimed: true, fence: 1 }
      return { claimed: false, current }
    },
    async takeover(input) {
      let moved = false
      try {
        const result = await db.exec(
          `UPDATE ${derivations} SET owner = ?, fence = fence + 1, pulse = pulse + 1,
             state = 'running', lease_ms = ?, updated_at = ?
           WHERE key = ? AND state = ? AND fence = ? AND pulse = ?`,
          [input.owner, input.leaseMs, input.at, input.key, input.state, input.fence, input.pulse],
        )
        moved = result.rowsAffected === 1
      } catch (error) {
        const current = await read(input.key).catch(() => undefined)
        if (current?.owner !== input.owner || current.fence !== input.fence + 1) throw error
        moved = true
      }
      return moved ? input.fence + 1 : undefined
    },
    async heartbeat(write) {
      const result = await db.exec(
        `UPDATE ${derivations} SET pulse = pulse + 1, updated_at = ?${
          write.attempt ? ', attempts = attempts + 1' : ''
        } ${fenced}`,
        [write.at, ...fencedParams(write)],
      )
      return result.rowsAffected === 1
    },
    async stageOutputs(key, fence, rows) {
      if (rows.length === 0) return
      await db.exec(
        `INSERT INTO ${outputs} (key, fence, name, digest, byte_length, ref) VALUES ${rows
          .map(() => '(?, ?, ?, ?, ?, ?)')
          .join(', ')} ON CONFLICT (key, fence, name) DO NOTHING`,
        rows.flatMap((row) => [
          key,
          fence,
          row.name,
          row.digest,
          row.byteLength ?? null,
          row.ref === undefined ? null : JSON.stringify(row.ref),
        ]),
      )
    },
    async publish(write) {
      let published = false
      try {
        const result = await db.exec(
          `UPDATE ${derivations} SET state = 'done', result = ?, result_digest = ?, record = ?,
             failure = NULL, pulse = pulse + 1, updated_at = ? ${fenced}`,
          [
            JSON.stringify(write.result),
            write.resultDigest,
            JSON.stringify(write.record),
            write.at,
            ...fencedParams(write),
          ],
        )
        published = result.rowsAffected === 1
      } catch (error) {
        // The committed row under this exact fence and owner is the receipt of a lost reply.
        const current = await read(write.key).catch(() => undefined)
        if (
          current?.state !== 'done' ||
          current.fence !== write.fence ||
          current.owner !== write.owner
        )
          throw error
        published = true
      }
      if (published) await wakeOthers(write.key)
      return published
    },
    async settle(write) {
      let settled = false
      try {
        const result = await db.exec(
          `UPDATE ${derivations} SET state = ?, failure = ?, pulse = pulse + 1, updated_at = ? ${fenced}`,
          [
            write.state,
            write.failure === undefined ? null : JSON.stringify(write.failure),
            write.at,
            ...fencedParams(write),
          ],
        )
        settled = result.rowsAffected === 1
      } catch (error) {
        const current = await read(write.key).catch(() => undefined)
        if (
          current?.state !== write.state ||
          current.fence !== write.fence ||
          current.owner !== write.owner
        )
          throw error
        settled = true
      }
      if (settled) await wakeOthers(write.key)
      return settled
    },
    async reopen(input) {
      const result = await db.exec(
        `UPDATE ${derivations} SET state = 'open', pulse = pulse + 1, updated_at = ?
         WHERE key = ? AND state = 'failed'`,
        [input.at, input.key],
      )
      const reopened = result.rowsAffected === 1
      if (reopened) await wakeOthers(input.key)
      return reopened
    },
    // Edges are written before their row, in a separate statement: an edge whose claim never
    // created a row names no derivation, so lineage reads edges joined to rows.
    async inputs(key) {
      const rows = await db.query<EdgeRow>(
        `SELECT i.key, i.name, i.digest, i.role, i.producer FROM ${inputs} i
         JOIN ${derivations} d ON d.key = i.key WHERE i.key = ? ORDER BY i.name`,
        [key],
      )
      return rows.map(parseEdge)
    },
    async readers(digest, closure) {
      const filter = roleFilter(closure?.roles, 'i.role')
      const rows = await db.query<EdgeRow>(
        `SELECT i.key, i.name, i.digest, i.role, i.producer FROM ${inputs} i
         JOIN ${derivations} d ON d.key = i.key
         WHERE i.digest = ?${filter.sql} ORDER BY i.key, i.name`,
        [digest, ...filter.params],
      )
      return rows.map(parseEdge)
    },
    async outputs(key) {
      const rows = await db.query<OutputRow>(`${visible} WHERE o.key = ? ORDER BY o.name`, [key])
      return rows.map(parseOutput)
    },
    async producers(digest) {
      const rows = await db.query<{ key: string }>(
        `SELECT DISTINCT o.key FROM ${outputs} o
         JOIN ${derivations} d ON d.key = o.key AND d.fence = o.fence AND d.state = 'done'
         WHERE o.digest = ? ORDER BY o.key`,
        [digest],
      )
      return rows.map((row) => row.key)
    },
    async descendants(digest, closure) {
      const filter = roleFilter(closure?.roles, 'i.role')
      // Outputs reachable from `digest`, each with the derivation that published it: read by a
      // derivation through an edge it follows, then published by that derivation.
      const rows = await db.query<{ key: string }>(
        `WITH RECURSIVE reach(digest, producer) AS (
           SELECT CAST(? AS TEXT), CAST(NULL AS TEXT)
           UNION
           SELECT o.digest, o.key FROM reach r
             JOIN ${inputs} i ON i.digest = r.digest AND ${follows('i', 'r.producer')}${filter.sql}
             JOIN ${derivations} d ON d.key = i.key AND d.state = 'done'
             JOIN ${outputs} o ON o.key = d.key AND o.fence = d.fence
         )
         SELECT DISTINCT i.key FROM reach r
           JOIN ${inputs} i ON i.digest = r.digest AND ${follows('i', 'r.producer')}${filter.sql}
           JOIN ${derivations} d ON d.key = i.key
         ORDER BY i.key`,
        [digest, ...filter.params, ...filter.params],
      )
      return rows.map((row) => row.key)
    },
    async ancestors(key, closure) {
      const filter = roleFilter(closure?.roles, 'i.role')
      // Derivations whose visible output a derivation in the walk read.
      const rows = await db.query<{ key: string }>(
        `WITH RECURSIVE walk(key) AS (
           SELECT CAST(? AS TEXT)
           UNION
           SELECT o.key FROM walk w
             JOIN ${inputs} i ON i.key = w.key${filter.sql}
             JOIN ${outputs} o ON o.digest = i.digest AND ${follows('i', 'o.key')}
             JOIN ${derivations} d ON d.key = o.key AND d.fence = o.fence AND d.state = 'done'
         )
         SELECT key FROM walk WHERE key <> ? ORDER BY key`,
        [key, ...filter.params, key],
      )
      return rows.map((row) => row.key)
    },
  }
  if (notify === undefined) return store
  const listen = postgres?.listen
  return {
    ...store,
    notify,
    ...(listen === undefined
      ? {}
      : { subscribe: (listener: (key: string) => void) => listen(channel, listener) }),
  }
}

interface OutputRow {
  key: string
  name: string
  digest: string
  byte_length: number | string | null
  ref: string | null
}

function count(value: number | string, column: string, key: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw new Error(`derivation ${key} has an invalid ${column}`)
  return parsed
}

function parseRow(row: DerivationRow): StoredDerivation {
  if (!STATES.has(row.state)) throw new Error(`derivation ${row.key} has an invalid state`)
  return {
    key: row.key,
    transformId: row.transform_id,
    transformKind: row.transform_kind,
    codeDigest: row.code_digest,
    ...(row.model_id === null ? {} : { modelId: row.model_id }),
    state: row.state as DerivationState,
    owner: row.owner,
    fence: count(row.fence, 'fence', row.key),
    pulse: count(row.pulse, 'pulse', row.key),
    leaseMs: count(row.lease_ms, 'lease', row.key),
    attempts: count(row.attempts, 'attempt count', row.key),
    ...(row.failure === null ? {} : { failure: JSON.parse(row.failure) }),
    ...(row.result === null ? {} : { result: JSON.parse(row.result) }),
    ...(row.result_digest === null ? {} : { resultDigest: row.result_digest }),
    ...(row.record === null ? {} : { record: JSON.parse(row.record) }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

interface EdgeRow {
  key: string
  name: string
  digest: string
  role: string
  producer: string | null
}

function parseEdge(row: EdgeRow): DerivationEdge {
  if (!ROLES.has(row.role)) throw new Error(`derivation ${row.key} has an invalid input role`)
  return {
    key: row.key,
    name: row.name,
    digest: row.digest,
    role: row.role as DerivationInputRole,
    ...(row.producer === null ? {} : { producer: row.producer }),
  }
}

function parseOutput(row: OutputRow): DerivationOutputRow {
  return {
    key: row.key,
    name: row.name,
    digest: row.digest,
    ...(row.byte_length === null ? {} : { byteLength: Number(row.byte_length) }),
    ...(row.ref === null ? {} : { ref: JSON.parse(row.ref) }),
  }
}
