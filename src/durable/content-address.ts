import { createHash } from 'node:crypto'
import { replaySlice } from './replay-slice'

/** Stable content address shared by result and trace artifacts. */
export function contentAddress(artifact: unknown): string {
  const hash = createHash('sha256')
  for (const text of canonicalChunks(artifact)) hash.update(text)
  return `sha256:${hash.digest('hex')}`
}

/** Same bytes as contentAddress. The caller owns a private snapshot across yields.
 * A serializer can reuse the traversal's boundaries to round-trip large containers in pieces. */
export async function contentAddressInSlices(
  artifact: unknown,
  large?: WeakSet<object>,
): Promise<string> {
  const hash = createHash('sha256')
  const slice = replaySlice()
  for (const text of canonicalChunks(artifact, large)) {
    hash.update(text)
    const pending = slice()
    if (pending) await pending
  }
  return `sha256:${hash.digest('hex')}`
}

const CHUNK_LENGTH = 64 * 1024

/** Emit complete JSON tokens so UTF-8 encoding never splits a surrogate pair. */
function* canonicalChunks(value: unknown, large?: WeakSet<object>): Generator<string> {
  let text = ''
  let emitted = 0
  const quotedKeys = new Map<string, string>()
  function quoteKey(key: string): string {
    let quoted = quotedKeys.get(key)
    if (quoted === undefined) {
      quoted = JSON.stringify(key)
      if (quotedKeys.size < 256) quotedKeys.set(key, quoted)
    }
    return quoted
  }
  function* flush(): Generator<string> {
    emitted += text.length
    yield text
    text = ''
  }
  function* container(item: object): Generator<string> {
    const start = emitted + text.length
    if (Array.isArray(item)) {
      text += '['
      const length = item.length
      for (let i = 0; i < length; i++) {
        if (i) text += ','
        // Preserve map().join() semantics until the JSON round trip fills the holes.
        if (i in item) {
          const child = item[i]
          if (child !== null && typeof child === 'object') yield* container(child)
          else text += JSON.stringify(child) ?? 'null'
        }
        if (text.length >= CHUNK_LENGTH) yield* flush()
      }
      text += ']'
    } else {
      text += '{'
      let separator = ''
      const fields = Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      for (const [key, child] of fields) {
        if (child === undefined) continue
        text += separator + quoteKey(key) + ':'
        if (child !== null && typeof child === 'object') yield* container(child)
        else text += JSON.stringify(child) ?? 'null'
        separator = ','
        if (text.length >= CHUNK_LENGTH) yield* flush()
      }
      text += '}'
    }
    if (emitted + text.length - start >= CHUNK_LENGTH) large?.add(item)
  }
  if (value !== null && typeof value === 'object') yield* container(value)
  else text = JSON.stringify(value) ?? 'null'
  if (text) yield text
}
