/**
 * The durable writer runs file operations in receive order under the caller's synchronous fence.
 * SQL blob preparation may yield between hash slices. Publication belongs to the SQL lease.
 * A synchronous caller receives its reply on a private port and wakes through the shared signal.
 * An asynchronous caller receives its reply through the thread's message port.
 *
 * @internal
 */
import { type MessagePort, parentPort, workerData } from 'node:worker_threads'
import {
  appendDurableFenced,
  appendRunLinesFenced,
  publishExclusiveFenced,
  writeAtomicFenced,
} from '../runtime/supervise/durable-file'
import {
  closeStreamFile,
  openStreamFileFenced,
  syncStreamFileFenced,
  writeStreamLinesFenced,
} from '../runtime/supervise/root-stream'
import {
  becomeDurableWriter,
  type DurableOperation,
  type DurableWriterReply,
  type DurableWriterRequest,
  FINISHED,
  WAKE,
} from './durable-writer'
import { appendCommittedLine } from './jsonl-append'
import { prepareJsonlTailFenced } from './jsonl-file'
import { runWithWriteClaim } from './run-fence'
import { acquireRunLockFenced, releaseRunLockFenced } from './run-lock'
import { makeRunDirectoryFenced, reopenSettleFenced } from './run-reopen'

// File operations take their own fence. Only the SQL codec receives a transferred message port.
const OPERATIONS: Readonly<Record<string, (...args: never[]) => unknown>> = {
  acquireRunLock: acquireRunLockFenced,
  appendCommittedLine,
  appendDurableFile: appendDurableFenced,
  appendRunLines: appendRunLinesFenced,
  closeStreamFile,
  makeRunDirectory: makeRunDirectoryFenced,
  openStreamFile: openStreamFileFenced,
  prepareJsonlAppend: prepareJsonlTailFenced,
  publishExclusiveDurableFile: publishExclusiveFenced,
  releaseRunLock: releaseRunLockFenced,
  reopenSettle: reopenSettleFenced,
  serializeSqlBlob: async (port: MessagePort) =>
    (await import('./sql-result-blob')).serializeSqlBlob(port),
  syncStreamFile: syncStreamFileFenced,
  writeAtomicDurableFile: writeAtomicFenced,
  writeStreamLines: writeStreamLinesFenced,
}

function perform(operation: DurableOperation): unknown {
  const run = OPERATIONS[operation.name]
  if (run === undefined) throw new Error(`durable writer has no operation named ${operation.name}`)
  return (run as (...args: readonly unknown[]) => unknown)(...operation.args)
}

/** The error's own fields that survive the thread boundary (a lock holder, a path). */
function cloneableFields(error: Error): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(error)) {
    if (['message', 'name', 'stack', 'code'].includes(key)) continue
    try {
      fields[key] = structuredClone(value)
    } catch {
      // A field that cannot be cloned stays on this thread.
    }
  }
  return fields
}

becomeDurableWriter(perform)

const { syncReplies, signal } = workerData as { syncReplies: MessagePort; signal: Int32Array }

parentPort!.on('message', async (request: DurableWriterRequest) => {
  let reply: DurableWriterReply
  try {
    const result =
      request.claim === undefined
        ? perform(request)
        : runWithWriteClaim(request.claim, () => perform(request))
    const value = result instanceof Promise ? await result : result
    reply = { id: request.id, ok: true, value }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    reply = {
      id: request.id,
      ok: false,
      error: {
        message: failure.message,
        name: failure.name,
        ...(typeof Reflect.get(failure, 'code') === 'string'
          ? { code: Reflect.get(failure, 'code') as string }
          : {}),
        ...(failure.stack === undefined ? {} : { stack: failure.stack }),
        fields: cloneableFields(failure),
      },
    }
  }
  // Progress a waiting caller measures its stall window by, whether this one succeeded or not.
  Atomics.add(signal, FINISHED, 1)
  if (request.sync) {
    syncReplies.postMessage(reply)
    Atomics.store(signal, WAKE, 1)
    Atomics.notify(signal, WAKE)
  } else parentPort!.postMessage(reply)
})
