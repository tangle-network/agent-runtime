import { types } from 'node:util'
import { detachedCopy } from '../runtime/supervise/snapshot'
import { replaySlice } from './replay-slice'

export type SqlBlobEntry = { kind: 'blobs'; ref: string; value: unknown }

/** Native capture observes getters once and recognizes proxies, host objects and clone
 * restrictions independently of their prototype. Shared typed-array bytes need a private
 * copy as well: structured clone intentionally leaves their backing memory shared. */
export function captureSqlBlob(entry: SqlBlobEntry): SqlBlobEntry {
  const captured = detachedCopy(entry, 'SQL run record')
  const visited = new WeakSet<object>()
  function detachShared(value: unknown): unknown {
    if (value === null || typeof value !== 'object') return value
    if (types.isTypedArray(value)) {
      return types.isSharedArrayBuffer(value.buffer) ? value.slice() : value
    }
    if (visited.has(value)) return value
    visited.add(value)
    // Only own enumerable fields contribute to the captured blob. Getters have already
    // become data properties, including an own __proto__ if the caller supplied one.
    const fields = value as Record<string, unknown>
    for (const key of Object.keys(fields)) {
      const child = fields[key]
      if (child !== null && typeof child === 'object') fields[key] = detachShared(child)
    }
    return value
  }
  captured.value = detachShared(captured.value)
  return captured
}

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
