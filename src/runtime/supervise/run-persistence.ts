import { RuntimeRunStateError } from '../../errors'
import type { ResultBlobStore, SpawnJournal } from './types'

const storageFailures = new WeakSet<object>()

/** Whether this abort ends only this process: its records stopped saving, and the executions it
 *  retains go on for the process that resumes the run. */
export function abortedByStorageFailure(signal: AbortSignal): boolean {
  return signal.reason instanceof Error && storageFailures.has(signal.reason)
}

const evidenceStores = new WeakMap<object, Pick<ResultBlobStore, 'put'>>()

/**
 * Where a transcript or a tool trace is saved. Its receipt says when it could not be, so a failed
 * save is told to the caller and ends no run, as a failed save of the run's own state does.
 */
export function evidenceStore(blobs: Pick<ResultBlobStore, 'put'>): Pick<ResultBlobStore, 'put'> {
  return evidenceStores.get(blobs) ?? blobs
}

/** One failed store operation revokes this controller's writes, never its retained executions. */
export function guardRunPersistence(
  journal: SpawnJournal,
  blobs: ResultBlobStore,
  interrupt: (error: Error) => void,
) {
  let failure: Error | undefined
  const pending = new Set<Promise<unknown>>()
  const operation = <T>(perform: () => Promise<T>, evidence = false): Promise<T> => {
    const result = Promise.resolve().then(async () => {
      if (failure !== undefined) throw failure
      try {
        return await perform()
      } catch (cause) {
        if (evidence) throw cause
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
  const guardedBlobs = {
    get: (ref) => operation(() => blobs.get(ref)),
    put: (ref, artifact) => operation(() => blobs.put(ref, artifact)),
    ...(blobs.openList === undefined ? {} : { openList: <T>() => blobs.openList!<T>() }),
  } satisfies ResultBlobStore
  evidenceStores.set(guardedBlobs, {
    put: (ref, artifact) => operation(() => blobs.put(ref, artifact), true),
  })
  return {
    journal: {
      loadTree: (root, hint) => operation(() => journal.loadTree(root, hint)),
      beginTree: (root, at) => operation(() => journal.beginTree(root, at)),
      appendEvent: (root, event) => operation(() => journal.appendEvent(root, event)),
      ...(journal.appendEvents === undefined
        ? {}
        : {
            appendEvents: (root, events) => operation(() => journal.appendEvents!(root, events)),
          }),
    } satisfies SpawnJournal,
    blobs: guardedBlobs,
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
