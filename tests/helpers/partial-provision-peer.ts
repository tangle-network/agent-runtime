import { createServer } from 'node:http'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { registry, runtimeCapabilities } from '../integration/fixtures/uncertain-create-protocol'
import { scriptedDriverBrain } from '../kernel/scripted-brain'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { coordinationProxy } from './coordination-proxy'
import { superviseForTest } from './runtime-with-test-brain'

/** Synthetic container coordinates for this loopback peer only; no capture runs here. */
const CAPTURE_PROOF = {
  hostId: 'local-http-peer',
  containerId: 'a'.repeat(64),
  imageId: `sha256:${'b'.repeat(64)}`,
  bundleRevision: 'c'.repeat(40),
  bundleChecksum: `sha256:${'d'.repeat(64)}`,
}
const SPENT = "The keyed create's recorded project is unavailable; use a new key"

/** Deferred inline mounts, so the Sandbox SDK writes them on the box's first runtime call. */
export const FILES = ['inputs/commission.md', 'inputs/sources/handoff.md'].map((path) => ({
  path,
  resource: { kind: 'inline' as const, name: path, content: `# ${path}\nlocal evidence\n` },
}))

/**
 * A local Sandbox from real-work-benchmark-20261202c:s1's records (spawn journal rows 67-182):
 * every keyed create makes a running box, the box's profile bundle claim is 404 and its file
 * batch write times out 504, so the SDK throws `PartialFailureError` 502
 * `PROFILE_FILES_MATERIALIZE_INTERRUPTED`. Deleting a box spends its create key: the same key is
 * then refused 409 `CREATION_RESULT_UNAVAILABLE`, never answered with a second box. With
 * `deleteFails`, every delete times out 504 and the box stands, so its key replays it.
 */
export async function partialProvisionPeer(
  options: { deleteFails?: boolean; hideRetirement?: boolean } = {},
) {
  const requests: string[] = []
  const creates: string[] = []
  // How Sandbox answered each create, in order.
  const outcomes: Array<'created' | 'idempotent_replay' | 'refused'> = []
  const deletes: string[] = []
  const boxes = new Map<string, { key: string; metadata: unknown; deleted: boolean }>()
  const spent = new Set<string>()
  // One address for every supervisor process of the run, as a restarted coordinator keeps its own.
  const proxy = await coordinationProxy()
  let url = ''
  const boxInfo = (id: string, outcome: 'created' | 'idempotent_replay') => ({
    id,
    status: 'running',
    filesystemIncarnationId: `incarnation-${id}`,
    filesystemIncarnationProvenance: 'fresh',
    filesystemIncarnationReadiness: 'ready',
    metadata: boxes.get(id)?.metadata,
    connection: { runtimeUrl: url },
    captureProof: CAPTURE_PROOF,
    createReceipt: { outcome, idempotencyKeyApplied: true, captureProof: CAPTURE_PROOF },
    createdAt: new Date().toISOString(),
  })
  const server = createServer(async (request, response) => {
    let text = ''
    for await (const chunk of request) text += chunk
    const path = new URL(request.url ?? '/', 'http://peer').pathname
    // A supervisor says where its coordination server listens, and gets the address that stays.
    if (path.startsWith('/fixture/coordinator/')) {
      proxy.forwardTo(Number(path.split('/').at(-1)))
      return response.end(`${proxy.url}/partial`)
    }
    requests.push(`${request.method} ${path}`)
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(body))
    }
    if (path === '/v1/backends') return json(200, registry)
    if (path === '/v1/capabilities') return json(200, {})
    if (path === '/v1/sandboxes' && request.method === 'POST') {
      const key = String(request.headers['idempotency-key'] ?? '')
      creates.push(key)
      if (spent.has(key)) {
        outcomes.push('refused')
        return json(409, {
          error: { code: 'CREATION_RESULT_UNAVAILABLE', message: SPENT, retryable: false },
        })
      }
      const prior = [...boxes].find(([, box]) => box.key === key && !box.deleted)
      if (prior) {
        outcomes.push('idempotent_replay')
        return json(200, boxInfo(prior[0], 'idempotent_replay'))
      }
      const id = `sandbox-${boxes.size + 1}`
      const input: { metadata?: unknown } = text ? JSON.parse(text) : {}
      boxes.set(id, { key, metadata: input.metadata, deleted: false })
      outcomes.push('created')
      return json(200, boxInfo(id, 'created'))
    }
    if (path === '/v1/sandboxes') {
      const live = [...boxes].filter(([, box]) => !box.deleted)
      return json(200, { sandboxes: live.map(([id]) => boxInfo(id, 'idempotent_replay')) })
    }
    const match = path.match(/^\/v1\/sandboxes\/([^/]+)(?:\/runtime(.*))?$/u)
    if (match === null) return json(404, { error: { code: 'NOT_FOUND', message: 'No route' } })
    const id = decodeURIComponent(match[1]!)
    const box = boxes.get(id)
    const runtime = match[2]
    if (runtime === '/capabilities')
      return json(200, {
        ...runtimeCapabilities,
        nativeSessionCaptureVersion: 2,
        nativeSessionCaptureHarnesses: ['opencode'],
      })
    if (runtime === '/agents/profile-bundle/claim')
      return json(404, { error: { code: 'NOT_FOUND', message: 'Not found' } })
    // Every other in-box call is the profile's file delivery: it never answers in time.
    if (runtime !== undefined)
      return json(504, {
        error: { code: 'TIMEOUT', message: 'Request timed out after 30000ms', retryable: true },
      })
    if (box && request.method === 'DELETE') {
      deletes.push(id)
      if (options.deleteFails)
        return json(504, {
          error: { code: 'TIMEOUT', message: 'Request timed out after 30000ms', retryable: true },
        })
      box.deleted = true
      spent.add(box.key)
      return json(200, { id, outcome: 'destroyed', removal: 'complete' })
    }
    if (options.hideRetirement && box?.deleted && request.method === 'GET')
      return json(403, { error: { code: 'FORBIDDEN', message: 'Cannot observe allocation' } })
    if (box && !box.deleted) return json(200, boxInfo(id, 'idempotent_replay'))
    return json(404, { error: { code: 'NOT_FOUND', message: 'Sandbox not found' } })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing HTTP boundary')
  url = `http://127.0.0.1:${address.port}`
  const provider = partialProvisionProvider(url)
  // The boxes that were never deleted.
  const standing = () => [...boxes].flatMap(([id, box]) => (box.deleted ? [] : [id]))
  const close = async () => {
    await proxy.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { url, close, provider, requests, creates, outcomes, deletes, standing }
}

/** The real Sandbox SDK behind the Tangle provider, talking to the peer at `url`. */
function partialProvisionProvider(url: string): AgentEnvironmentProvider {
  return createTangleProvider({
    client: new Sandbox({
      apiKey: 'offline-not-a-secret',
      baseUrl: url,
      platformUrl: url,
      trustLocalCliAuth: false,
      directExec: false,
    }),
    requireNativeSessionCapture: true,
    readyTimeoutMs: 2_000,
  })
}

/** A root that spawns one worker whose profile mounts {@link FILES} on the peer's Sandbox. */
export async function superviseProvisionedWorker(options: {
  readonly url: string
  readonly runDir: string
  readonly maxAttempts: number
  readonly maxCauseFailures?: number
}): Promise<void> {
  const { runDir, maxAttempts, maxCauseFailures } = options
  const provider = partialProvisionProvider(options.url)
  const worker = testAgentProfile('worker', {
    tools: runtimeToolDeclarations('stop'),
    resources: { files: FILES },
  })
  const root = testAgentProfile('root', {
    harness: 'cli-base',
    tools: runtimeToolDeclarations('spawn_worker'),
  })
  await superviseForTest(root, 'Delegate.', {
    runDir,
    runId: 'root',
    backend: { backend: 'provider', provider },
    budget: { maxIterations: 8, maxTokens: 100 },
    perWorker: { maxIterations: 3, maxTokens: 20 },
    // Room for the key to be resent and a new key opened, as s1 did over eight attempts.
    driverRetry: {
      maxAttempts,
      ...(maxCauseFailures === undefined ? {} : { maxCauseFailures }),
      initialBackoffMs: 0,
      maxBackoffMs: 0,
      transientOutageMs: 0,
    },
    coordination: {
      authentication: {
        signingKeys: { activeKeyId: 'test', keys: { test: 'partial-provision-'.repeat(3) } },
      },
      publicUrl: async ({ port }: { port: number }) =>
        (await fetch(`${options.url}/fixture/coordinator/${port}`)).text(),
    },
    finalizer: () => ({ finalizedBy: 'root' }),
    brain: scriptedDriverBrain([
      {
        toolCalls: [
          {
            name: 'spawn_worker',
            arguments: { profile: worker, task: 'Read the evidence.', key: 'worker' },
          },
        ],
      },
      { content: 'waiting for the worker' },
      { content: 'done' },
    ]),
  })
}

/** What the run's journal says of that worker: its own tree, its attempts and its settlement. */
export async function provisionedWorkerRecord(runDir: string) {
  const journal = createFileRunContext(runDir).journal
  const parent = (await journal.loadTree('root')) ?? []
  const spawn = parent.find((event) => event.kind === 'spawned' && event.key === 'worker')
  if (spawn?.kind !== 'spawned' || !spawn.ownedTreeRoot) throw new Error('worker was not admitted')
  const nested = (await journal.loadTree(spawn.ownedTreeRoot)) ?? []
  const attempts = nested.filter((event) => event.kind === 'driver-attempt')
  const settled = parent.find((event) => event.kind === 'settled' && event.id === spawn.id)
  return { nested, attempts, settled }
}
