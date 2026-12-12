import { once } from 'node:events'
import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { isWellFormedUnicode } from '../candidate-execution/exact-object'
import { safeArchivePath } from '../candidate-execution/workspace-archive'
import { DEFAULT_WORKSPACE_PATH_BYTES } from '../candidate-execution/workspace-symlinks'
import { sha256 } from '../content-digest'
import { FileResultBlobStore } from '../durable/spawn-journal/result-blob-store'
import { linkAbort, runAbortable } from '../runtime/supervise/abortable'
import { loadTopSnapshot, type TopSnapshot, type WorkerView } from './top-snapshot'
import {
  createTopAgentStream,
  type FileIdentity,
  readTopAgentInspection,
  retainedRouterInspection,
  type TopInspection,
  type TopSessionReader,
  topAgentMetadata,
  topAgentWorker,
  transcriptHistory,
  type transcriptRows,
  transcriptTail,
} from './top-transcript'

export type { TopInspection } from './top-transcript'

const SOURCE_READ_TIMEOUT_MS = 30_000
export type TopInspectionSource = (request: {
  readonly root: string
  readonly runId: string
  readonly workerId: string
  readonly signal?: AbortSignal
}) => Promise<TopInspection>

type Workspace = Pick<TopInspection, 'files' | 'file'>

/** Resolve the worker's retained inventory, or one of its entries. Never read a live checkout. */
export type TopWorkspaceReader = (
  request: Parameters<TopInspectionSource>[0] & { readonly filePath?: string },
) => Promise<Workspace | undefined>

function verifiedText(expected: FileIdentity, actual: FileIdentity & { content: string }) {
  return (
    expected.sha256 === actual.sha256 &&
    expected.byteLength === actual.byteLength &&
    typeof actual.content === 'string' &&
    isWellFormedUnicode(actual.content) &&
    Buffer.byteLength(actual.content) === expected.byteLength &&
    `sha256:${sha256(actual.content)}` === expected.sha256
  )
}

async function sendRetainedFile(
  response: ServerResponse,
  params: URLSearchParams,
  head: boolean,
  inspect: (filePath?: string) => Promise<Workspace | undefined>,
) {
  const paths = params.getAll('path')
  let path: string
  try {
    path = safeArchivePath(paths.length === 1 ? paths[0] : undefined, DEFAULT_WORKSPACE_PATH_BYTES)
  } catch {
    response.writeHead(404).end()
    return
  }
  // Only ask for bytes the same worker advertised. Reject an ambiguous or changed capture.
  const files = (await inspect())?.files
  const matches =
    files?.scope === 'workspace' ? files.entries.filter((entry) => entry.path === path) : []
  const [entry] = matches
  if (!entry || matches.length !== 1) {
    response.writeHead(404).end()
    return
  }
  const file = (await inspect(path))?.file
  if (
    !file ||
    file.path !== path ||
    !verifiedText(entry, file) ||
    (entry.before
      ? !file.before ||
        !verifiedText(entry.before, file.before) ||
        entry.before.source.kind !== file.before.source.kind ||
        entry.before.source.ref !== file.before.source.ref
      : file.before !== undefined)
  ) {
    response.writeHead(409).end()
    return
  }
  response.writeHead(200, { 'Content-Type': 'application/json' })
  response.end(head ? undefined : JSON.stringify({ file }))
}

/** Selected reads share the web server's origin, method and lifecycle boundary. */
export async function serveTopAgent({
  request,
  response,
  path,
  base,
  roots,
  snapshots,
  transcripts,
  source,
  readSessions,
  readWorkspace,
}: {
  request: IncomingMessage
  response: ServerResponse
  path: string
  base: string
  roots: readonly string[]
  snapshots: ReadonlyMap<string, TopSnapshot>
  transcripts: Set<(changedRoots: ReadonlySet<string>) => void>
  source?: TopInspectionSource
  readSessions?: TopSessionReader
  readWorkspace?: TopWorkspaceReader
}) {
  const [, , , , rootIndex, runId, workerId, action] = path.split('/').map(decodeURIComponent)
  const root = roots[Number(rootIndex)]
  if (!root) {
    response.writeHead(404).end()
    return
  }
  const selectedRun = () => {
    const matches = snapshots.get(root)?.supervisors.filter((entry) => entry.id === runId)
    return matches?.length === 1 ? matches[0] : undefined
  }
  const run = selectedRun()
  const safeId = (id: string | undefined) =>
    !!id && /^[a-z0-9_.:-]+$/i.test(id) && id !== '.' && id !== '..'
  if (
    !safeId(runId) ||
    !safeId(workerId) ||
    !run ||
    (!run.workers.some((entry) => entry.id === workerId) && run.id !== workerId)
  ) {
    response.writeHead(404).end()
    return
  }
  // The discovered directory can have a different name from the run, and spawn-only
  // runs store their blobs there even before the first observer record is written.
  const runDir = dirname(run.stateDir) === root ? run.stateDir : root
  const worker = (): WorkerView | undefined => {
    const current = selectedRun()
    if (current?.stateDir !== run.stateDir) return
    const node = topAgentWorker(current, workerId!)
    return node && node.id === run.id && existsSync(resolve(runDir, 'root-stream.jsonl'))
      ? { ...node, eventFile: resolve(runDir, 'root-stream.jsonl') }
      : node
  }

  if (!worker()) {
    response.writeHead(404).end()
    return
  }
  const controller = new AbortController()
  response.on('close', () => controller.abort())
  const selection = { root: runDir, runId: runId!, workerId: workerId! }
  const read = async <T>(load: (signal: AbortSignal) => Promise<T>) => {
    const deadline = new AbortController()
    const linked = linkAbort(controller.signal, deadline.signal)
    const timer = setTimeout(
      () => deadline.abort('Inspection source read exceeded its deadline'),
      SOURCE_READ_TIMEOUT_MS,
    )
    timer.unref()
    try {
      return await runAbortable(() => load(linked.signal), linked.signal, 'Inspection read stopped')
    } finally {
      clearTimeout(timer)
      linked.release()
    }
  }
  const inspect = (filePath?: string) =>
    read(async (signal) => {
      if (!worker()) return
      return readWorkspace?.({ ...selection, ...(filePath ? { filePath } : {}), signal })
    })
  if (action === 'file') {
    if (!readWorkspace) {
      response.writeHead(404).end()
      return
    }
    return sendRetainedFile(
      response,
      new URL(request.url ?? '/', base).searchParams,
      request.method === 'HEAD',
      inspect,
    )
  }
  const readSource = async () => {
    const result = await read<TopInspection | undefined>((signal) =>
      source
        ? source({ ...selection, signal })
        : readSessions
          ? readTopAgentInspection({
              worker: worker()!,
              runId: runId!,
              blobs: new FileResultBlobStore(join(runDir, 'blobs')),
              readSessions,
              signal,
            })
          : retainedRouterInspection(worker()!, runDir),
    )
    return result?.coverage.status === 'complete' && !result.rows?.length
      ? {
          ...result,
          coverage: {
            ...result.coverage,
            status: 'partial' as const,
            reason: 'No verified native conversation rows were supplied',
          },
        }
      : result
  }
  const pursuit =
    runDir !== root && existsSync(join(runDir, 'observer.jsonl'))
      ? (await loadTopSnapshot(root, { runDir })).pursuit
      : snapshots.get(root)?.pursuit
  let history: ReturnType<typeof transcriptRows> | undefined = await transcriptHistory(
    worker()!,
    runDir,
    pursuit?.nodes.find((node) => node.runId === runId && node.id === workerId),
  )
  if (action !== 'stream') {
    const [inspection, workspace] = await Promise.all([
      readSource(),
      readWorkspace
        ? inspect().catch(() => ({
            files: { scope: 'workspace' as const, complete: false, entries: [] },
          }))
        : undefined,
    ])
    const { file: _, ...metadata } = topAgentMetadata(inspection, history ?? [])
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(
      request.method === 'HEAD'
        ? undefined
        : JSON.stringify(workspace?.files ? { ...metadata, files: workspace.files } : metadata),
    )
    return
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
  response.flushHeaders()
  if (request.method === 'HEAD') {
    response.end()
    return
  }
  const stream = createTopAgentStream(Date.now())
  response.write(`event: reset\ndata: ${JSON.stringify(stream.reset)}\n\n`)
  let updating = false
  let finalizing = false
  const update = (changedRoots: ReadonlySet<string>) => {
    // Only this agent's own root wakes it (#2355); the close path below forces one final pass naming its root.
    if (!finalizing && !changedRoots.has(root)) return
    if (updating || response.destroyed || response.writableEnded) return
    updating = true
    void (async () => {
      const node = worker()
      if (!node || response.writableLength > 1024 * 1024) {
        response.destroy()
        return
      }
      const inspection = await readSource()
      const recorded = history ?? transcriptTail(node)
      history = undefined
      const alive = node.status === 'running'
      const frames = stream.frame({
        recorded,
        inspection,
        alive,
        includeContext: new URL(request.url ?? '/', base).searchParams.get('context') === '1',
      })
      for (const frame of frames) {
        if (!response.write(`event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`))
          await once(response, 'drain', { signal: controller.signal })
      }
      if (!alive) {
        response.write('event: end\ndata: {}\n\n')
        response.end()
      }
    })()
      .catch(() => {
        if (!response.destroyed) response.end('event: unavailable\ndata: {}\n\n')
      })
      .finally(() => {
        updating = false
      })
  }
  transcripts.add(update)
  response.on('close', () => {
    finalizing = true
    transcripts.delete(update)
    // The run may be over for this viewer: one last read so a terminal record appended just before close reaches it.
    update(new Set([root]))
  })
  update(new Set([root]))
}
