import { replaySlice } from './replay-slice'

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
