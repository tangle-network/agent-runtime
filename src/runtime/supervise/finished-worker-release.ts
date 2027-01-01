import { closesCursorSlot } from '../../durable/spawn-journal/event-index'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { persistHarnessTranscript } from '../harness-transcript'
import { limitTimeoutSignal } from '../runtime-limits'
import { environmentPlaceSeamKey } from './environment-places'
import { errMessage } from './error-message'
import { recordHarnessTranscriptEvidence } from './harness-transcript-evidence'
import {
  type FinishedWorker,
  type RetainedExecutorContext,
  retainedExecutorSeamKey,
} from './retained-executor'
import { RETAINED_RELEASE_TIMEOUT_MS } from './scope-capabilities'
import { childNode } from './scope-child-start'
import type { ScopeArgs } from './scope-contract'
import { appendEnvironmentTeardown, appendTeardownConfirmation } from './scope-settlement'
import type { EnvironmentTeardownReceipt, NodeId, SpawnEvent, UnconfirmedTeardown } from './types'

/**
 * Release the environments of workers whose result an earlier process saved and then did not live
 * to release. No child of this scope stands for such a worker: it is settled by that result. The
 * release runs beside the scope's work, and a run about to park and the join barrier ask once more
 * for what it left. An environment that a recovered worker was to go on in joins them once that
 * worker has ended without entering it.
 */
export function createFinishedWorkerRelease(args: ScopeArgs, now: () => number) {
  const finished = args.resumeFrom?.finished ?? []
  const open = new Map<NodeId, UnconfirmedTeardown>()
  const at = () => new Date(now()).toISOString()

  async function release(worker: FinishedWorker): Promise<void> {
    const { id } = worker.spawned
    const row = open.get(id)!
    let receipts: ReadonlyArray<EnvironmentTeardownReceipt> = []
    let detail = 'its executor cannot release an environment'
    try {
      const { spec, factory, task } = await worker.prepare()
      const executor = factory(spec, releaseContext(args, worker, task, now))
      const bound = limitTimeoutSignal(RETAINED_RELEASE_TIMEOUT_MS)
      receipts = (await executor.releaseRetained?.(bound)) ?? []
    } catch (error) {
      detail = errMessage(error)
    }
    for (const receipt of receipts)
      await appendEnvironmentTeardown(args.journal, args.root, id, receipt, at())
    const left = receipts.filter((receipt) => !receipt.destroyed)
    if (receipts.length > 0 && left.length === 0) {
      await appendTeardownConfirmation(args.journal, args.root, id, at())
      open.delete(id)
      return
    }
    open.set(id, {
      ...row,
      attempts: (row.attempts ?? 0) + 1,
      detail: left[0]?.detail ?? detail,
    })
  }

  const ask = (): Promise<unknown> =>
    Promise.allSettled(finished.filter(({ spawned }) => open.has(spawned.id)).map(release))
  const name = ({ spawned, environment }: FinishedWorker): void => {
    const { id, label, runtime } = spawned
    const status = args.resumeFrom?.view.nodes.find((node) => node.id === id)?.status ?? 'done'
    open.set(id, { id, label, runtime, status, environments: [environment] })
  }
  for (const worker of finished) if (worker.after === undefined) name(worker)
  const waiting = new Set(finished.filter(({ after }) => after !== undefined))
  /** Take over each environment whose later worker ended and had not entered it, and say whether
   *  there was one. A journal that cannot be read now is read at the next ask. */
  async function takeBack(): Promise<boolean> {
    let any = false
    for (const worker of waiting) {
      const after = worker.after!
      // A run that bounds its environments gives it back through the place it holds.
      const bounded = args.environmentPlaces?.of(after, args.depth + 1).handBack !== undefined
      if (bounded) continue
      const later = await loadNodeEvents(args.journal, args.root, after).catch(() => [])
      if (!later.some(closesCursorSlot)) continue
      waiting.delete(worker)
      if (later.some(tookEnvironment)) continue
      name(worker)
      any = true
    }
    return any
  }
  let asked = ask()
  return {
    /** The workers whose environment is not proven gone. */
    unconfirmed: (): ReadonlyArray<UnconfirmedTeardown> => [...open.values()],
    /** Wait for the release that is open, then ask once more for what it left. */
    settled: async (): Promise<void> => {
      asked = asked.then(takeBack).then(() => (open.size > 0 ? ask() : undefined))
      await asked
    },
    /** Ask for what the workers that just ended left to the ones before them. */
    takenBack: async (): Promise<void> => {
      asked = asked.then(takeBack).then((any) => (any ? ask() : undefined))
      await asked
    },
  }
}

/** Whether a worker that goes on in an earlier one's environment made it its own, by one of its
 *  records: it entered it, or left its files to the run's owner. */
export const tookEnvironment = (event: SpawnEvent): boolean =>
  (event.kind === 'execution-admitted' && event.admission.phase === 'environment') ||
  (event.kind === 'paused' && event.keptEnvironment?.state === 'left')

/** What an executor needs to find and release its environment, and to run nothing. */
function releaseContext(
  args: ScopeArgs,
  { spawned, admissions, outRef, transcribed }: FinishedWorker,
  task: unknown,
  now: () => number,
) {
  const { id, attemptId, identity } = spawned
  const node = childNode(args, { id, attemptId: attemptId ?? id, identity })
  const runsNothing = async (): Promise<void> => {
    throw new Error(`worker '${id}' is settled and only releases its environment`)
  }
  const retained: RetainedExecutorContext = {
    now,
    admissions,
    onAdmission: runsNothing,
    onResult: runsNothing,
    onEvidence: runsNothing,
    onHarnessTranscript: async (_task, capture) => {
      if (await transcribed()) return
      await recordHarnessTranscriptEvidence({
        node,
        task,
        outRef,
        harnessTranscript: await persistHarnessTranscript(capture, args.blobs),
        journal: args.journal,
        roots: [args.root],
        blobs: args.blobs,
        now,
      })
    },
  }
  const place = args.environmentPlaces?.of(id, args.depth + 1)
  return {
    signal: new AbortController().signal,
    node,
    seams: {
      ...args.seams,
      [retainedExecutorSeamKey]: retained,
      ...(place === undefined ? {} : { [environmentPlaceSeamKey]: place }),
    },
  }
}
