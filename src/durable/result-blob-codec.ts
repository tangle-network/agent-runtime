import { type CanonicalTraversal, contentAddress, contentAddressInSlices } from './content-address'
import { stringifyStringPieces } from './json-in-slices'
import { replaySlice } from './replay-slice'
import { isStoredList, storedListTexts } from './stored-list'

/** Check both the private input and the value that will survive durable serialization.
 * `largeSnapshots` receives the large containers of the returned snapshot. */
export async function encodeDetachedResultBlob(
  outRef: string,
  detached: unknown,
  { largeSnapshots, refuseSharedMemory }: EncodeOptions = {},
) {
  const large = new WeakSet<object>()
  await assertContentAddress(outRef, detached, { large, refuseSharedMemory })
  // Retain each piece once, even for deeply nested transcripts. Only a consumer
  // that needs one string should pay to flatten the whole document.
  const parts: string[] = []
  const snapshot = await encodeInPieces(
    detached,
    large,
    (piece) => {
      parts.push(piece)
    },
    true,
  )
  await assertContentAddress(outRef, snapshot, { large: largeSnapshots })
  return { parts, snapshot }
}

/** Hand a private value's JSON text to `write` in bounded pieces, holding neither the text nor a
 * parsed copy: a finished turn's text can be longer than any one string, and larger than the heap
 * has room for beside the turn itself. Each piece is checked to read back as the value it encodes,
 * so the pieces together read back as the value `outRef` names. */
export async function writeDetachedResultBlob(
  outRef: string,
  detached: unknown,
  write: (piece: string) => Promise<void> | undefined,
): Promise<void> {
  const large = new WeakSet<object>()
  await assertContentAddress(outRef, detached, { large })
  await encodeInPieces(detached, large, write, false)
}

/** Encode `value`, splitting only the containers in `large`. Returns the value its text parses to
 * when `keep` is set; otherwise compares each parsed piece with its source and drops it. */
async function encodeInPieces(
  value: unknown,
  large: WeakSet<object>,
  write: (piece: string) => Promise<void> | undefined | void,
  keep: boolean,
): Promise<unknown> {
  const slice = replaySlice()
  let pieces = 0
  const emit = async (...texts: string[]) => {
    for (const text of texts) {
      pieces++
      const pending = write(text)
      if (pending) await pending
    }
  }
  return roundTrip(value)

  // Only split containers that exceeded a hash chunk. Let native JSON handle leaf
  // values, omission, escaping and number formatting on both sides of each round trip.
  async function roundTrip(value: unknown): Promise<unknown> {
    if (typeof value === 'string' && value.length > LONG_STRING) {
      for (const piece of stringifyStringPieces(value)) {
        await emit(piece)
        const pending = slice()
        if (pending) await pending
      }
      return value
    }
    if (isStoredList(value)) {
      // Its items are the JSON text their address was computed from.
      let separator = '['
      for (const text of storedListTexts(value)) {
        await emit(separator, text)
        separator = ','
        const pending = slice()
        if (pending) await pending
      }
      await emit(separator === '[' ? '[]' : ']')
      return value
    }
    const array = Array.isArray(value)
    if (
      !value ||
      typeof value !== 'object' ||
      !large.has(value) ||
      (!array && Object.getPrototypeOf(value) !== Object.prototype)
    ) {
      const { text, snapshot } = nativeRoundTrip(value, keep)
      await emit(text)
      return snapshot
    }
    const fields = value as Record<string, unknown>
    const keys = array ? undefined : Object.keys(fields)
    const length = array ? value.length : keys!.length
    const snapshot: Record<string, unknown> | unknown[] = array ? [] : Object.create(null)
    await emit(array ? '[' : '{')
    const first = pieces
    const separate = (item: unknown) =>
      (item !== null && typeof item === 'object' && (large.has(item) || isStoredList(item))) ||
      (typeof item === 'string' && item.length > LONG_STRING)
    for (let i = 0; i < length; ) {
      const pending = slice()
      if (pending) await pending
      const key = keys?.[i] ?? i
      const child = fields[key]
      if (separate(child)) {
        if (pieces > first) await emit(',')
        if (!array) await emit(JSON.stringify(key), ':')
        const item = await roundTrip(child)
        if (!keep) {
          // The child checked itself.
        } else if (Array.isArray(snapshot)) snapshot.push(item)
        else snapshot[key] = item
        i++
      } else {
        // Bound one native round trip by count and by string text; a non-large container's
        // canonical text is under one hash chunk.
        const start = i++
        let chars = typeof child === 'string' ? child.length : 0
        while (i < length && i - start < 128 && chars < LONG_STRING) {
          const next = fields[keys?.[i] ?? i]
          if (separate(next)) break
          if (typeof next === 'string') chars += next.length
          i++
        }
        const group = keys
          ? Object.fromEntries(keys.slice(start, i).map((k) => [k, fields[k]]))
          : (value as unknown[]).slice(start, i)
        const part = nativeRoundTrip(group, keep)
        const inner = part.text.slice(1, -1)
        if (inner) {
          if (pieces > first) await emit(',')
          await emit(inner)
        }
        if (!keep) continue
        if (Array.isArray(snapshot)) snapshot.push(...(part.snapshot as unknown[]))
        else Object.assign(snapshot, part.snapshot)
      }
    }
    if (!array) Object.setPrototypeOf(snapshot, Object.prototype)
    await emit(array ? ']' : '}')
    return snapshot
  }
}

/** Strings longer than this are escaped in pieces rather than in one native call. */
const LONG_STRING = 64 * 1024

interface EncodeOptions {
  readonly largeSnapshots?: WeakSet<object>
  readonly refuseSharedMemory?: boolean
}

function nativeRoundTrip(value: unknown, keep: boolean): { text: string; snapshot?: unknown } {
  const text = JSON.stringify(value)
  if (text === undefined) throw new Error('result blob must contain JSON')
  const snapshot: unknown = JSON.parse(text)
  if (keep) return { text, snapshot }
  // A kept snapshot is checked whole. A dropped one is checked here: a value JSON changes (a
  // Date, a hole) must not be stored under the address of what it was.
  const source = contentAddress(value)
  const stored = contentAddress(snapshot)
  if (source !== stored) throw blobMismatch(source, stored)
  return { text }
}

/** @internal shared with the SQL-backed store. */
export async function assertContentAddress(
  outRef: string,
  artifact: unknown,
  traversal?: CanonicalTraversal,
): Promise<void> {
  const expected = await contentAddressInSlices(artifact, traversal)
  if (outRef !== expected) throw blobMismatch(outRef, expected)
}

const blobMismatch = (outRef: string, expected: string) =>
  new Error(
    `blob outRef '${outRef}' does not match the artifact content hash '${expected}'; ` +
      'a content-addressed store refuses a mismatched ref (breaks the replay invariant)',
  )
