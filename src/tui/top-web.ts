import { createHash } from 'node:crypto'
import { existsSync, type FSWatcher, readdirSync, watch } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, extname, resolve, sep } from 'node:path'
import type { StoredGraph } from '../runtime/supervise/graph-registry'
import { readTopFile } from './top-graph'
import { loadTopSnapshot, type TopSnapshot } from './top-snapshot'
import type { TopSessionReader } from './top-transcript'
import {
  serveTopAgent,
  type TopInspectionSource,
  type TopTranscriptUpdate,
  type TopWorkspaceReader,
} from './top-web-agent'

export type {
  TopInspection,
  TopInspectionSource,
  TopWorkspace,
  TopWorkspaceReader,
} from './top-web-agent'

/** Interval for reconciling missed filesystem notifications in the live viewer. */
export const TOP_SNAPSHOT_RECONCILE_MS = 500
const JOURNALS = ['observer.jsonl', 'spawn-journal.jsonl', 'journal.jsonl']
const stampOf = (info: { size: number; mtimeMs: number }) => `${info.size}:${info.mtimeMs}`

/** A reconnect always receives current truth; deltas replace changed roots atomically. */
export interface TopSnapshotFrame {
  readonly sequence: number
  readonly observedAt: number
  readonly reset: boolean
  readonly snapshots: readonly TopSnapshot[]
}

export interface TopWebOptions {
  readonly roots: readonly string[]
  /** Defaults to the packaged Sandbox UI browser assets. */
  readonly assets?: string
  /** Recover pre-recording joins only from the run's content-addressed graph. */
  readonly graphs?: ReadonlyMap<string, StoredGraph>
  /** Use the workflow viewer from the first snapshot, even before a step hands off. */
  readonly workflowTitle?: string
  readonly host?: string
  readonly port?: number
  /** Product-owned conversation in place of the ordinary transcript decoder. */
  readonly source?: TopInspectionSource
  /** Canonical native decoding for ordinary Runtime transcript receipts. */
  readonly readSessions?: TopSessionReader
  /** Selected agent files, independent of the conversation decoder. */
  readonly readWorkspace?: TopWorkspaceReader
}

/** Read-only web transport over the same snapshots as the terminal. No execution or writes. */
export async function serveTopWeb(options: TopWebOptions) {
  if (!options.roots.length) throw new Error('At least one --root is required')
  const roots = [...new Set(await Promise.all(options.roots.map((root) => realpath(root))))]
  const title = options.workflowTitle
    ?.replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
  const workflow = title ? ` data-workflow-title="${title}"` : ''
  const require = createRequire(import.meta.url)
  // The build copies sandbox-ui's viewer into dist/viewer. An unbuilt checkout (gates test without building) has no
  // dist, so it falls back to the installed sandbox-ui's own dist: the same bytes (#2368).
  const packagedViewer = () => {
    try {
      return resolve(require.resolve('@tangle-network/agent-runtime/tui'), '../../viewer')
    } catch {
      return dirname(require.resolve('@tangle-network/sandbox-ui/workspace-viewer.js'))
    }
  }
  const assets = await realpath(options.assets ?? packagedViewer())
  for (const file of ['workspace-viewer.js', 'styles.css']) await stat(resolve(assets, file))
  const host = options.host ?? '127.0.0.1'
  const clients = new Set<ServerResponse>()
  // Each agent stream registers with its root, so a read wakes only the streams of the roots it changed (#2355).
  const transcripts = new Set<TopTranscriptUpdate>()
  const snapshots = new Map<string, TopSnapshot>()
  const digests = new Map<string, string>()
  const touched = new Set<string>()
  const lastStamps = new Map<string, string>()
  const watchers: FSWatcher[] = []
  let sequence = 0
  let reading = false
  let dirty = true
  let closed = false
  let scheduled: NodeJS.Timeout | undefined
  const send = (client: ServerResponse, frame: TopSnapshotFrame) => {
    if (client.writableLength > 1024 * 1024) return client.destroy()
    client.write(`id: ${frame.sequence}\nevent: snapshot\ndata: ${JSON.stringify(frame)}\n\n`)
  }
  let inFlight: Promise<void> = Promise.resolve()
  const read = async () => {
    reading = true
    dirty = false
    // Take the marks before reading: a worker-stream append never moves the journal stamp, so a mark cleared after a
    // slow read would drop an event that landed during it, and every reconcile would then skip that root.
    const marked = new Set(touched)
    touched.clear()
    try {
      const changed: TopSnapshot[] = []
      for (const root of roots) {
        // A root unmarked since its last parse, whose journal file did not move, keeps its snapshot (#2355).
        const marker = JOURNALS.map((name) => resolve(root, name)).find((path) => existsSync(path))
        const stamp = marker ? await stat(marker).then(stampOf, () => 'none') : 'runs-root'
        if (!marked.has(root) && snapshots.has(root) && lastStamps.get(root) === stamp) continue
        lastStamps.set(root, stamp)
        const snapshot = marker?.endsWith('observer.jsonl')
          ? await loadTopSnapshot(root, { runDir: root, graphs: options.graphs })
          : marker?.endsWith('spawn-journal.jsonl')
            ? await loadTopSnapshot(root, { runDir: root, format: 'journal' })
            : marker?.endsWith('journal.jsonl')
              ? await loadTopSnapshot(root, { runDir: root, format: 'workflow' })
              : await loadRunsRoot(root, options.graphs)
        const digest = createHash('sha256')
          .update(
            JSON.stringify(snapshot, (key, value) =>
              key === 'generatedAt' || key === 'latencyMs' ? undefined : value,
            ),
          )
          .digest('hex')
        snapshots.set(root, snapshot)
        if (digests.get(root) !== digest) {
          changed.push(snapshot)
          digests.set(root, digest)
        }
      }
      if (changed.length) {
        const frame = {
          sequence: ++sequence,
          observedAt: Date.now(),
          reset: false,
          snapshots: changed,
        }
        for (const client of clients) send(client, frame)
      }
      const changedRoots = new Set([...changed.map((s) => s.root), ...marked])
      for (const update of transcripts) void update(changedRoots)
    } catch (error) {
      for (const root of marked) touched.add(root)
      throw error
    } finally {
      reading = false
      if (dirty && !closed) schedule()
    }
  }
  const refresh = (): Promise<void> => {
    if (reading || closed) return inFlight
    inFlight = read()
    return inFlight
  }
  const schedule = () => {
    dirty = true
    if (!scheduled && !closed)
      scheduled = setTimeout(() => {
        scheduled = undefined
        void refresh().catch((error: unknown) => {
          for (const client of clients)
            client.write(
              `event: unavailable\ndata: ${JSON.stringify({ message: String(error) })}\n\n`,
            )
        })
      }, 16)
  }
  await refresh()
  // A root's watcher marks only that root, so a transcript write (no digest covers it) wakes its streams (#2355).
  const mark = (root: string) => () => {
    touched.add(root)
    schedule()
  }
  // A watch only wakes the reconcile below, which reads without one: a host out of inotify watches
  // (ENOSPC) or a file removed mid-registration must not end the run it views. Watches may also be lost.
  for (const root of roots)
    try {
      watchers.push(watch(root, { recursive: true }, mark(root)).on('error', () => undefined))
    } catch {}
  const reconcile = setInterval(schedule, TOP_SNAPSHOT_RECONCILE_MS)
  const heartbeat = setInterval(() => {
    for (const client of clients) client.write(': alive\n\n')
  }, 15_000)
  const server = createServer((request, response) => {
    void (async () => {
      const base = `http://${request.headers.host}`
      const incomingHost = new URL(base).hostname.replace(/^\[|\]$/g, '')
      if (
        !request.headers.host ||
        ![host, '127.0.0.1', 'localhost', '::1'].includes(incomingHost) ||
        (request.headers.origin && request.headers.origin !== base)
      ) {
        response.writeHead(403).end()
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end()
        return
      }
      const path = new URL(request.url ?? '/', base).pathname
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('X-Content-Type-Options', 'nosniff')
      if (path === '/api/top/events') {
        if (request.method === 'HEAD') {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end()
          return
        }
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
        response.flushHeaders()
        clients.add(response)
        send(response, {
          sequence,
          observedAt: Date.now(),
          reset: true,
          snapshots: [...snapshots.values()],
        })
        response.on('close', () => clients.delete(response))
      } else if (/^\/api\/top\/agents\/\d+\/[^/]+\/[^/]+(?:\/(?:stream|file))?$/.test(path)) {
        await serveTopAgent({
          request,
          response,
          path,
          base,
          roots,
          snapshots,
          transcripts,
          source: options.source,
          readSessions: options.readSessions,
          readWorkspace: options.readWorkspace,
        })
      } else if (/^\/api\/top\/artifacts\/[a-f0-9]{64}$/.test(path)) {
        const bytes = await readTopFile(
          snapshots.values(),
          path.slice('/api/top/artifacts/'.length),
        ).catch(() => undefined)
        if (!bytes) {
          response.writeHead(404).end()
          return
        }
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': bytes.byteLength,
          'Content-Disposition': 'attachment',
        })
        response.end(request.method === 'HEAD' ? undefined : bytes)
      } else if (path === '/api/top') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            sequence,
            observedAt: Date.now(),
            reset: true,
            snapshots: [...snapshots.values()],
          }),
        )
      } else if (path === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        response.end(
          `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title || 'Live agents'}</title><link rel="stylesheet" href="/assets/styles.css"></head><body><div id="agent-workspace" data-mode="live" data-api="/api/top"${workflow} data-theme="dark"></div><script type="module" src="/assets/workspace-viewer.js"></script></body></html>`,
        )
      } else if (path.startsWith('/assets/')) {
        const file = await realpath(resolve(assets, decodeURIComponent(path.slice(8))))
        if (!file.startsWith(assets + sep)) {
          response.writeHead(403).end()
          return
        }
        const kind = { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }[
          extname(file)
        ]
        if (!kind) {
          response.writeHead(404).end()
          return
        }
        response.writeHead(200, { 'Content-Type': kind })
        response.end(request.method === 'HEAD' ? undefined : await readFile(file))
      } else response.writeHead(404).end()
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: String(error) }))
    })
  })
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      clearInterval(reconcile)
      clearInterval(heartbeat)
      for (const watcher of watchers) watcher.close()
      // On close, finish a read in flight and read once more, so a record appended at settle reaches clients.
      await inFlight.catch(() => undefined)
      // A nested run can finish before the parent's watch event arrives.
      for (const root of roots) touched.add(root)
      await refresh().catch(() => undefined)
      closed = true
      if (scheduled) clearTimeout(scheduled)
      // The run is over for this viewer: say so, so a client stops instead of reconnecting.
      for (const client of clients) client.end('event: end\ndata: {}\n\n')
      const allRoots = new Set(roots)
      await Promise.all([...transcripts].map((update) => update(allRoots, true)))
      transcripts.clear()
      server.closeAllConnections()
      await new Promise<void>((done, reject) =>
        server.close((error) =>
          error && (!('code' in error) || error.code !== 'ERR_SERVER_NOT_RUNNING')
            ? reject(error)
            : done(),
        ),
      )
    })())
  try {
    await new Promise<void>((done, reject) => {
      server.once('error', reject)
      server.listen(options.port ?? 0, host, done)
    })
  } catch (error) {
    await close()
    throw error
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Web server has no TCP address')
  return { url: `http://${host.includes(':') ? `[${host}]` : host}:${address.port}/`, close }
}

/** CLI options stay on agent-runtime-top; the renderer is supplied by its installed owner. */
export async function runTopWeb(argv: readonly string[]) {
  const values = (flag: string) =>
    argv.flatMap((arg, i) => (arg === flag ? [argv[i + 1] ?? ''] : []))
  const roots = values('--root')
  const port = Number(values('--port')[0] ?? 0)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid --port')
  const web = await serveTopWeb({
    roots: roots.length ? roots : [process.cwd()],
    ...(values('--assets')[0] ? { assets: values('--assets')[0] } : {}),
    port,
    ...(values('--host')[0] ? { host: values('--host')[0] } : {}),
  })
  process.stdout.write(`${JSON.stringify({ event: 'ready', url: web.url, pid: process.pid })}\n`)
  const stop = () => {
    void web.close().catch((error: unknown) => {
      process.stderr.write(`${String(error)}\n`)
      process.exitCode = 1
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return web
}

/** A journal root holds one `<runId>/observer.jsonl` per retained run beside any workspace runs. */
async function loadRunsRoot(root: string, graphs: TopWebOptions['graphs']): Promise<TopSnapshot> {
  const workspace = loadTopSnapshot(root)
  // A run writes its spawn journal at begin and its observer journal after turn one; either makes it a card.
  const has = (runId: string, file: string) => existsSync(resolve(root, runId, file))
  const runIds = readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        (has(entry.name, 'observer.jsonl') || has(entry.name, 'spawn-journal.jsonl')),
    )
    .map((entry) => entry.name)
  if (!runIds.length) return workspace
  const runs = await Promise.all(
    runIds.map((runId) =>
      loadTopSnapshot(root, {
        runDir: resolve(root, runId),
        graphs,
        ...(has(runId, 'observer.jsonl') ? {} : { format: 'journal' as const }),
      }),
    ),
  )
  const diagnostics = [
    ...workspace.diagnostics,
    ...runs.flatMap((run, i) => run.diagnostics.map((d) => ({ ...d, runId: runIds[i] }))),
  ]
  const supervisors = [...workspace.supervisors, ...runs.flatMap((run) => run.supervisors)]
  return {
    ...workspace,
    supervisors,
    diagnostics,
    completeness: diagnostics.length ? 'partial' : 'complete',
    discovered: workspace.discovered + runIds.length,
    loaded: supervisors.length,
  }
}
