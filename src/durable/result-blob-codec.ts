import { type CanonicalTraversal, contentAddressInSlices } from './content-address'
import { replaySlice } from './replay-slice'

/** Check both the private input and the value that will survive durable serialization.
 * `largeSnapshots` receives the large containers of the returned snapshot. */
export async function encodeDetachedResultBlob(
  outRef: string,
  detached: unknown,
  { largeSnapshots, refuseSharedMemory }: EncodeOptions = {},
) {
  const large = new WeakSet<object>()
  await assertContentAddress(outRef, detached, { large, refuseSharedMemory })
  const slice = replaySlice()
  const result = await roundTrip(detached)
  await assertContentAddress(outRef, result.snapshot, { large: largeSnapshots })
  return result

  // Only split containers that exceeded a hash chunk. Let native JSON handle leaf
  // values, omission, escaping and number formatting on both sides of each round trip.
  async function roundTrip(value: unknown): Promise<{ text: string; snapshot: unknown }> {
    if (!value || typeof value !== 'object' || !large.has(value)) return nativeRoundTrip(value)
    const array = Array.isArray(value)
    if (!array && Object.getPrototypeOf(value) !== Object.prototype) return nativeRoundTrip(value)
    const fields = value as Record<string, unknown>
    const keys = array ? undefined : Object.keys(fields)
    const length = array ? value.length : keys!.length
    const snapshot: Record<string, unknown> | unknown[] = array ? [] : Object.create(null)
    const parts: string[] = []
    for (let i = 0; i < length; ) {
      const pending = slice()
      if (pending) await pending
      const key = keys?.[i] ?? i
      const child = fields[key]
      if (child !== null && typeof child === 'object' && large.has(child)) {
        const part = await roundTrip(child)
        parts.push(array ? part.text : `${JSON.stringify(key)}:${part.text}`)
        if (Array.isArray(snapshot)) snapshot.push(part.snapshot)
        else snapshot[key] = part.snapshot
        i++
      } else {
        const start = i++
        while (i < length && i - start < 128 && !large.has(fields[keys?.[i] ?? i] as object)) i++
        const group = keys
          ? Object.fromEntries(keys.slice(start, i).map((k) => [k, fields[k]]))
          : (value as unknown[]).slice(start, i)
        const part = nativeRoundTrip(group)
        const inner = part.text.slice(1, -1)
        if (inner) parts.push(inner)
        if (Array.isArray(snapshot)) snapshot.push(...(part.snapshot as unknown[]))
        else Object.assign(snapshot, part.snapshot)
      }
    }
    if (!array) Object.setPrototypeOf(snapshot, Object.prototype)
    const inner = parts.join(',')
    return { text: array ? `[${inner}]` : `{${inner}}`, snapshot }
  }
}

interface EncodeOptions {
  readonly largeSnapshots?: WeakSet<object>
  readonly refuseSharedMemory?: boolean
}

function nativeRoundTrip(value: unknown): { text: string; snapshot: unknown } {
  const text = JSON.stringify(value)
  if (text === undefined) throw new Error('result blob must contain JSON')
  return { text, snapshot: JSON.parse(text) }
}

/** @internal shared with the SQL-backed store. */
export async function assertContentAddress(
  outRef: string,
  artifact: unknown,
  traversal?: CanonicalTraversal,
): Promise<void> {
  const expected = await contentAddressInSlices(artifact, traversal)
  if (outRef !== expected) {
    throw new Error(
      `blob outRef '${outRef}' does not match the artifact content hash '${expected}'; ` +
        'a content-addressed store refuses a mismatched ref (breaks the replay invariant)',
    )
  }
}
