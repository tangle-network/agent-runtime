import { RuntimeRunStateError } from '../../errors'
import type { ResultBlobStore, SpawnJournal } from './types'

const storageFailures = new WeakSet<object>()
const finishedWorkRecords = new WeakSet<object>()

/** Mark a record written about work whose result is already decided: where its files went, or that
 *  its environment was released. A failed write of one rejects to its writer, who reports it; the
 *  run keeps its result and its other writes. */
export function finishedWorkRecord<T extends object>(record: T): T {
  finishedWorkRecords.add(record)
  return record
}

/** Whether this abort ends only this process: its records stopped saving, and the executions it
 *  retains go on for the process that resumes the run. */
export function abortedByStorageFailure(signal: AbortSignal): boolean {
  return signal.reason instanceof Error && storageFailures.has(signal.reason)
}

/** One failed store operation revokes this controller's writes, never its retained executions. */
export function guardRunPersistence(
  journal: SpawnJournal,
  blobs: ResultBlobStore,
  interrupt: (error: Error) => void,
) {
  let failure: Error | undefined
  const pending = new Set<Promise<unknown>>()
  const operation = <T>(perform: () => Promise<T>, record?: unknown): Promise<T> => {
    const result = Promise.resolve().then(async () => {
      if (failure !== undefined) throw failure
      try {
        return await perform()
      } catch (cause) {
        if (typeof record === 'object' && record !== null && finishedWorkRecords.has(record))
          throw cause
        if (failure === undefined) {
          failure = new RuntimeRunStateError(
            `supervisor: durable state unavailable; restore storage and resume the same run (${cause instanceof Error ? cause.message : String(cause)})`,
            { cause },
          )
          storageFailures.add(failure)
          interrupt(failure)
        }
        throw failure
      }
    })
    pending.add(result)
    void result.then(
      () => pending.delete(result),
      () => pending.delete(result),
    )
    return result
  }
  return {
    journal: {
      loadTree: (root, hint) => operation(() => journal.loadTree(root, hint)),
      beginTree: (root, at) => operation(() => journal.beginTree(root, at)),
      appendEvent: (root, event) => operation(() => journal.appendEvent(root, event), event),
      ...(journal.appendEvents === undefined
        ? {}
        : {
            appendEvents: (root, events) => operation(() => journal.appendEvents!(root, events)),
          }),
    } satisfies SpawnJournal,
    blobs: {
      get: (ref) => operation(() => blobs.get(ref)),
      put: (ref, artifact) => operation(() => blobs.put(ref, artifact), artifact),
      ...(blobs.openList === undefined ? {} : { openList: <T>() => blobs.openList!<T>() }),
    } satisfies ResultBlobStore,
    get failed() {
      return failure !== undefined
    },
    async drain() {
      await Promise.allSettled([...pending])
    },
    assertAvailable() {
      if (failure !== undefined) throw failure
    },
    /** Refuse every later write with `error`, without interrupting the retained executions. */
    seal(error: Error) {
      failure ??= error
    },
  }
}
