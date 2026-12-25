/**
 * Pictures and other binary answers, kept once per run.
 *
 * A tool answers with a picture as base64 text inside its result. A lead that looks at its own work
 * all day streams mostly that: of the 316 MB one Claude lead streamed in a turn of six hours, 89% was
 * results with a picture in them (watch-movement-20261224a). Held in the turn, the text fills the
 * supervisor's memory; written with it, it is stored again by every reader of the stream and once more
 * each time a restarted supervisor reads the turn from its start.
 *
 * So each such text becomes one blob of the run, named by its content, and its place in the event holds
 * `runtime-blob:sha256:<hex>`. The field, and every other field, stays as the provider sent it. The blob
 * store's `get` of that address answers the text.
 */

import { isRecord } from '@tangle-network/agent-core'
import type { AgentEnvironmentEvent } from '@tangle-network/agent-interface/environment-provider'
import { contentAddress } from '../../durable/content-address'
import type { ResultBlobStore } from './types'

/** Precedes the content address of a stored text. */
const STORED_TEXT_PREFIX = 'runtime-blob:'

/** Below this a text costs less where it is than as its own file. */
const MIN_CHARS = 8 * 1024

/** Stores one text and answers what stands in its place. */
export type BinaryTextStore = (text: string) => Promise<string>

/** One run's store. A text it stored is not written or read again, however often it arrives. */
export function binaryTextStore(blobs: Pick<ResultBlobStore, 'put'>): BinaryTextStore {
  const stored = new Set<string>()
  return async (text) => {
    const ref = contentAddress(text)
    if (!stored.has(ref)) {
      await blobs.put(ref, text)
      stored.add(ref)
    }
    return `${STORED_TEXT_PREFIX}${ref}`
  }
}

/**
 * The event with each long base64 text of its tool call stored, or the event itself when it has none.
 * Only a tool's own part changes: an agent's answer is its result, whatever it is written in.
 */
export async function withToolBinaryStored(
  event: AgentEnvironmentEvent,
  store: BinaryTextStore,
): Promise<AgentEnvironmentEvent> {
  const part = event.data.part
  if (!isRecord(part) || part.type !== 'tool') return event
  const places = new Map<string, string>()
  mapTexts(part, (text) => {
    if (isLongBase64(text)) places.set(text, text)
    return text
  })
  if (places.size === 0) return event
  for (const text of places.keys()) places.set(text, await store(text))
  // A provider hands the same part over up to three times: in `data`, normalized, and as it came.
  return mapTexts(event, (text) => places.get(text) ?? text) as AgentEnvironmentEvent
}

/** Base64 with no space or line break in it, bare or as a `data:` address. No prose and no code is. */
function isLongBase64(text: string): boolean {
  if (text.length < MIN_CHARS) return false
  const marker = text.startsWith('data:') ? text.slice(0, 256).indexOf(';base64,') : -1
  const start = marker < 0 ? 0 : marker + ';base64,'.length
  const end = text.length - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0)
  return !/[^A-Za-z0-9+/_-]/.test(text.slice(start, end))
}

/** Every text in a JSON value through `map`. A part in which nothing changed is the same object. */
function mapTexts(value: unknown, map: (text: string) => string): unknown {
  if (typeof value === 'string') return map(value)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const items = value.map((item) => mapTexts(item, map))
    return items.some((item, index) => item !== value[index]) ? items : value
  }
  let changed: Record<string, unknown> | undefined
  for (const [key, item] of Object.entries(value)) {
    const mapped = mapTexts(item, map)
    if (mapped === item) continue
    changed ??= { ...value }
    changed[key] = mapped
  }
  return changed ?? value
}
