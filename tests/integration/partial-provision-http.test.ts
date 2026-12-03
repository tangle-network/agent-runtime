import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { parseErrorResponse, Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { startRetainedRun } from '../../src/runtime/retained-run-start'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { runDriverWithRetry } from '../../src/runtime/supervise/driver-retry'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { coordinationProxy } from '../helpers/coordination-proxy'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { scriptedDriverBrain } from '../kernel/scripted-brain'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { registry, runtimeCapabilities } from './fixtures/uncertain-create-protocol'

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
const FILES = ['inputs/commission.md', 'inputs/sources/handoff.md'].map((path) => ({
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
async function partialProvisionPeer(
  options: { deleteFails?: boolean; hideRetirement?: boolean } = {},
) {
  const requests: string[] = []
  const creates: string[] = []
  // How Sandbox answered each create, in order.
  const outcomes: Array<'created' | 'idempotent_replay' | 'refused'> = []
  const deletes: string[] = []
  const boxes = new Map<string, { key: string; metadata: unknown; deleted: boolean }>()
  const spent = new Set<string>()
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
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing HTTP boundary')
  url = `http://127.0.0.1:${address.port}`
  const provider = createTangleProvider({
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
  // The boxes that were never deleted.
  const standing = () => [...boxes].flatMap(([id, box]) => (box.deleted ? [] : [id]))
  return { provider, requests, creates, outcomes, deletes, standing }
}

/** The SDK's partial provision, found in a cause chain. */
function partialProvision(error: unknown): object | undefined {
  for (let link = error, steps = 0; link && typeof link === 'object' && steps < 12; steps++) {
    if (Reflect.get(link, 'code') === 'PROFILE_FILES_MATERIALIZE_INTERRUPTED') return link
    link = Reflect.get(link, 'cause')
  }
  return undefined
}

/** The id of the box the provider's `cleanupHandle` hands back, found anywhere in a cause chain. */
function handedBack(error: unknown): unknown {
  const queue: unknown[] = [error]
  for (let steps = 0; queue.length > 0 && steps < 24; steps++) {
    const link = queue.shift()
    if (!link || typeof link !== 'object') continue
    const handle: unknown = Reflect.get(link, 'cleanupHandle')
    if (handle && typeof handle === 'object') return Reflect.get(handle, 'id')
    const errors: unknown = Reflect.get(link, 'errors')
    if (Array.isArray(errors)) queue.push(...errors)
    queue.push(Reflect.get(link, 'cause'))
  }
  return undefined
}

/** One retained turn on `provider` under the key `partial-provision`, retried by the driver. */
async function driveRetainedTurn(
  provider: AgentEnvironmentProvider,
  directory: string,
  maxAttempts: number,
) {
  const records: DriverAttemptRecord[] = []
  let failure: unknown
  try {
    await runDriverWithRetry({
      async drive() {
        await startRetainedRun({
          provider,
          environment: {
            idempotencyKey: 'partial-provision',
            profile: testAgentProfile('worker', { resources: { files: FILES } }),
          },
          turn: { turnId: 'partial-turn', prompt: 'Read local evidence.' },
          materializationTimeoutMs: 30_000,
          journalRoot: join(directory, 'admissions'),
          onAdmission: async () => {},
        })
      },
      progress: () => ({ poolTokensSpent: 0, settledCount: 0, submitted: false }),
      budget: () => ({
        tokensLeft: 100,
        tokensKnown: true,
        cacheBreakdownKnown: true,
        usdLeft: 0,
        usdCapped: false,
        usdKnown: true,
        iterationsLeft: maxAttempts,
        deadlineMs: 0,
        reservedTokens: 0,
      }),
      signal: AbortSignal.timeout(100_000),
      policy: { initialBackoffMs: 1, maxBackoffMs: 1, transientOutageMs: 0, maxAttempts },
      async onAttempt(record) {
        records.push(record)
      },
    })
  } catch (error) {
    failure = error
  }
  return { records, failure }
}

it('a partial provision stops its turn without resending the spent key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'partial-provision-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const peer = await partialProvisionPeer()
  const { records, failure } = await driveRetainedTurn(peer.provider, directory, 4)
  console.info('partial provision driver boundary', { requests: peer.requests, records })

  // The created box was deleted, which spent its key, and that key was never sent again.
  expect(peer.creates).toEqual(['partial-provision'])
  expect(peer.deletes).toEqual(['sandbox-1'])
  // Started directly, the turn's failure is the SDK's own error, with no retained wrapper.
  expect(records).toMatchObject([
    { attempt: 1, classification: 'terminal', stop: 'terminal-error' },
  ])
  expect(partialProvision(failure)).toMatchObject({ status: 502 })
}, 120_000)

it('a partial provision whose delete failed replays its box under the same key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'partial-provision-kept-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const peer = await partialProvisionPeer({ deleteFails: true })
  const { records, failure } = await driveRetainedTurn(peer.provider, directory, 2)
  console.info('partial provision kept box', { requests: peer.requests, records })

  // The provider's delete failed, so it wrapped the partial provision in an AggregateError that
  // carries the box. The turn was sent again under the same key and Sandbox replayed that box:
  // there was no second box and no refusal, and nothing deleted it.
  expect(records[0]?.error).toContain('validation and cleanup both failed')
  expect(records).toMatchObject([
    { attempt: 1, classification: 'transient' },
    { attempt: 2, classification: 'transient' },
  ])
  expect(peer.creates).toEqual(['partial-provision', 'partial-provision'])
  expect(peer.outcomes).toEqual(['created', 'idempotent_replay'])
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(peer.standing()).toEqual(['sandbox-1'])
  // The failure still hands the caller that box.
  expect(partialProvision(failure)).toMatchObject({ status: 502 })
  expect(handedBack(failure)).toBe('sandbox-1')
}, 120_000)

it('a partial provision whose box still stands keeps its key', async () => {
  const records: DriverAttemptRecord[] = []
  let drives = 0
  let failure: unknown
  try {
    await runDriverWithRetry({
      async drive() {
        drives += 1
        // The Tangle provider hands back a box it replayed rather than created; the key replays it.
        throw Object.assign(
          parseErrorResponse(
            502,
            JSON.stringify({
              error: 'Sandbox sandbox-1 is RUNNING but INCOMPLETELY PROVISIONED',
              code: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED',
            }),
          ),
          { cleanupHandle: { id: 'sandbox-1' } },
        )
      },
      progress: () => ({ poolTokensSpent: 0, settledCount: 0, submitted: false }),
      budget: () => ({
        tokensLeft: 100,
        tokensKnown: true,
        cacheBreakdownKnown: true,
        usdLeft: 0,
        usdCapped: false,
        usdKnown: true,
        iterationsLeft: 2,
        deadlineMs: 0,
        reservedTokens: 0,
      }),
      signal: AbortSignal.timeout(30_000),
      policy: { initialBackoffMs: 1, maxBackoffMs: 1, transientOutageMs: 0, maxAttempts: 2 },
      async onAttempt(record) {
        records.push(record)
      },
    })
  } catch (error) {
    failure = error
  }

  // Nothing was retired, so the turn is sent again under its key instead of stopping.
  expect(failure).toBeDefined()
  expect(drives).toBe(2)
  expect(records[0]).toMatchObject({ attempt: 1, classification: 'transient' })
}, 60_000)

it.each(['fails', 'is absent'] as const)(
  'a partial provision at dispatch keeps the key of a box whose destroy %s',
  async (destroy) => {
    const directory = await mkdtemp(join(tmpdir(), 'partial-provision-dispatch-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const base = durableRetainedProvider(join(directory, 'provider.json'))
    const creates: string[] = []
    const destroys: string[] = []
    // Without native capture the Tangle provider ignores a failed capabilities read at create,
    // and the SDK delivers the files again on the box's next runtime call: the dispatch.
    const provider: AgentEnvironmentProvider = {
      ...base,
      async create(input) {
        creates.push(input.idempotencyKey!)
        const environment = await base.create(input)
        const box: AgentEnvironment = {
          ...environment,
          // The first create made the box; the same key then replays it.
          creation: creates.length === 1 ? 'created' : 'replayed',
          async dispatch() {
            throw parseErrorResponse(
              502,
              JSON.stringify({
                error: `Sandbox ${environment.id} is RUNNING but INCOMPLETELY PROVISIONED`,
                code: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED',
              }),
            )
          },
          async destroy() {
            destroys.push(environment.id)
            throw new Error('Request timed out after 30000ms')
          },
        }
        if (destroy === 'is absent') Reflect.deleteProperty(box, 'destroy')
        return box
      },
    }
    const { records, failure } = await driveRetainedTurn(provider, directory, 2)

    // Runtime did not destroy the box it created and kept the replayed one, so neither attempt
    // spent the key: the turn was sent again under it instead of stopping.
    expect(creates).toEqual(['partial-provision', 'partial-provision'])
    expect(destroys).toEqual(destroy === 'fails' ? ['environment-partial-provision'] : [])
    expect(records[0]?.error).toContain('INCOMPLETELY PROVISIONED')
    expect(records).toMatchObject([
      { attempt: 1, classification: 'transient' },
      { attempt: 2, classification: 'transient' },
    ])
    expect(partialProvision(failure)).toMatchObject({ status: 502 })
  },
  60_000,
)

/** A root that spawns one worker whose profile mounts {@link FILES} on `peer`'s Sandbox. */
async function superviseWorker(
  peer: Awaited<ReturnType<typeof partialProvisionPeer>>,
  prefix: string,
  maxAttempts = 4,
  maxCauseFailures?: number,
) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runDir = join(directory, 'run')
  const proxy = await coordinationProxy()
  onTestFinished(() => proxy.close())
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
    backend: { backend: 'provider', provider: peer.provider },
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
      publicUrl: ({ port }: { port: number }) => {
        proxy.forwardTo(port)
        return `${proxy.url}/partial`
      },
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
  const journal = createFileRunContext(runDir).journal
  const parent = (await journal.loadTree('root')) ?? []
  const spawn = parent.find((event) => event.kind === 'spawned' && event.key === 'worker')
  if (spawn?.kind !== 'spawned' || !spawn.ownedTreeRoot) throw new Error('worker was not admitted')
  const nested = (await journal.loadTree(spawn.ownedTreeRoot)) ?? []
  const attempts = nested.filter((event) => event.kind === 'driver-attempt')
  const settled = parent.find((event) => event.kind === 'settled' && event.id === spawn.id)
  console.info(
    `${prefix} worker settlement`,
    JSON.stringify({ requests: peer.requests, parent: parent.map(({ kind }) => kind), attempts }),
  )
  return { nested, attempts, settled }
}

it('a worker whose box is partially provisioned settles down as infrastructure', async () => {
  const peer = await partialProvisionPeer()
  const { attempts, settled } = await superviseWorker(peer, 'partial-provision-worker-', 1)

  // One create per key, and no key after the first: the spent attempt stops at its refusal.
  expect(peer.creates).toHaveLength(1)
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(attempts).toMatchObject([
    { record: { attempt: 1, classification: 'terminal', pendingCause: 'request-rejected' } },
  ])
  // The platform owns it, with the Sandbox code and status, and it is infrastructure.
  expect(settled).toMatchObject({
    status: 'down',
    infra: true,
    failure: {
      code: 'request-rejected',
      owner: 'platform',
      providerCode: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED',
      providerStatus: 502,
    },
  })
  expect(settled).toHaveProperty('failure.cause', expect.stringContaining('INCOMPLETELY'))
}, 180_000)

it.each([
  { bound: 'worker attempts', maxAttempts: 2, maxCauseFailures: undefined },
  { bound: 'authored cause ceiling', maxAttempts: 4, maxCauseFailures: 2 },
])(
  'an identified and retired partial allocation is retried under a fresh key within the $bound',
  async ({ maxAttempts, maxCauseFailures }) => {
    const peer = await partialProvisionPeer()
    const { attempts, nested, settled } = await superviseWorker(
      peer,
      'partial-provision-fresh-',
      maxAttempts,
      maxCauseFailures,
    )

    expect(peer.outcomes).toEqual(['created', 'created'])
    expect(new Set(peer.creates).size).toBe(2)
    expect(peer.deletes).toEqual(['sandbox-1', 'sandbox-2'])
    expect(peer.standing()).toEqual([])
    const intents = nested.flatMap((event) =>
      event.kind === 'execution-admitted' && event.admission.phase === 'intent'
        ? [event.admission.idempotencyKey]
        : [],
    )
    expect(intents).toEqual(peer.creates)
    expect(nested.filter((event) => event.kind === 'execution-abandoned')).toMatchObject([
      { pendingCause: 'request-rejected', outcome: 'stopped' },
    ])
    expect(attempts).toHaveLength(2)
    expect(settled).toMatchObject({
      status: 'down',
      infra: true,
      failure: { owner: 'platform', providerCode: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED' },
    })
  },
  180_000,
)

it('a failed lookup of a partial allocation cannot authorize its replacement', async () => {
  const peer = await partialProvisionPeer({ hideRetirement: true })
  const { attempts, nested, settled } = await superviseWorker(peer, 'partial-provision-unknown-', 2)
  expect(peer.requests).toContain('GET /v1/sandboxes/sandbox-1')
  expect(peer.outcomes).toEqual(['created'])
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(nested.filter((event) => event.kind === 'execution-abandoned')).toEqual([])
  expect(attempts).toHaveLength(1)
  expect(settled).toMatchObject({ status: 'down', infra: true })
}, 180_000)

it('a worker resends only the partially provisioned box its failed delete kept', async () => {
  const peer = await partialProvisionPeer({ deleteFails: true })
  const { nested, attempts, settled } = await superviseWorker(peer, 'partial-provision-kept-')

  // Every resend carried the first key and Sandbox replayed the first box: no second box, no
  // new key, no refusal. The provider's one failed delete is the only delete, so the box stands.
  expect(peer.creates.length).toBeGreaterThan(1)
  expect(new Set(peer.creates).size).toBe(1)
  const replays = peer.creates.slice(1).map(() => 'idempotent_replay')
  expect(peer.outcomes).toEqual(['created', ...replays])
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(peer.standing()).toEqual(['sandbox-1'])
  expect(attempts[0]).toMatchObject({ record: { attempt: 1, classification: 'transient' } })
  expect(attempts[0]).toHaveProperty('record.error', expect.stringContaining('cleanup both failed'))
  expect(nested.filter((event) => event.kind === 'execution-abandoned')).toEqual([])
  // The same write-batch timeout ends every attempt, so the driver stops on the repeated cause, a
  // definitive refusal of the intent rather than one still in doubt (driver-executor.ts).
  expect(attempts.at(-1)).toMatchObject({
    record: { stop: 'repeated-failure', pendingCause: 'transport' },
  })
  // The settlement is the platform's infrastructure failure and names the box that still stands.
  expect(settled).toMatchObject({
    status: 'down',
    infra: true,
    failure: { code: 'transport', owner: 'platform' },
  })
  expect(settled).toHaveProperty(
    'failure.cause',
    expect.stringContaining('Sandbox sandbox-1 is RUNNING but INCOMPLETELY PROVISIONED'),
  )
}, 180_000)
