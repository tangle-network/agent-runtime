import { RuntimeRunStateError } from '../../errors'
import { notifyRuntimeHookEvent, type RuntimeHooks } from '../../runtime-hooks'
import { sleep } from '../util'
import { errMessage } from './error-message'
import type { NodeId, ResultBlobStore, SpawnJournal } from './types'

const storageFailures = new WeakSet<object>()
const nonFatalStores = new WeakMap<object, object>()
const FINISHED_WRITE_RETRY_MS = [50, 200]

/** The same store, for a record about work whose result is already decided: where its files went,
 *  or what became of its environment. A failure rejects to the writer alone, who reports it; the
 *  run keeps its result and its other writes. */
export function nonFatal<T extends SpawnJournal | ResultBlobStore>(store: T): T {
  return (nonFatalStores.get(store) as T | undefined) ?? store
}

/** Keep `nonFatal` working through a journal that wraps the run's own. */
export function wrappedJournal(wrapper: SpawnJournal, journal: SpawnJournal): SpawnJournal {
  nonFatalStores.set(wrapper, nonFatal(journal))
  return wrapper
}

/** Append such a record, trying twice more before it rejects: a resumed run may need it. */
export async function appendNonFatal(
  journal: SpawnJournal,
  append: (journal: SpawnJournal) => Promise<void>,
): Promise<void> {
  const own = nonFatal(journal)
  for (const waitMs of FINISHED_WRITE_RETRY_MS) {
    try {
      return await append(own)
    } catch (error) {
      if (error instanceof Error && storageFailures.has(error)) throw error
      await sleep(waitMs)
    }
  }
  await append(own)
}

/** Tell the run's observers which record of a finished worker is missing, and why. */
export function reportLostRecord(
  run: { readonly hooks?: RuntimeHooks; readonly root: NodeId; readonly parentId?: NodeId },
  childId: NodeId,
  record: string,
  error: unknown,
  timestamp: number,
): void {
  notifyRuntimeHookEvent(run.hooks, {
    id: `${childId}:${record}:unsaved`,
    runId: run.root,
    target: 'agent.record',
    phase: 'error',
    timestamp,
    ...(run.parentId === undefined ? {} : { parentId: run.parentId }),
    payload: { childId, record, error: errMessage(error) },
  })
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
  const operation = <T>(perform: () => Promise<T>, fatal: boolean): Promise<T> => {
    const result = Promise.resolve().then(async () => {
      if (failure !== undefined) throw failure
      try {
        return await perform()
      } catch (cause) {
        if (!fatal) throw cause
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
  const guardedJournal = (fatal: boolean): SpawnJournal => ({
    loadTree: (root, hint) => operation(() => journal.loadTree(root, hint), fatal),
    beginTree: (root, at) => operation(() => journal.beginTree(root, at), fatal),
    appendEvent: (root, event) => operation(() => journal.appendEvent(root, event), fatal),
    ...(journal.appendEvents === undefined
      ? {}
      : {
          appendEvents: (root, events) =>
            operation(() => journal.appendEvents!(root, events), fatal),
        }),
  })
  const guardedBlobs = (fatal: boolean): ResultBlobStore => ({
    get: (ref) => operation(() => blobs.get(ref), fatal),
    put: (ref, artifact) => operation(() => blobs.put(ref, artifact), fatal),
    ...(blobs.openList === undefined ? {} : { openList: <T>() => blobs.openList!<T>() }),
  })
  const guarded = { journal: guardedJournal(true), blobs: guardedBlobs(true) }
  nonFatalStores.set(guarded.journal, guardedJournal(false))
  nonFatalStores.set(guarded.blobs, guardedBlobs(false))
  return {
    ...guarded,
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
