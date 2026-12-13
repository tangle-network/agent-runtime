import { createHash } from 'node:crypto'
import { replaySlice } from './replay-slice'

/** Stable content address shared by result and trace artifacts. */
export function contentAddress(artifact: unknown): string {
  const hex = createHash('sha256').update(stableStringify(artifact), 'utf-8').digest('hex')
  return `sha256:${hex}`
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = sortedFields(value)
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function sortedFields(value: object) {
  return Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Same bytes as contentAddress. A transcript can contain a whole run in one array.
 * The caller owns a private snapshot so no mutation can race a yield. */
export async function contentAddressInSlices(artifact: unknown): Promise<string> {
  const hash = createHash('sha256')
  const slice = replaySlice()
  for (const part of stableParts(artifact)) {
    hash.update(part)
    const pending = slice()
    if (pending) await pending
  }
  return `sha256:${hash.digest('hex')}`
}

function* stableParts(value: unknown): Generator<string> {
  if (value === null || typeof value !== 'object') {
    yield stableStringify(value)
    return
  }
  if (Array.isArray(value)) {
    yield '['
    for (let i = 0; i < value.length; i++) {
      if (i > 0) yield ','
      // Preserve map().join() semantics for sparse inputs before checking their JSON round trip.
      if (i in value) yield stableStringify(value[i])
    }
    yield ']'
    return
  }
  yield '{'
  let separator = ''
  for (const [key, item] of sortedFields(value)) {
    yield `${separator}${JSON.stringify(key)}:`
    yield* stableParts(item)
    separator = ','
  }
  yield '}'
}
