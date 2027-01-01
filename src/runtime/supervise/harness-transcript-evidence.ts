import { contentAddress } from '../../durable/content-address'
import type { HarnessTranscriptEvidence } from '../harness-transcript'
import { executorEvidenceWriter } from './retained-executor'
import { storedOutput } from './retained-owner-evidence'
import { detachedSnapshot } from './snapshot'
import { captureWorkerTraceEvidence } from './trace-evidence'
import type { TraceSource } from './trace-source'
import type { ExecutorNodeContext, ResultBlobStore, SpawnEvent, SpawnJournal } from './types'

/**
 * Bind one capture to the input and output of the exact attempt that produced it. The record holds
 * content only; the attempt id names the journal row that cites it, so equal evidence keeps one
 * content address across runs.
 */
export async function recordHarnessTranscriptEvidence(args: {
  readonly node: ExecutorNodeContext
  readonly task: unknown
  readonly outRef?: string
  readonly harnessTranscript: HarnessTranscriptEvidence
  readonly trace?: TraceSource
  readonly journal: SpawnJournal
  readonly roots: readonly string[]
  readonly blobs: ResultBlobStore
  readonly now: () => number
}): Promise<void> {
  const task = detachedSnapshot(args.task, 'execution transcript input')
  const taskRef = contentAddress(task)
  await args.blobs.put(taskRef, task)
  const { attemptId, ...node } = args.node
  // A provider may finish a turn before the worker settles. A lost coordinator must not
  // erase those calls. Both journals cite the same snapshot, even when native capture failed.
  const attemptTrace =
    args.trace && attemptId
      ? await captureWorkerTraceEvidence(() => args.trace, args.blobs, true)
      : undefined
  const evidence = {
    kind: 'harness-transcript',
    schemaVersion: 1,
    node,
    taskRef,
    ...(args.outRef === undefined ? {} : { outRef: args.outRef }),
    harnessTranscript: args.harnessTranscript,
  }
  for (const rootId of new Set(args.roots)) {
    await executorEvidenceWriter({
      journal: args.journal,
      blobs: args.blobs,
      rootId,
      nodeId: args.node.nodeId,
      attemptId,
      attemptTrace,
      nextSequence: () => 0,
      now: args.now,
    })(evidence)
  }
}

/** Whether one of these rows names a saved transcript, not only the reason why there is none. */
export async function holdsHarnessTranscript(
  events: readonly SpawnEvent[],
  blobs: ResultBlobStore,
): Promise<boolean> {
  for (const event of events) {
    if (event.kind !== 'execution-evidence') continue
    const record = (await storedOutput(blobs, event.outRef)) as
      | { kind?: unknown; harnessTranscript?: { status?: unknown } }
      | undefined
    if (record?.kind !== 'harness-transcript') continue
    if (record.harnessTranscript?.status === 'available') return true
  }
  return false
}
