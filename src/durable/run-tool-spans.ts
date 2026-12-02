import { join } from 'node:path'
import type { ToolSpan } from '@tangle-network/agent-eval'
import { ValidationError } from '../errors'
import { readRootStream } from '../runtime/supervise/root-stream'
import { rootStreamToolSpans, runToolSpans } from '../runtime/supervise/run-traces'
import { FileObserverJournal } from './observer-journal'
import { projectPursuit } from './observer-projection'
import { FileResultBlobStore } from './spawn-journal/result-blob-store'
import { discoverDurableSupervisionRun } from './supervision-discovery'

/**
 * Read the retained supervision trace from its run directory. The root and each worker are named
 * by node id. Worker trace blobs retain the provider's structured trace when available. Stored
 * graph workers can instead record tool progress in their own durable node streams.
 *
 * A node whose trace blob is missing throws `ValidationError`; a node with no captured trace adds
 * nothing.
 */
export async function durableRunToolSpans(runDir: string): Promise<readonly ToolSpan[]> {
  const run = await discoverDurableSupervisionRun(runDir)
  if (run.roots.length > 1) {
    throw new ValidationError(
      `${run.runDir} holds ${run.roots.length} supervision roots; a run directory has one`,
    )
  }
  const rootId = run.roots[0]
  const journal = run.observer && (await FileObserverJournal.open(run.observer.path))
  const nodes = (journal === undefined ? [] : projectPursuit(await journal.read()).nodes).filter(
    (node) => node.id !== rootId,
  )
  const [recordedSpans, nodeStreams] = await Promise.all([
    runToolSpans({
      ...(rootId === undefined
        ? {}
        : { root: { id: rootId, read: () => readRootStream(run.runDir) } }),
      workers: nodes.flatMap(({ id, trace }) =>
        trace?.status === 'available' ? [{ id, trace }] : [],
      ),
      blobs: new FileResultBlobStore(join(run.runDir, 'blobs')),
    }),
    Promise.all(
      nodes
        .filter(({ trace }) => trace?.status !== 'available')
        .map(async ({ id }) => {
          const records = await readRootStream(run.runDir, { nodeId: id })
          return rootStreamToolSpans(records ?? [], id)
        }),
    ),
  ])
  return Object.freeze([...recordedSpans, ...nodeStreams.flat()])
}
