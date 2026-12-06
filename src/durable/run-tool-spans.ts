import { join } from 'node:path'
import { isRecord } from '@tangle-network/agent-core'
import type { ToolSpan } from '@tangle-network/agent-eval'
import { ValidationError } from '../errors'
import { readRootStream } from '../runtime/supervise/root-stream'
import { rootStreamToolSpans, runToolSpans } from '../runtime/supervise/run-traces'
import { decodeToolPart, toToolSpan } from '../runtime/supervise/trace-source'
import { FileObserverJournal } from './observer-journal'
import { type PursuitNodeProjection, projectPursuit } from './observer-projection'
import { FileSpawnJournal } from './spawn-journal/journal-store'
import { FileResultBlobStore } from './spawn-journal/result-blob-store'
import { loadSpawnForest } from './spawn-journal/spawn-forest'
import { discoverDurableSupervisionRun } from './supervision-discovery'

/**
 * Read the retained supervision trace from its run directory. The root and each worker are named
 * by node id. Spans carry the worker label and profile digest recorded for that node. Worker
 * trace blobs retain the provider's structured trace when available. Stored
 * graph workers can instead record tool progress in their own durable node streams. Their
 * committed provider archives supply exact tool status and times when the call identity matches.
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
  const observed = journal === undefined ? [] : projectPursuit(await journal.read()).nodes
  const nodes = observed.filter((node) => node.id !== rootId)
  const owners = new Map<string, PursuitNodeProjection | undefined>()
  for (const node of observed) {
    // Span runIds name workers. A reused worker id across nested trees has no unique owner.
    owners.set(node.id, owners.has(node.id) ? undefined : node)
  }
  const fallback = nodes.filter(({ trace }) => trace?.status !== 'available')
  const blobs = new FileResultBlobStore(join(run.runDir, 'blobs'))
  const archives = new Map(fallback.map(({ id }) => [id, new Map<string, number>()]))
  if (rootId !== undefined && archives.size > 0) {
    const forest = await loadSpawnForest(new FileSpawnJournal(run.spawnJournalPath), rootId)
    for (const { event } of forest.events) {
      if (!('traceRoot' in event) || !event.traceRoot || typeof event.outRef !== 'string') continue
      const node = archives.get(event.id)
      if (node && !node.has(event.outRef)) node.set(event.outRef, Date.parse(event.at))
    }
  }
  const [recordedSpans, nodeStreams] = await Promise.all([
    runToolSpans({
      ...(rootId === undefined
        ? {}
        : { root: { id: rootId, read: () => readRootStream(run.runDir) } }),
      workers: nodes.flatMap(({ id, trace }) =>
        trace?.status === 'available' ? [{ id, trace }] : [],
      ),
      blobs,
    }),
    Promise.all(
      fallback.map(async ({ id }) => {
        const records = await readRootStream(run.runDir, { nodeId: id })
        return enrichGraphWorkerSpans(
          rootStreamToolSpans(records ?? [], id),
          id,
          archives.get(id)!,
          blobs,
        )
      }),
    ),
  ])
  return Object.freeze(
    [...recordedSpans, ...nodeStreams.flat()].map((span) => {
      const owner = owners.get(span.runId)
      const identity = owner?.identity
      const profileDigest = isRecord(identity) ? identity.profileDigest : undefined
      if (owner?.label === undefined && typeof profileDigest !== 'string') return span
      return {
        ...span,
        attributes: {
          ...span.attributes,
          ...(owner?.label === undefined ? {} : { workerLabel: owner.label }),
          ...(typeof profileDigest === 'string' ? { profileDigest } : {}),
        },
      }
    }),
  )
}

async function enrichGraphWorkerSpans(
  progress: readonly ToolSpan[],
  nodeId: string,
  archives: ReadonlyMap<string, number>,
  blobs: FileResultBlobStore,
): Promise<ToolSpan[]> {
  const exact = new Map<string, ToolSpan | undefined>()
  for (const [ref, observedAt] of archives) {
    const archive = await blobs.get(ref)
    if (!isRecord(archive) || !Array.isArray(archive.events)) {
      throw new ValidationError(
        `worker ${nodeId}'s committed trace archive '${ref}' is missing events`,
      )
    }
    const seen = new Set<string>()
    for (const [index, event] of archive.events.entries()) {
      const part = isRecord(event) && isRecord(event.data) ? event.data.part : undefined
      const step = isRecord(part) && part.type === 'tool' ? decodeToolPart(part) : undefined
      const { callId } = step ?? {}
      if (!step || !callId || seen.has(callId)) continue
      seen.add(callId)
      const span = toToolSpan(step, nodeId, index, observedAt)
      // Reused call ids across archived turns do not identify one exact stream occurrence.
      exact.set(
        callId,
        exact.has(callId) ? undefined : { ...span, spanId: `a${ref.slice(7)}-${index}` },
      )
    }
  }
  const occurrences = new Map<string, number>()
  for (const span of progress) {
    const id = span.attributes?.toolCallId
    if (typeof id === 'string') occurrences.set(id, (occurrences.get(id) ?? 0) + 1)
  }
  const spans = progress.map((span) => {
    const id = span.attributes?.toolCallId
    const archived = typeof id === 'string' && occurrences.get(id) === 1 ? exact.get(id) : undefined
    return archived === undefined
      ? span
      : {
          ...archived,
          spanId: span.spanId,
          attributes: { ...span.attributes, ...archived.attributes },
        }
  })
  for (const [id, span] of exact) if (span !== undefined && !occurrences.has(id)) spans.push(span)
  return spans
}
