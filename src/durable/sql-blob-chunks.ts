import { createHash } from 'node:crypto'
import { replaySlice } from './replay-slice'
import type { SqlAdapter } from './sql-adapter'

/**
 * UTF-16 code units in one stored chunk. A code unit encodes to at most 3 UTF-8 bytes (a
 * surrogate pair, which is never split, takes 4 bytes for 2 units), so one INSERT binds at most
 * `SQL_BLOB_CHUNK_MAX_BYTES` of blob text.
 */
export const SQL_BLOB_CHUNK_CHARS = 128 * 1024
/** The byte cap on one blob statement's text parameter. */
export const SQL_BLOB_CHUNK_MAX_BYTES = SQL_BLOB_CHUNK_CHARS * 3
/** Rows fetched by one SELECT while reading a blob back. */
const CHUNKS_PER_READ = 8
/**
 * Characters of one string handed to JavaScript while reading a chunk back. V8 allocates a
 * string over 128 KiB in its large-object space, which only a major GC reclaims. A 16 MiB
 * blob read as whole 128 Ki chunks made 60-80 MB of such garbage per read, and the major GCs
 * it forced held the event loop 90-200 ms (15 Dec). SQL `substr` counts characters, so a piece
 * never splits a surrogate pair and the pieces join to the chunk exactly, but an astral
 * character is two UTF-16 code units: 16 Ki characters is at most 32 Ki code units, 64 KiB,
 * so each piece dies young whatever the text.
 */
const READ_PIECE_CHARS = 16 * 1024
const READ_PIECES = Math.ceil(SQL_BLOB_CHUNK_CHARS / READ_PIECE_CHARS)
const READ_COLUMNS = Array.from({ length: READ_PIECES }, (_, index) =>
  index === READ_PIECES - 1
    ? `substr(data, ${index * READ_PIECE_CHARS + 1}) AS p${index}`
    : `substr(data, ${index * READ_PIECE_CHARS + 1}, ${READ_PIECE_CHARS}) AS p${index}`,
).join(', ')

/** The run record's reference to blob text stored out of line. */
export interface SqlStoredBlob {
  /** sha256 hex of the text's UTF-8 bytes. */
  readonly digest: string
  /** The text's length in UTF-16 code units. */
  readonly length: number
}

/** Validate a reference read from a committed record before it addresses any SQL. */
export function parseSqlStoredBlob(value: unknown): SqlStoredBlob {
  const stored = value as Partial<SqlStoredBlob> | null
  if (
    stored === null ||
    typeof stored !== 'object' ||
    typeof stored.digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(stored.digest) ||
    !Number.isSafeInteger(stored.length) ||
    stored.length! < 1
  ) {
    throw new Error('SQL run blob reference is invalid')
  }
  return { digest: stored.digest, length: stored.length! }
}

/**
 * Content-addressed blob text in `<prefix>_blobs`, one bounded INSERT per chunk.
 *
 * Rows are keyed by run, text digest and the chunk's starting offset, so a retried or concurrent
 * write of the same text is idempotent. A write replaces the row at each of its offsets, so the
 * last completed write leaves a whole chain even over rows another chunk size left behind, and a
 * reader follows the chain by offset. Rows are staging until a run record that names
 * the digest is published through the fenced head; a stale owner can add rows but never make them
 * reachable.
 */
export function sqlBlobChunks(db: SqlAdapter, table: string, runId: string) {
  return {
    async ensure() {
      await db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        run_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        char_start INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, digest, char_start)
      )`)
    },
    async write(parts: readonly string[], signal?: AbortSignal): Promise<SqlStoredBlob> {
      const slice = replaySlice()
      const chunks: [number, string][] = []
      const hash = createHash('sha256')
      let length = 0
      const add = (chunk: string) => {
        hash.update(chunk)
        chunks.push([length, chunk])
        length += chunk.length
      }
      // The encoder never divides a surrogate pair. Keep the same property
      // when coalescing pieces into full SQL rows.
      let text = ''
      for (const part of parts) {
        text += part
        while (text.length >= SQL_BLOB_CHUNK_CHARS) {
          let end = SQL_BLOB_CHUNK_CHARS
          const last = text.charCodeAt(end - 1)
          if (last >= 0xd800 && last <= 0xdbff) end--
          add(text.slice(0, end))
          text = text.slice(end)
          const pending = slice()
          if (pending) await pending
        }
      }
      if (text) add(text)
      const digest = hash.digest('hex')
      for (const [start, chunk] of chunks) {
        signal?.throwIfAborted()
        await db.exec(
          `INSERT INTO ${table} (run_id, digest, char_start, data) VALUES (?, ?, ?, ?)
           ON CONFLICT (run_id, digest, char_start) DO UPDATE SET data = excluded.data`,
          [runId, digest, start, chunk],
        )
        // A synchronous driver behind an async adapter never yields on its own.
        const pending = slice()
        if (pending) await pending
      }
      return { digest, length }
    },
    /** The exact stored text, checked against its committed digest and length. */
    async read(stored: SqlStoredBlob): Promise<readonly string[]> {
      const slice = replaySlice()
      const hash = createHash('sha256')
      const parts: string[] = []
      let length = 0
      while (length < stored.length) {
        const rows = await db.query<Record<string, unknown> & { char_start: number }>(
          `SELECT char_start, ${READ_COLUMNS} FROM ${table} WHERE run_id = ? AND digest = ? AND char_start >= ?
           ORDER BY char_start LIMIT ${CHUNKS_PER_READ}`,
          [runId, stored.digest, length],
        )
        const before = length
        for (const row of rows) {
          const start = Number(row.char_start)
          if (start !== length) break
          let chars = 0
          for (let index = 0; index < READ_PIECES; index++) {
            const piece = row[`p${index}`]
            if (typeof piece !== 'string' || piece.length === 0) break
            hash.update(piece)
            parts.push(piece)
            chars += piece.length
          }
          if (chars === 0) break
          length += chars
          const pending = slice()
          if (pending) await pending
        }
        if (length === before || length > stored.length) {
          throw new Error(`SQL run '${runId}' is missing stored blob text for ${stored.digest}`)
        }
      }
      if (hash.digest('hex') !== stored.digest) {
        throw new Error(`SQL run '${runId}' has a corrupt stored blob ${stored.digest}`)
      }
      return parts
    },
  }
}

export type SqlBlobChunks = ReturnType<typeof sqlBlobChunks>
