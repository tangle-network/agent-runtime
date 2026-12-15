import { replaySlice } from './replay-slice'
import type { SqlStoredBlob } from './sql-blob-chunks'

export type SqlBlobEntry = { kind: 'blobs'; ref: string; value: unknown }

/** Reads copy verified JSON. Only containers marked by content verification need slices.
 * Object spread defines prototype-named fields as ordinary own properties. */
export async function copyParsedSqlBlob(value: unknown, large: WeakSet<object>): Promise<unknown> {
  const slice = replaySlice()
  function copySmall(item: unknown): unknown {
    if (item === null || typeof item !== 'object') return item
    if (Array.isArray(item)) return item.map(copySmall)
    const copy: Record<string, unknown> = { ...item }
    for (const key of Object.keys(copy)) {
      const child = copy[key]
      if (child !== null && typeof child === 'object') copy[key] = copySmall(child)
    }
    return copy
  }
  async function copyLarge(item: unknown): Promise<unknown> {
    if (item === null || typeof item !== 'object' || !large.has(item)) return copySmall(item)
    const array = Array.isArray(item)
    const copy = (array ? item.slice() : { ...item }) as Record<string, unknown>
    const keys = array ? undefined : Object.keys(copy)
    const length = array ? item.length : keys!.length
    for (let index = 0; index < length; index++) {
      const key = keys?.[index] ?? index
      const pending = slice()
      if (pending) await pending
      const child = copy[key]
      copy[key] = large.has(child as object) ? await copyLarge(child) : copySmall(child)
    }
    return copy
  }
  return copyLarge(value)
}

/** The record of a blob whose text lives out of line in the run's blob table. */
export type SqlStoredBlobEntry = { kind: 'blobs'; ref: string; stored: SqlStoredBlob }

/** Blob text longer than this is stored out of line; a committed inline record longer than this
 * is kept as text through load and parsed only when a reader asks for its blob. */
export const SQL_INLINE_BLOB_CHARS = 64 * 1024

/** The JSON text of a committed inline blob's value, parsed on read rather than on load. */
export class DeferredSqlBlobText {
  constructor(readonly text: string) {}
}

// A record with fields after `value` does not match the slice below; it fails when read. No
// writer produced one. The exact envelope both inline writers produced: the context's own put and JSON.stringify of
// `{ kind, ref, value }`. Content addresses are always `sha256:` and 64 hex digits.
const INLINE_ENVELOPE = /^\{"kind":"blobs","ref":"(sha256:[0-9a-f]{64})","value":/

/**
 * Decode one committed SQL run record. A large inline blob record keeps its value as text, so
 * load and projection never parse a whole transcript in one turn; everything else is JSON.
 */
export function decodeSqlRunRecord<Payload>(text: string): Payload {
  if (text.length > SQL_INLINE_BLOB_CHARS && text.endsWith('}')) {
    const envelope = INLINE_ENVELOPE.exec(text.slice(0, 128))
    if (envelope) {
      return {
        kind: 'blobs',
        ref: envelope[1]!,
        value: new DeferredSqlBlobText(text.slice(envelope[0].length, -1)),
      } as Payload
    }
  }
  return JSON.parse(text) as Payload
}
