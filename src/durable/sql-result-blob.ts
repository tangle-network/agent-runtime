import { MessageChannel, type MessagePort, receiveMessageOnPort } from 'node:worker_threads'
import { ValidationError } from '../errors'
import { durableCallAsync } from './durable-writer'
import { replaySlice } from './replay-slice'
import { encodeResultBlobText } from './spawn-journal/result-blob-store'

export type SqlBlobEntry = { kind: 'blobs'; ref: string; value: unknown }
type EncodedSqlBlob = { ref: string; text: string }

/** postMessage captures with native structured-clone semantics before the write can queue.
 * Keep the receiver private. Transferring it lets the writer decode a large graph on its thread. */
export function captureSqlBlob(entry: SqlBlobEntry) {
  const { port1, port2 } = new MessageChannel()
  const slice = replaySlice()
  try {
    port1.postMessage(entry)
  } catch (cause) {
    port1.close()
    port2.close()
    throw new ValidationError('SQL run record: input must be structured-cloneable', { cause })
  }
  const yielded = slice()
  return {
    close() {
      port1.close()
      port2.close()
    },
    async decode(): Promise<SqlBlobEntry> {
      // Small captures stay local. After a capture that used the slice, let the service
      // handle timers before asking the durable writer for the verified JSON text.
      let encoded: EncodedSqlBlob
      if (yielded) {
        await yielded
        encoded = await durableCallAsync<EncodedSqlBlob>(
          { name: 'serializeSqlBlob', args: [port2] },
          { port: port2, ifUnsent: () => serializeSqlBlob(port2) },
        )
      } else {
        encoded = await serializeSqlBlob(port2)
      }
      return { kind: 'blobs', ref: encoded.ref, value: JSON.parse(encoded.text) }
    },
  }
}

/** Receives only the private, already captured message. SQL publication stays on its lease. */
export async function serializeSqlBlob(port: MessagePort): Promise<EncodedSqlBlob> {
  try {
    const message = receiveMessageOnPort(port)
    if (!message) throw new Error('Missing captured SQL blob')
    const { ref, value } = message.message as SqlBlobEntry
    return { ref, text: await encodeResultBlobText(ref, value) }
  } finally {
    port.close()
  }
}

/** Both replay and publication have parsed this private tree from JSON. Spread creates
 * own data properties (including __proto__) and shares immutable strings. Replace every
 * nested container before exposing the copy, yielding during wide records and arrays. */
export async function copyParsedSqlBlob(value: unknown): Promise<unknown> {
  if (value === null || typeof value !== 'object') return value
  const pending: object[] = []
  const shallowCopy = (source: object) => {
    const copy = Array.isArray(source) ? source.slice() : { ...source }
    pending.push(copy)
    return copy
  }
  const slice = replaySlice()
  const root = shallowCopy(value)
  while (pending.length) {
    const copy = pending.pop() as Record<string, unknown>
    for (const key of Object.keys(copy)) {
      const child = copy[key]
      if (child !== null && typeof child === 'object') copy[key] = shallowCopy(child)
      const yielded = slice()
      if (yielded) await yielded
    }
  }
  return root
}
