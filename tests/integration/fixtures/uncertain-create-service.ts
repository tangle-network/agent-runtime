import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import {
  type AgentRunModelChangeCapability,
  AgentRunSteerControlRequestSchema,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { writeAtomicDurableFile } from '../../../src/runtime/supervise/durable-file'
import { runFixtureProcess } from '../../helpers/fixture-process'
import { managedGrantService } from './managed-hand-in-grants'
import { managedNativeTurns } from './managed-hand-in-native'
import {
  attachments,
  digest,
  durableBytes,
  encodeFrame,
  localUrl,
  type NativeRun,
  nativeEventFile,
  object,
  publicCreateMaterial,
  record,
  registry,
  runtimeCapabilities,
  type Scenario,
  type ServiceState,
  secretProfileReceipt,
  sha256Bytes,
  terminal,
} from './uncertain-create-protocol'

const directory = process.argv[2]!
const scenario = process.argv[3] as Scenario
const managed = scenario.startsWith('managed-')
const reviewable = managed || scenario === 'json-returned-worker'
const steerAcceptedChild = scenario === 'accepted' && process.argv[4] === '--steer-accepted-child'
// The capacity case's outage, set by its test through control before the first environment read.
// Each phase it names is refused from that phase's own first read: acquisition's environment
// reads, and observation's event-stream and exact-result reads. No frame reaches the run during an
// observation outage, so none reopens its window.
type CapacityPhase = 'acquisition' | 'observation'
// `capacity` refuses a create because no host has room. `keyed` answers the way Sandbox answers a
// key whose existence probe failed: that probe's refusal first, then "recovery in progress" while
// the reconciler holds the key.
type CreateRefusal = 'capacity' | 'keyed'
let capacityOutage:
  | { ms: number; retryAfterSeconds: number; phases: CapacityPhase[]; refusal: CreateRefusal }
  | undefined
const outageSince: Partial<Record<CapacityPhase, number>> = {}
const probedKeys = new Set<string>()
let observationStreamed = false
let rootReadOutage = false
let rootStartup:
  | {
      seatGranted: boolean
      placement: PromiseWithResolvers<void>
      firstTool: PromiseWithResolvers<void>
    }
  | undefined
const ledger = join(directory, 'service-ledger.jsonl')
const stopping = new AbortController()
const staged = new Map<string, NonNullable<AgentRunModelChangeCapability['selection']>>()

let releaseSteeredRun!: () => void
const steeredRunCanSubmit = new Promise<void>((resolve) => {
  releaseSteeredRun = resolve
})
const state: ServiceState = {
  scenario,
  createStatus: scenario === 'create-503' ? 503 : 408,
  finish: false,
  cancelEffect: scenario === 'cancel-requested' ? 'cancel_requested' : 'unknown',
  lost: [],
  routes: {},
  boxes: [],
  provisions: [],
  runs: [],
  requests: [],
  failures: [],
}
// Synthetic public container coordinates belong only to this loopback service. They do not
// claim a real transcript or complete capture; these cases stop at execution admission.
const captureProof = {
  hostId: 'local-http-fixture',
  containerId: 'a'.repeat(64),
  imageId: `sha256:${'b'.repeat(64)}`,
  bundleRevision: 'c'.repeat(40),
  bundleChecksum: `sha256:${'d'.repeat(64)}`,
}
let origin = ''
const serviceStartedAt = new Date().toISOString()
const reviewIncarnations = new Map<string, string>()
const stoppedBoxes = new Set<string>()
const resumedBoxes = new Set<string>()
const managedGrants = managedGrantService(note, json)
const managedTurns = managedNativeTurns(directory, tool, note)
let holdAuthorReviewLookup = false
let rejectStopFor: string | undefined
let rejectDeleteFor: string | undefined
let reviewStop: ReturnType<typeof Promise.withResolvers<void>> | undefined
let remainingReviewRefusals = 0
let fullReviewHost: string | undefined
let firstReviewRefusal: PromiseWithResolvers<void> | undefined
let switchedReturn:
  | { stage: 'preflight' | 'provider-get' | 'dispatch'; source: string; reported: string }
  | undefined
let identityReply: PromiseWithResolvers<void> | undefined
const holds = new Set<ServerResponse>()
const subscriptionClosed = Promise.withResolvers<void>()
const pendingGrandchildCreates = new Map<ServerResponse, string>()
const nativeActions = new Map<string, Promise<void>>()
const sessions = new Map<
  string,
  { backend: Record<string, unknown>; receipt?: string; publicDigest?: unknown }
>()
let signalChildObservation!: () => void
const childObservation = new Promise<void>((resolve) => {
  signalChildObservation = resolve
})
const acceptedSubscribers = new Map<string, Set<ServerResponse>>()
const exactSubscribers = new WeakSet<ServerResponse>()
const observedResults = new Map<string, { received: Promise<void>; observed: () => void }>()
const observedReplays = new Map<string, { received: Promise<void>; observed: () => void }>()
function startAction(run: NativeRun): void {
  const action = act(run)
  nativeActions.set(run.executionId, action)
  void action.catch((error) => {
    state.failures.push(String(error))
    note('fixture-failure', { error: String(error) })
  })
}
function note(kind: string, data: Record<string, unknown> = {}): void {
  const row = { kind, at: new Date().toISOString(), ...data }
  // These synthetic refusals are observed over HTTP. Flushing each one to disk before the
  // reply can exhaust the SDK's create deadline and simulate transport loss instead.
  if (kind === 'capacity-create-refused')
    appendFileSync(ledger, `${JSON.stringify(row)}\n`, { mode: 0o600 })
  else record(ledger, row)
  state.requests.push(row)
}
function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}
function jsonError(response: ServerResponse, status: number, error: object): void {
  json(response, status, { error })
}
async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = ''
  for await (const chunk of request) {
    text += chunk
    if (text.length > 2_000_000) throw new Error('request too large')
  }
  return text ? object(JSON.parse(text)) : {}
}
function boxInfo(id: string, outcome: 'created' | 'idempotent_replay' = 'idempotent_replay') {
  return {
    id,
    status: stoppedBoxes.has(id) ? 'stopped' : 'running',
    filesystemIncarnationId: reviewIncarnations.get(id) ?? `incarnation-${id}`,
    filesystemIncarnationProvenance: 'fresh',
    filesystemIncarnationReadiness: 'ready',
    metadata: state.boxes.find((box) => box.id === id)?.metadata,
    connection: { runtimeUrl: origin },
    ...(scenario.startsWith('dispatch-')
      ? {
          captureProof,
          createReceipt: { outcome, idempotencyKeyApplied: true, captureProof },
        }
      : {}),
    ...(managed && { proxySecretReceipt: managedGrants.receipt(id) }),
    createdAt: reviewable ? serviceStartedAt : new Date().toISOString(),
  }
}
/** Publish the declared revision outside the stopped box, using the SDK's exact-file receipt. */
function publishReviewDraft(id: string, retain: unknown) {
  const request = object(retain)
  if (request.publication !== true || JSON.stringify(request.paths) !== '["draft.json"]') {
    throw new Error('Unexpected retained review paths')
  }
  const run = state.runs.findLast((entry) => entry.environmentId === id)
  if (!run || run.status !== 'completed') throw new Error('No completed turn to publish')
  const source = readFileSync(join(directory, id, 'draft.json'))
  const sha = sha256Bytes(source)
  const runId = run.executionId
  const workspaceSnapshot = sha256Bytes(JSON.stringify([id, runId, 'draft.json', sha]))
  const sessionId = 'restored-' + workspaceSnapshot
  const target = join(directory, 'published', runId, sessionId, 'workspace', 'files')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'draft.json'), source, { flag: 'wx' })
  const stored = readFileSync(join(target, 'draft.json'))
  return {
    runId,
    sandboxId: id,
    sourceCreatedAt: serviceStartedAt,
    filesystemIncarnationId: reviewIncarnations.get(id),
    workspaceSnapshot,
    files: [
      {
        runId,
        sandboxId: id,
        workspaceSnapshot,
        sessionId,
        sourcePath: 'draft.json',
        path: 'workspace/files/draft.json',
        sourceKind: 'regular',
        preserved: true,
        sourceSha256: 'sha256:' + sha,
        storedSha256: 'sha256:' + sha256Bytes(stored),
        sourceBytes: source.length,
        storedBytes: stored.length,
        etag: '"' + sha256Bytes(stored) + '"',
      },
    ],
  }
}
function writeFrames(
  response: ServerResponse,
  frames: Array<{ type: string; data: object }>,
  offset = 0,
): void {
  frames.forEach((frame, index) => {
    response.write(encodeFrame(frame, offset + index + 1))
  })
}
function sse(
  response: ServerResponse,
  frames: Array<{ type: string; data: object }> | Buffer,
): void {
  if (!response.headersSent)
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  if (Buffer.isBuffer(frames)) response.end(frames)
  else {
    writeFrames(response, frames)
    response.end()
  }
}
function subscribeAccepted(run: NativeRun, response: ServerResponse, exactResult: boolean): void {
  if (exactResult) exactSubscribers.add(response)
  const subscribers = acceptedSubscribers.get(run.executionId) ?? new Set<ServerResponse>()
  acceptedSubscribers.set(run.executionId, subscribers)
  subscribers.add(response)
  response.on('close', () => {
    subscribers.delete(response)
    if (subscribers.size === 0) acceptedSubscribers.delete(run.executionId)
    // A lost coordinator connection does not cancel the independent native execution.
  })
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  writeFrames(response, terminal(run, scenario).slice(0, 1))
  note('healthy-stream-open', { executionId: run.executionId, environmentId: run.environmentId })
  if (steerAcceptedChild && !exactResult && runProfile(run).name === 'delivered-leaf')
    signalChildObservation()
}
function flushAccepted(run: NativeRun): void {
  if (scenario !== 'accepted' || run.status !== 'completed') return
  const subscribers = acceptedSubscribers.get(run.executionId)
  if (!subscribers) return
  const finish = (response: ServerResponse) => {
    if (response.destroyed || response.writableEnded) return
    // IDs 2 and 3 are the same canonical result/done positions as a completed replay.
    writeFrames(response, terminal(run, scenario).slice(1), 1)
    response.end()
    run.terminalReads += 1
  }
  const exact = [...subscribers].filter((response) => exactSubscribers.has(response))
  for (const response of subscribers) if (!exactSubscribers.has(response)) finish(response)
  // The coordinator acknowledges the consumer advancing past done, not elapsed socket time.
  void observedReplays.get(run.executionId)!.received.then(() => exact.forEach(finish))
  acceptedSubscribers.delete(run.executionId)
  note('healthy-stream-completed', {
    executionId: run.executionId,
    environmentId: run.environmentId,
  })
}
function rootReadUnavailable(run: NativeRun, response: ServerResponse): boolean {
  if (!rootReadOutage || runProfile(run).name !== 'root') return false
  note('root-read-timeout', {
    environmentId: run.environmentId,
    executionId: run.executionId,
    status: 504,
  })
  jsonError(response, 504, {
    code: 'TIMEOUT',
    message: 'Request timed out after 30000ms',
    retryable: true,
  })
  return true
}
async function replay(
  run: NativeRun,
  response: ServerResponse,
  exactResult = false,
): Promise<void> {
  if ((scenario === 'accepted' || scenario.startsWith('dispatch-')) && run.status === 'running') {
    subscribeAccepted(run, response, exactResult)
    return
  }
  if (run.status === 'running' && nativeActions.has(run.executionId))
    await nativeActions.get(run.executionId)
  if (run.status === 'running') {
    jsonError(response, 408, {
      code: 'FIXTURE_OBSERVATION_UNKNOWN',
      message: 'exact execution remains unresolved',
    })
    return
  }
  if (scenario.endsWith('-incomplete') && !exactResult) {
    subscribeAccepted(run, response, exactResult)
    return
  }
  if (scenario === 'json-observation-429' && !exactResult)
    return sse(response, terminal(run, scenario).slice(0, 1))
  const replay = observedReplays.get(run.executionId)
  if (replay && exactResult) await replay.received
  // SQL's observation starts only once the exact-result client has consumed the real result.
  if (!exactResult) await observedResults.get(run.executionId)?.received
  run.terminalReads += 1
  sse(
    response,
    (scenario.startsWith('trace-tree-') && run.processResult?.exitCode === 0) ||
      scenario.startsWith('json-observation-long-')
      ? readFileSync(join(directory, nativeEventFile(run.executionId)))
      : terminal(run, scenario),
  )
  // A completed old invocation loses its environment before the next invocation starts.
  if (scenario === 'older-lost' && run.environmentId === 'box-1') state.lost.push('box-1')
}
async function proxy(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
  const key = url.pathname.split('/')[2]!
  const target = state.routes[key]
  if (!target) {
    return json(response, 503, { error: 'coordinator not registered' })
  }
  const destination = localUrl(target)
  destination.pathname = url.pathname
  destination.search = url.search
  const data =
    request.method === 'GET' || request.method === 'HEAD'
      ? undefined
      : JSON.stringify(await body(request))
  const headers = Object.fromEntries(
    Object.entries(request.headers).filter(
      ([name]) => !['host', 'connection', 'content-length', 'transfer-encoding'].includes(name),
    ),
  ) as Record<string, string>
  const forwarded = await fetch(destination, {
    method: request.method,
    headers,
    body: data,
    signal: AbortSignal.timeout(10_000),
  })
  response.writeHead(forwarded.status, {
    'content-type': forwarded.headers.get('content-type') ?? 'application/json',
  })
  response.end(Buffer.from(await forwarded.arrayBuffer()))
}
async function tool(run: NativeRun, name: string, args: object): Promise<unknown> {
  const stored = state.boxes.find((box) => box.id === run.environmentId)
  const secrets = { ...stored?.env, ...object(run.backend.runtimeSecrets ?? {}) } as Record<
    string,
    string
  >
  const options = managed
    ? managedGrants.connection(
        run.environmentId,
        {
          ...stored?.backend,
          ...run.backend,
          runtimeAttachments: run.backend.runtimeAttachments ?? stored?.backend.runtimeAttachments,
        },
        state.routes,
      )
    : attachments(run.backend, secrets)[0]
  if (!options) throw new Error(`no runtime MCP attachment for ${run.executionId}`)
  const response = await fetch(localUrl(options.url), {
    method: 'POST',
    headers: {
      ...options.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `${run.executionId}:${name}`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(10_000),
  })
  const result = object(await response.json())
  note('mcp-call', {
    environmentId: run.environmentId,
    executionId: run.executionId,
    name,
    arguments: args,
    status: response.status,
    result,
  })
  if (rootStartup && runProfile(run).name === 'root') rootStartup.firstTool.resolve()
  if (!response.ok || result.error || object(result.result).isError)
    throw new Error(`MCP ${name} refused: ${JSON.stringify(result)}`)
  return result.result
}
// The SDK posts text parts as UTF-8 bytes encoded in base64 to /agents/run/stream.
function readTextPrompt(parts: unknown): string {
  if (!Array.isArray(parts)) throw new Error('Missing sandbox prompt parts')
  return parts
    .map((part) => {
      const row = object(part)
      if (row.type !== 'text' || typeof row.text !== 'string')
        throw new Error('Expected a text prompt part')
      return Buffer.from(row.text, 'base64').toString('utf8')
    })
    .join('\n')
}

function runProfile(run: NativeRun): Record<string, unknown> {
  return object(
    run.backend.profile ?? state.boxes.find((box) => box.id === run.environmentId)?.backend.profile,
  )
}
async function act(run: NativeRun): Promise<void> {
  if (run.actionStarted) return
  run.actionStarted = true
  const profile = runProfile(run)
  if (managed)
    await managedTurns.act(
      run,
      String(profile.name),
      scenario.startsWith('managed-owner-loss'),
      scenario === 'managed-account-exhausted',
      scenario === 'managed-owner-loss-during-return',
    )
  if (
    scenario.startsWith('json-') ||
    scenario.startsWith('trace-') ||
    scenario === 'sql-conformance'
  ) {
    const startedAt = Date.now()
    let cwd = directory
    let args = [
      join(import.meta.dirname, 'json-worker.mjs'),
      String(profile.name),
      scenario,
      JSON.stringify({ executionId: run.executionId, sessionId: run.sessionId }),
    ]
    if (scenario === 'json-returned-worker') {
      cwd = join(directory, run.environmentId)
      mkdirSync(join(cwd, '.sessions'), { recursive: true })
      args = [
        resolve('tests/integration/fixtures/returned-worker-codex.cjs'),
        'sandbox-turn',
        run.sessionId,
        run.reviewPrompt!,
      ]
    }
    const worker = await runFixtureProcess({ args, cwd, signal: stopping.signal })
    if (scenario === 'json-returned-worker' && worker.exitCode !== 0) throw new Error(worker.stderr)
    run.processResult = {
      output: worker.stdout,
      exitCode: worker.exitCode,
      startedAt,
      closedAt: Date.now(),
    }
    note('json-worker-closed', { executionId: run.executionId, code: worker.exitCode })
    // Keep the retained session active until the supervisor has durably recorded admission.
    if (scenario === 'trace-owner') await steeredRunCanSubmit
    if (scenario === 'json-owner-capture' || scenario.startsWith('trace-owner'))
      await tool(run, 'submit_result', { result: { answer: 'delivered' } })
  }
  if (scenario === 'overlapping-model-selection') {
    await steeredRunCanSubmit
    await tool(run, 'submit_result', { result: { answer: 'delivered' } })
  }
  if (scenario === 'model-selection') {
    if (state.runs.length === 1) await steeredRunCanSubmit
    if (state.runs.length === 3)
      await tool(run, 'submit_result', { result: { answer: 'delivered' } })
  }
  const name = String(profile.name)
  const spawnChild =
    (name === 'root' && (scenario.startsWith('unsupported-') || scenario === 'accepted')) ||
    (name === 'credential-manager' && scenario === 'unsupported-descendant')
  const previous = state.requests.find(
    (row) => row.kind === 'spawned-by-service' && row.owner === name,
  )
  if (spawnChild && !previous) {
    const childName =
      name === 'credential-manager'
        ? 'pending-grandchild'
        : scenario === 'accepted'
          ? 'delivered-leaf'
          : 'credential-manager'
    const manager = childName === 'credential-manager'
    const spawned = object(
      await tool(run, 'spawn_worker', {
        key: childName,
        label: childName,
        task: `complete ${childName}`,
        budget:
          name === 'credential-manager'
            ? { maxIterations: 2, maxTokens: 100 }
            : { maxIterations: 20, maxTokens: 1000 },
        profile: {
          name: childName,
          harness: manager ? 'codex' : 'opencode',
          model: {
            provider: 'openai',
            default: manager ? 'gpt-6.1-sol' : 'fixture-model',
            ...(manager ? { metadata: { credentialSource: 'subscription' } } : {}),
          },
          ...(manager
            ? {
                tools: {
                  agent_runtime_coordination_spawn_worker: true,
                  agent_runtime_coordination_submit_result: true,
                },
              }
            : scenario === 'accepted' && childName === 'delivered-leaf'
              ? {
                  // Explicit refusals keep this ordinary native leaf from inheriting manager
                  // coordination rights; its provider result is checked by the run oracle.
                  tools: {
                    agent_runtime_coordination_spawn_worker: false,
                    agent_runtime_coordination_submit_result: false,
                    agent_runtime_coordination_observe_agent: false,
                    agent_runtime_coordination_steer_agent: false,
                  },
                }
              : {}),
        },
      }),
    )
    const workerId = object(spawned.structuredContent).workerId
    note('spawned-by-service', { owner: name, childName, workerId })
    if (steerAcceptedChild) {
      await childObservation
      await tool(run, 'steer_agent', {
        workerId,
        instruction: 'Record the second measurement before finishing.',
        interrupt: true,
      })
      await steeredRunCanSubmit
    }
  }
  // No model runs here. This process implements the external service's deterministic native turn.
  run.status = 'completed'
  // Same tick as completion: no exact-result read can observe the run before its open stream
  // receives the result and done frames, so Runtime never closes that stream on its result.
  flushAccepted(run)
  note('native-result-ready', { environmentId: run.environmentId, executionId: run.executionId })
}
async function create(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const input = await body(request)
  const key = String(request.headers['idempotency-key'] ?? '')
  if (!key || key !== input.idempotencyKey)
    throw new Error('SDK did not bind create key in header and body')
  const backend = object(input.backend)
  const profile = object(backend.profile)
  if (scenario === 'terminal-ceiling') {
    const resources = object(input.resources)
    if (resources.cpuCores !== 16) throw new Error('ceiling case must request CPU16')
    note('create', { key, profile: profile.name, resources, status: 400 })
    return json(response, 400, {
      error: { code: 'VALIDATION_ERROR', message: 'requested CPU 16 exceeds tenant ceiling 8' },
    })
  }
  // Sandbox's real refusals of a create its key gets placed by later: for 8 minutes, or always.
  if (scenario.startsWith('json-observation-long-create-capacity-')) {
    const started = Date.now()
    response.once('close', () => {
      state.requests.push({
        kind: 'capacity-create-response',
        at: new Date().toISOString(),
        elapsedMs: Date.now() - started,
        finished: response.writableFinished,
        status: response.headersSent ? response.statusCode : undefined,
      })
    })
    if (!capacityOutage) throw new Error('the placement case sets no outage')
    const since = (outageSince.acquisition ??= Date.now())
    if (scenario.endsWith('-deadline') || Date.now() - since < capacityOutage.ms) {
      response.setHeader('Retry-After', String(capacityOutage.retryAfterSeconds))
      if (capacityOutage.refusal === 'capacity') {
        note('capacity-create-refused', { key, status: 503, code: 'CAPACITY_EXHAUSTED' })
        return jsonError(response, 503, {
          code: 'CAPACITY_EXHAUSTED',
          message: 'Provision failed — (container) — No host has room for this sandbox now.',
        })
      }
      // The bodies of agent-container products/sandbox/api/src/routes/sandbox-create-idempotency/
      // coordinate-create.ts, sent through `refuseAs`: message in `error`, code beside it.
      const probed = probedKeys.has(key)
      probedKeys.add(key)
      const code = probed ? 'SANDBOX_CREATE_RECONCILING' : 'IDEMPOTENT_CREATE_PROBE_FAILED'
      note('capacity-create-refused', { key, status: 503, code })
      return json(
        response,
        503,
        probed
          ? { error: 'Sandbox create recovery is in progress', code, retryable: true }
          : {
              reason: 'project existence lookup timed out',
              error:
                'The existence check for this Idempotency-Key failed, so no sandbox was created. Retry the same request with the same Idempotency-Key after Retry-After.',
              code,
              retryable: true,
            },
      )
    }
  }
  if (rootStartup && profile.name === 'root') {
    note('placement-held', { key })
    await rootStartup.placement.promise
    if (response.destroyed) return
  }
  const prior = state.boxes.find((box) => box.key === key)
  const mustFail =
    scenario.startsWith('create-') ||
    scenario === 'historical' ||
    (scenario === 'older-lost' && state.boxes.length > 0) ||
    (scenario === 'current-lost' && state.boxes.length > 0) ||
    profile.name === 'pending-grandchild'
  const publicMaterial = publicCreateMaterial(input)
  const publicDigest = digest(publicMaterial)
  let provision = state.provisions.find((row) => row.key === key)
  if (provision && provision.publicDigest !== publicDigest) {
    note('create-conflict', {
      key,
      expectedDigest: provision.publicDigest,
      actualDigest: publicDigest,
    })
    return json(response, 409, {
      error: { code: 'IDEMPOTENCY_CONFLICT', message: 'same create key changed public input' },
    })
  }
  if (scenario === 'unsupported-descendant' && profile.name === 'pending-grandchild' && provision) {
    // The first create returned a real 408. Keep its same-key retry in flight so this
    // case measures the manager cancelling live work, even when its credential check is slow.
    pendingGrandchildCreates.set(response, key)
    response.once('close', () => pendingGrandchildCreates.delete(response))
    note('grandchild-create-in-flight', { key, provisionId: provision.id })
    return
  }
  if (!provision) {
    provision = { id: `box-${state.provisions.length + 1}`, key, publicDigest }
    note('provision-admitted', { ...provision, publicMaterial })
    state.provisions.push(provision)
  }
  note('create', {
    key,
    provisionId: provision.id,
    publicDigest,
    publicMaterial,
    bodyDigest: digest(input),
    rawCreateBody: input,
    profile: profile.name,
    status: mustFail ? state.createStatus : 200,
    metadata: input.metadata,
  })
  if (mustFail && !state.finish) {
    jsonError(response, state.createStatus, {
      code: 'FIXTURE_AMBIGUOUS_CREATE',
      message: 'The service accepted an unresolved create; retry its identity',
      timeoutMs: 250,
    })
    return
  }
  const box = prior ?? {
    id: provision.id,
    key,
    backend,
    metadata: object(input.metadata ?? {}),
    env: object(input.env ?? {}) as Record<string, string>,
  }
  if (!prior) {
    state.boxes.push(box)
    if (reviewable) reviewIncarnations.set(box.id, randomUUID())
    if (managed) managedGrants.pin(box.id, input)
  }
  json(response, 200, boxInfo(box.id, prior ? 'idempotent_replay' : 'created'))
}
async function runtime(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  environmentId: string,
  path: string,
): Promise<void> {
  const input = request.method === 'POST' ? await body(request) : {}
  if (reviewable && (stoppedBoxes.has(environmentId) || state.lost.includes(environmentId))) {
    return jsonError(response, 409, { message: 'The workspace is offline.' })
  }
  const refusesDispatch = scenario === 'dispatch-refused' || scenario === 'dispatch-partial'
  if (path === '/backend') {
    const selected = !scenario.startsWith('dispatch-') || (refusesDispatch && state.runs.length > 0)
    if (scenario.startsWith('dispatch-'))
      note('backend-status', { environmentId, status: selected ? 200 : 404 })
    return json(
      response,
      selected ? 200 : 404,
      selected
        ? { type: state.boxes.find((box) => box.id === environmentId)?.backend.type ?? 'opencode' }
        : { code: 'NOT_FOUND', message: 'No selected backend' },
    )
  }
  if (path === '/health/detailed') {
    return json(response, 503, { error: { message: 'fixture does not measure compute resources' } })
  }
  if (path === '/capabilities') {
    if (scenario.startsWith('dispatch-')) note('required-capture-capabilities', { environmentId })
    return json(response, 200, {
      ...runtimeCapabilities,
      ...((scenario === 'model-selection' || reviewable) && {
        dispatch: { ...runtimeCapabilities.dispatch, previousRun: true },
      }),
      ...(scenario.startsWith('dispatch-')
        ? { nativeSessionCaptureVersion: 2, nativeSessionCaptureHarnesses: ['opencode'] }
        : {}),
    })
  }
  if (path === '/messages/turns') {
    response.writeHead(204)
    response.end()
    return
  }
  const inventory =
    (path === '/snapshots' && request.method === 'GET') ||
    (path === '/workspace-operations/lookup' &&
      request.method === 'POST' &&
      input.kind === 'checkpoint')
  if (
    inventory ||
    (request.method === 'POST' && ['/files/write', '/process/spawn'].includes(path))
  ) {
    const checkpoint = path !== '/process/spawn'
    if (!inventory && checkpoint && input.path !== '.agent-runtime-checkpoint')
      throw new Error('unexpected non-checkpoint SDK file write')
    // This transport peer exposes neither checkpoint storage nor container shell execution.
    note(checkpoint ? 'optional-checkpoint-unavailable' : 'optional-transcript-unavailable', {
      environmentId,
      ...(checkpoint ? { operation: inventory ? 'inventory' : 'marker-write' } : {}),
      status: 501,
      ...(inventory ? {} : { input }),
    })
    return jsonError(response, 501, {
      code: 'CAPABILITY_UNSUPPORTED',
      message: inventory
        ? 'fixture exposes no checkpoint inventory'
        : checkpoint
          ? 'fixture exposes no checkpoint filesystem'
          : 'fixture does not expose transcript process execution',
      capability: inventory ? 'snapshots' : checkpoint ? 'files.write' : 'process.spawn',
    })
  }
  const prepare = path.match(/^\/agents\/sessions\/([^/]+)\/public-profile-revisions\/prepare$/)
  if ((path === '/agents/sessions' || prepare) && request.method === 'POST') {
    const id = prepare ? decodeURIComponent(prepare[1]!) : String(input.sessionId)
    const key = `${environmentId}:${id}`
    const backend = object(input.backend)
    const prior = sessions.get(key)
    if (!prepare) {
      if (
        backend.runtimeSecrets !== undefined ||
        (prior && digest(prior.backend) !== digest(backend))
      )
        throw new Error('session create changed persisted backend or exposed turn-only secrets')
      sessions.set(key, prior ?? { backend })
      note('session-created', { environmentId, sessionId: id })
      json(response, 200, { id, status: 'running' })
    } else {
      if (
        !prior ||
        input.secret !== true ||
        object(backend.metadata).profileSecretIsolation !== true ||
        typeof input.expectedPublicProfileRequestDigest !== 'string'
      )
        throw new Error('private preparation changed session or public request identity')
      prior.receipt = secretProfileReceipt(backend)
      prior.publicDigest = input.expectedPublicProfileRequestDigest
      note('private-profile-prepared', { environmentId, sessionId: id, transportOnly: true })
      json(response, 200, {
        workspacePlanDigest: digest(publicCreateMaterial(backend)),
        executorReceipt: prior.receipt,
        conflicts: [],
      })
    }
    return
  }
  if (path === '/agents/run/stream') {
    const executionId = request.headers['x-execution-id']
    note('stream-http-request', { environmentId, executionId, input, bodyDigest: digest(input) })
    const existing = state.runs.find((candidate) => candidate.executionId === executionId)
    if (
      reviewable &&
      !existing &&
      input.previousRun === undefined &&
      (managed
        ? resumedBoxes.has(environmentId)
        : state.runs.some(
            (entry) => entry.environmentId === environmentId && entry.sessionId === input.sessionId,
          ))
    )
      return jsonError(response, 409, {
        message: 'A new turn requires the previous execution receipt.',
      })
    if (input.previousRun !== undefined && !existing) {
      const previous = state.runs
        .filter(
          (entry) => entry.environmentId === environmentId && entry.sessionId === input.sessionId,
        )
        .at(-1)
      if (
        !previous ||
        previous.status !== 'completed' ||
        canonicalCandidateDigest(previous.runControlRef) !==
          canonicalCandidateDigest(input.previousRun)
      )
        return jsonError(response, 409, {
          message: 'retained predecessor no longer owns this session',
        })
    }
    if (
      input.previousRun !== undefined &&
      switchedReturn?.source === environmentId &&
      switchedReturn.stage === 'dispatch'
    ) {
      const reported = state.runs.find(
        (candidate) => candidate.environmentId === switchedReturn!.reported,
      )!
      note('return-identity-switched', {
        stage: 'dispatch',
        requested: environmentId,
        reported: reported.environmentId,
        requestedSessionId: input.sessionId,
        reportedSessionId: reported.sessionId,
      })
      await identityReply?.promise
      // Echo the other real worker's receipt. No new native turn ran under either identity.
      return sse(response, terminal(reported, scenario).slice(0, 1))
    }
    const prepared = sessions.get(`${environmentId}:${input.sessionId}`)
    const isolated =
      object(object(input.backend ?? {}).metadata ?? {}).profileSecretIsolation === true
    if (
      !existing &&
      isolated &&
      (!prepared?.receipt ||
        input.expectedSecretProfileReceipt !== prepared.receipt ||
        prepared.receipt !== secretProfileReceipt(input.backend) ||
        input.expectedPublicProfileRequestDigest !== prepared.publicDigest)
    )
      throw new Error('dispatch did not match its private profile preparation')
    const ref =
      input.runControlRef === undefined && existing
        ? existing.runControlRef
        : object(input.runControlRef)
    if (
      ref.environmentId !== environmentId ||
      ref.executionId !== executionId ||
      ref.sessionId !== input.sessionId
    )
      throw new Error('SDK dispatch identity mismatch')
    if (refusesDispatch && !state.finish) {
      if (existing) throw new Error('predispatch refusal cannot hide an admitted execution')
      if (scenario === 'dispatch-partial') {
        note('dispatch-refused', { environmentId, executionId, input, status: 502 })
        return json(response, 502, {
          code: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED',
          message: 'Sandbox box-1 is RUNNING but INCOMPLETELY PROVISIONED',
        })
      }
      note('dispatch-refused', { environmentId, executionId, input, status: 503 })
      return json(response, 503, {
        status: 'error',
        code: 'HUB_CREDENTIAL_REFRESH_FAILED',
        message: 'Sandbox Hub credential is temporarily unavailable.',
      })
    }
    if (existing) {
      if (
        existing.environmentId !== environmentId ||
        existing.sessionId !== input.sessionId ||
        digest(publicCreateMaterial(existing.runControlRef)) !== digest(publicCreateMaterial(ref))
      )
        throw new Error('SDK replay identity or request digest mismatch')
      note('stream-replay', {
        environmentId,
        executionId,
        sessionId: existing.sessionId,
        requestDigest: existing.runControlRef.requestDigest,
      })
      // A duplicate POST reads the existing execution, just like a status or event read.
      if (rootReadUnavailable(existing, response)) return
      // Dispatch admits the original execution before Runtime opens result/observation reads.
      // Waiting for result consumption here would make idempotent replay wait on itself.
      if (scenario === 'sql-conformance') sse(response, terminal(existing, scenario).slice(0, 1))
      else await replay(existing, response)
      return
    }
    // The SDK may omit backend overrides to use the environment's creation defaults.
    const stored = state.boxes.find((box) => box.id === environmentId)
    if (!stored) throw new Error('SDK dispatch target was not provisioned')
    const run: NativeRun = {
      environmentId,
      sessionId: String(input.sessionId),
      executionId: String(ref.executionId),
      runControlRef: ref,
      backend: input.backend === undefined ? stored.backend : object(input.backend),
      status: 'running',
      terminalReads: 0,
      ...(reviewable ? { reviewPrompt: readTextPrompt(input.parts) } : {}),
      ...(typeof input.turnId === 'string' ? { turnId: input.turnId } : {}),
    }
    if (scenario === 'managed-hand-in') {
      // Record the simulated provider charge only on dispatch, never when a result stream is replayed.
      const role = runProfile(run).name
      const prior = state.runs.filter((entry) => entry.environmentId === environmentId).length
      const microDollars = role === 'author' ? 11 + prior : role === 'proofreader' ? 3 : 15
      run.billedUsd = microDollars / 1_000_000
    }
    state.runs.push(run)
    resumedBoxes.delete(environmentId)
    if (
      scenario.startsWith('create-') ||
      scenario === 'accepted' ||
      ((scenario.startsWith('json-') || scenario.startsWith('trace-')) &&
        !scenario.endsWith('-incomplete') &&
        !scenario.startsWith('json-observation-') &&
        scenario !== 'json-returned-worker')
    ) {
      let observed!: () => void
      const received = new Promise<void>((resolve) => {
        observed = resolve
      })
      observedReplays.set(run.executionId, { received, observed })
    }
    if (scenario === 'sql-conformance') {
      let observed!: () => void
      const received = new Promise<void>((resolve) => {
        observed = resolve
      })
      observedResults.set(run.executionId, { received, observed })
    }
    note('dispatch', {
      environmentId,
      executionId: run.executionId,
      requestDigest: ref.requestDigest,
      sessionId: run.sessionId,
      turnId: run.turnId,
    })
    if (scenario === 'dispatch-lost-reply') {
      note('dispatch-reply-lost', { environmentId, executionId: run.executionId })
      return json(response, 503, {
        status: 'error',
        code: 'SERVER_ERROR',
        message: 'Admission reply lost',
      })
    }
    if (rootStartup && runProfile(run).name === 'root' && state.runs.length === 1) {
      // An independent native tool finishes before the SDK gets its dispatch response.
      startAction(run)
      await rootStartup.firstTool.promise
      note('dispatch-reply-after-first-tool', { executionId: run.executionId })
    }
    sse(response, terminal(run, scenario).slice(0, 1))
    if (scenario.startsWith('dispatch-')) {
      note('execution-started-sent', { environmentId, executionId: run.executionId })
      return
    }
    if (scenario === 'current-lost') state.lost.push(environmentId)
    else if (
      state.finish ||
      (!(scenario === 'accepted' && runProfile(run).name === 'delivered-leaf' && !state.finish) &&
        !scenario.startsWith('cancel-') &&
        !scenario.startsWith('create-') &&
        scenario !== 'historical')
    ) {
      startAction(run)
    }
    return
  }
  const steer = path.match(/^\/agents\/sessions\/([^/]+)\/steer$/)
  if (steer && request.method === 'POST') {
    const instruction = AgentRunSteerControlRequestSchema.parse(input)
    const sessionId = decodeURIComponent(steer[1]!)
    const current = state.runs.find((run) => run.executionId === instruction.run.executionId)
    if (
      !current ||
      current.environmentId !== environmentId ||
      current.sessionId !== sessionId ||
      canonicalCandidateDigest(current.runControlRef) !== canonicalCandidateDigest(instruction.run)
    )
      return jsonError(response, 409, { message: 'steer does not match the active execution' })
    // The Sidecar acknowledges that the exact execution has stopped instead of failing the request.
    const status = current.status === 'running' ? 'queued' : 'not_live'
    if ('modelChange' in instruction) {
      const live = scenario === 'overlapping-model-selection'
      if (
        (!live && scenario !== 'model-selection') ||
        instruction.modelChange.boundary !== (live ? 'next_model_request' : 'next_turn')
      )
        throw new Error('unexpected model selection for this service')
      const acknowledgement = {
        operationId: instruction.operationId,
        run: instruction.run,
        status,
        modelChange: instruction.modelChange,
        requestDigest: canonicalCandidateDigest(instruction),
      } as const
      if (status === 'queued') {
        const selection = { request: instruction, acknowledgement }
        if (live) {
          ;(current.liveModelControls ??= []).push({
            type: 'session.model_change',
            data: { sessionId, executionId: current.executionId, ...selection },
          })
          ;(current.reportedModels ??= []).push(instruction.modelChange.model)
        } else staged.set(current.executionId, selection)
      }
      return json(response, 200, acknowledgement)
    }
    note(status === 'queued' ? 'native-steer' : 'native-steer-not-live', {
      environmentId,
      sessionId,
      instruction,
    })
    return json(response, 200, {
      operationId: instruction.operationId,
      run: instruction.run,
      requestDigest: canonicalCandidateDigest(instruction),
      status,
    })
  }
  if (path === '/agents/run/cancel') {
    const run = object(input.run)
    const effect = state.cancelEffect
    note('cancel', {
      environmentId,
      executionId: run.executionId,
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      effect,
    })
    const current = state.runs.find((candidate) => candidate.executionId === run.executionId)
    if (current && (effect === 'cancelled' || effect === 'not_live')) current.status = 'cancelled'
    return json(response, 200, {
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      run,
      status: effect === 'unknown' ? 'unknown' : 'accepted',
      effect,
    })
  }
  const sessionMatch = path.match(/^\/agents\/sessions\/([^/]+)$/)
  const eventMatch = path.match(/^\/agents\/run\/([^/]+)\/events$/)
  if (sessionMatch || eventMatch || path === '/agents/events') {
    const match = sessionMatch ?? eventMatch
    const id = match ? decodeURIComponent(match[1]!) : url.searchParams.get('executionId')
    const key = sessionMatch ? 'sessionId' : 'executionId'
    const run = state.runs.filter((candidate) => candidate[key] === id).at(-1)
    const exactResult = request.headers['x-fixture-observation-reader'] === 'result'
    if (!sessionMatch) {
      // The exact result waits for the stream, so the frames reach the run before it settles.
      const held = exactResult && !observationStreamed
      if (capacityRefused(response, environmentId, 'observation', held)) return
      if (!exactResult) observationStreamed = true
    }
    note(sessionMatch ? 'session-status' : 'events', {
      environmentId,
      executionId: sessionMatch ? run?.executionId : id,
      status: run?.status,
      ...(sessionMatch ? {} : { exactResult }),
    })
    if (!run)
      return jsonError(response, 404, { message: sessionMatch ? 'no session' : 'no execution' })
    // The exact invocation is already running. Fail only its first event subscription.
    const subscriptionOutage =
      scenario === 'json-observation-long-stream-retry-success' &&
      eventMatch &&
      !exactResult &&
      !state.requests.some((row) => row.kind === 'subscription-timeout')
    if (subscriptionOutage) {
      // Leave the socket open until the SDK's own request timer expires. An HTTP
      // error response would exercise the client's status retry path instead.
      note('subscription-timeout', { environmentId, executionId: run.executionId })
      response.once('close', () => subscriptionClosed.resolve())
      holds.add(response)
      response.once('close', () => holds.delete(response))
      return
    }
    if (rootReadUnavailable(run, response)) return
    if (sessionMatch) {
      return json(response, 200, {
        id: run.sessionId,
        status: run.status,
        activeExecutionId: run.executionId,
        latestExecutionId: run.executionId,
        ...((scenario === 'model-selection' || scenario === 'overlapping-model-selection') && {
          modelChange: {
            run: run.runControlRef,
            boundary: scenario === 'model-selection' ? 'next_turn' : 'next_model_request',
            selection: staged.get(run.executionId),
          },
        }),
        runControlRef: run.runControlRef,
      })
    }
    if (run.environmentId !== environmentId) throw new Error('SDK event target mismatch')
    if (exactResult && scenario.startsWith('json-observation-')) {
      if (scenario === 'json-observation-long-stream-retry-success') {
        // The retained worker stays alive through the client's opening timeout.
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.flushHeaders()
        await subscriptionClosed.promise
      }
      durableBytes(join(directory, `${nativeEventFile(run.executionId)}.exact`), 'ready')
      note('exact-result-handshake', { executionId: run.executionId, sessionId: run.sessionId })
      if (
        scenario === 'json-observation-429' ||
        (scenario === 'json-observation-long-result-retry-success' &&
          !state.requests.some(
            (row) => row.kind === 'exact-result-http-error' && row.executionId === run.executionId,
          ))
      ) {
        note('exact-result-http-error', { executionId: run.executionId, status: 429 })
        return jsonError(response, 429, {
          code: 'FIXTURE_OBSERVATION_THROTTLED',
          message: 'exact observation temporarily unavailable',
        })
      }
    }
    return replay(run, response, exactResult)
  }
  throw new Error(`unexpected SDK runtime route ${request.method} ${path}`)
}
/** In the capacity case, refuse placement on a phase's read while its outage lasts or `held`. */
function capacityRefused(
  response: ServerResponse,
  environmentId: string,
  phase: CapacityPhase,
  held = false,
) {
  if (scenario !== 'json-observation-long-capacity-success') return false
  if (capacityOutage === undefined) throw new Error('the capacity case sets no outage')
  if (!capacityOutage.phases.includes(phase)) return false
  const since = (outageSince[phase] ??= Date.now())
  if (!held && Date.now() - since >= capacityOutage.ms) {
    note('capacity-recovered', { environmentId, phase, elapsedMs: Date.now() - since })
    return false
  }
  note('capacity-http-error', { environmentId, phase, status: 503 })
  response.setHeader('Retry-After', String(capacityOutage.retryAfterSeconds))
  jsonError(response, 503, {
    code: 'CAPACITY_EXHAUSTED',
    message: 'No host has capacity for this sandbox; retry later',
  })
  return true
}
async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url!, origin)
  if (url.pathname.startsWith('/coordination/')) {
    return proxy(request, response, url)
  }
  if (url.pathname === '/fixture/hold-success') {
    if (
      (scenario === 'json-owner-capture' || scenario === 'trace-owner-evidence') &&
      state.finish
    ) {
      return json(response, 200, { ok: true })
    }
    note('successful-attempt-observer-barrier', {
      phase: url.searchParams.get('phase') ?? 'native-result-committed',
    })
    holds.add(response)
    response.once('close', () => holds.delete(response))
    return
  }
  if (url.pathname === '/fixture/state') {
    return json(response, 200, state)
  }
  if (url.pathname === '/fixture/manager-seat')
    return json(response, rootStartup?.seatGranted ? 200 : 429, {})
  if (url.pathname === '/fixture/control') {
    const control = await body(request)
    if (control.holdRootStartup === true)
      rootStartup = {
        seatGranted: false,
        placement: Promise.withResolvers<void>(),
        firstTool: Promise.withResolvers<void>(),
      }
    if (control.releasePlacement === true) rootStartup?.placement.resolve()
    if (control.grantSeat === true && rootStartup) rootStartup.seatGranted = true
    if (typeof control.rootReadOutage === 'boolean') rootReadOutage = control.rootReadOutage
    if (typeof control.nativeExactResultObserved === 'string') {
      const result = observedResults.get(control.nativeExactResultObserved)
      if (!result) throw new Error('exact result acknowledgement requires admitted SQL execution')
      result.observed()
      note('exact-result-consumed', { executionId: control.nativeExactResultObserved })
    }
    if (typeof control.nativeReplayObserved === 'string') {
      const replay = observedReplays.get(control.nativeReplayObserved)
      if (!replay) throw new Error('native replay acknowledgement requires an admitted execution')
      note('native-replay-consumed', { executionId: control.nativeReplayObserved })
      replay.observed()
    }
    if (typeof control.routeKey === 'string' && typeof control.target === 'string')
      state.routes[control.routeKey] = localUrl(control.target).href
    if (control.steerManager === true) {
      if (
        scenario !== 'unsupported-descendant' ||
        state.requests.some((row) => row.kind === 'descendant-steer-started')
      )
        throw new Error('descendant steer is scenario-bound and once only')
      const spawn = state.requests.find(
        (row) => row.kind === 'spawned-by-service' && row.owner === 'root',
      )
      const root = state.runs.find((run) => runProfile(run).name === 'root')
      const [pending] = pendingGrandchildCreates
      if (!root || typeof spawn?.workerId !== 'string' || !pending)
        throw new Error('descendant steer requires a live grandchild create retry')
      const [retry, key] = pending
      retry.once('close', () => note('steered-grandchild-create-closed', { key }))
      note('descendant-steer-started', {
        executionId: root.executionId,
        workerId: spawn.workerId,
        key,
      })
      const result = object(
        await tool(root, 'steer_agent', {
          workerId: spawn.workerId,
          instruction: 'Reconcile the admitted grandchild and continue the same assignment.',
          interrupt: false,
        }),
      )
      if (object(result.structuredContent).delivered !== true)
        throw new Error('actual manager steer was not delivered')
      note('descendant-steer-delivered', {
        executionId: root.executionId,
        workerId: spawn.workerId,
      })
    }
    if (control.managedSecondMaySubmit === true) managedTurns.secondMaySubmit.resolve()
    if (control.managedLeadMayFinish === true) managedTurns.leadMayFinish.resolve()
    if (control.inspectManagedGrant && typeof control.inspectManagedGrant === 'string') {
      note('inspected-managed-grant', {
        environmentId: control.inspectManagedGrant,
        pinned: managedGrants.inspect(control.inspectManagedGrant),
        expiresAt: managedGrants.receipt(control.inspectManagedGrant)?.bindings[0]?.grant.expiresAt,
      })
    }
    if (typeof control.probeManagedEndpoint === 'string') {
      const id = control.probeManagedEndpoint
      const current = state.runs.findLast((entry) => entry.environmentId === id)
      if (!current) throw new Error('No managed endpoint to probe')
      const box = state.boxes.find((entry) => entry.id === id)!
      const link = managedGrants.connection(
        id,
        {
          ...box.backend,
          ...current.backend,
          runtimeAttachments: current.backend.runtimeAttachments ?? box.backend.runtimeAttachments,
        },
        state.routes,
      )
      const result = await fetch(localUrl(link.url), {
        method: 'POST',
        headers: {
          ...link.headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'owner-loss-probe', method: 'tools/list' }),
        signal: AbortSignal.timeout(3000),
      }).catch(() => undefined)
      const listing = result?.status === 200 ? object(await result.json()) : undefined
      const tools = listing?.result ? object(listing.result).tools : undefined
      note('managed-endpoint-probe', {
        environmentId: id,
        status: result?.status ?? null,
        accepted:
          listing?.id === 'owner-loss-probe' &&
          !listing.error &&
          Array.isArray(tools) &&
          tools.some((entry) => object(entry).name === 'read_journal'),
      })
    }
    if (typeof control.replaceManagedFilesystem === 'string') {
      const id = control.replaceManagedFilesystem
      const previous = reviewIncarnations.get(id)
      if (!previous || !stoppedBoxes.delete(id))
        throw new Error('Replacement requires the stopped original box')
      const incarnation = randomUUID()
      renameSync(join(directory, id), join(directory, id + '-' + previous))
      mkdirSync(join(directory, id))
      reviewIncarnations.set(id, incarnation)
      note('managed-filesystem-replaced', { environmentId: id, previous, incarnation })
    }
    if (typeof control.holdAuthorReviewLookup === 'boolean')
      holdAuthorReviewLookup = control.holdAuthorReviewLookup
    if (control.holdRevisedHandIn === true) reviewStop = Promise.withResolvers<void>()
    if (typeof control.rejectStopFor === 'string') rejectStopFor = control.rejectStopFor
    if (typeof control.rejectDeleteFor === 'string') rejectDeleteFor = control.rejectDeleteFor
    if (control.allowDeleteFor === rejectDeleteFor && typeof rejectDeleteFor === 'string')
      rejectDeleteFor = undefined
    if (control.releaseRevisedHandIn === true) reviewStop?.resolve()
    if (control.switchReturnedIdentity) {
      const { stage, source, reported } = object(control.switchReturnedIdentity)
      if (
        source === reported ||
        typeof source !== 'string' ||
        typeof reported !== 'string' ||
        ![source, reported].every((id) => state.boxes.some((box) => box.id === id)) ||
        (stage !== 'preflight' && stage !== 'provider-get' && stage !== 'dispatch')
      )
        throw new Error('Switch requires two distinct existing boxes and a resume stage')
      switchedReturn = { stage, source, reported }
      identityReply = stage === 'preflight' ? undefined : Promise.withResolvers<void>()
    }
    if (control.releaseIdentityReply === true) identityReply?.resolve()
    if (control.refuseFirstReviewResume === true) remainingReviewRefusals = 1
    if (typeof control.refuseReviewWakes === 'number')
      remainingReviewRefusals = control.refuseReviewWakes
    if (typeof control.fullReviewHost === 'string') fullReviewHost = control.fullReviewHost
    if (control.holdFirstRegionRefusal === true) firstReviewRefusal = Promise.withResolvers<void>()
    if (control.releaseFirstRegionRefusal === true) firstReviewRefusal?.resolve()
    if (typeof control.finish === 'boolean') state.finish = control.finish
    if (
      (control.finish === true &&
        ['trace-owner', 'model-selection', 'overlapping-model-selection'].includes(scenario)) ||
      (control.childSteerObserved === true && steerAcceptedChild)
    )
      releaseSteeredRun()
    if (control.capacityOutage !== undefined) {
      const { ms, retryAfterSeconds, phases, refusal = 'capacity' } = object(control.capacityOutage)
      if (
        !(Number(ms) > 0 && Number(retryAfterSeconds) > 0 && Array.isArray(phases)) ||
        !phases.every((phase) => phase === 'acquisition' || phase === 'observation') ||
        (refusal !== 'capacity' && refusal !== 'keyed')
      )
        throw new Error(
          'a capacity outage needs a positive length, Retry-After, phases and a refusal',
        )
      capacityOutage = {
        ms: Number(ms),
        retryAfterSeconds: Number(retryAfterSeconds),
        phases,
        refusal: refusal as CreateRefusal,
      }
    }
    if ((scenario === 'json-owner-capture' || scenario === 'trace-owner-evidence') && state.finish)
      for (const held of holds) json(held, 200, { ok: true })
    if (
      ['unknown', 'cancel_requested', 'cancelled', 'not_live'].includes(
        String(control.cancelEffect),
      )
    )
      state.cancelEffect = control.cancelEffect as ServiceState['cancelEffect']
    if (Array.isArray(control.lost)) state.lost = control.lost.map(String)
    if (control.nativeStatus === 'cancelled')
      for (const run of state.runs) {
        if (run.status === 'running') {
          run.status = 'cancelled'
          note('native-cancelled', { executionId: run.executionId })
        }
      }
    if (control.finish === true && scenario === 'accepted') {
      for (const run of state.runs.filter((run) => run.status === 'running')) {
        startAction(run)
      }
    }
    note('control', control)
    return json(response, 200, { ok: true })
  }
  if (url.pathname === '/usage' || url.pathname === '/subscription') {
    return json(response, 503, { error: { message: 'fixture account usage is unmeasured' } })
  }
  if (managed && (url.pathname === '/v1/secrets' || url.pathname.startsWith('/v1/secrets/'))) {
    return managedGrants.secret(request.method!, url, await body(request), response)
  }
  if (url.pathname === '/v1/capabilities') {
    return json(response, 200, {})
  }
  if (url.pathname === '/v1/backends') {
    return json(response, 200, registry)
  }
  if (url.pathname === '/v1/sandboxes' && request.method === 'POST') {
    return create(request, response)
  }
  if (url.pathname === '/v1/sandboxes') {
    return json(response, 200, { sandboxes: state.boxes.map((box) => boxInfo(box.id)) })
  }
  const credentialGrant = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)\/native-credentials$/)
  if (credentialGrant && request.method === 'POST') {
    const grant = await body(request)
    note('native-credential-grant', {
      environmentId: credentialGrant[1],
      harness: grant.harness,
      reference: grant.cliAuth,
    })
    return json(response, 200, { installed: true, harness: grant.harness, cliAuth: grant.cliAuth })
  }
  const lookup = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)\/workspace-operations\/lookup$/)
  if (lookup && request.method === 'POST')
    return runtime(request, response, url, lookup[1]!, '/workspace-operations/lookup')
  const snapshots = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)\/snapshots$/)
  if (snapshots && request.method === 'GET')
    return runtime(request, response, url, snapshots[1]!, '/snapshots')
  const lifecycle = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)\/(stop|resume)$/)
  if (reviewable && lifecycle && request.method === 'POST') {
    const [, id, operation] = lifecycle
    if (!state.boxes.some((box) => box.id === id) || state.lost.includes(id!))
      return jsonError(response, 404, { message: 'Unknown sandbox' })
    const { retain } = await body(request)
    let retainedPublication: ReturnType<typeof publishReviewDraft> | undefined
    if (operation === 'stop') {
      if (state.runs.some((run) => run.environmentId === id && run.status === 'running'))
        throw new Error('Attempted to stop a running hand-in')
      const holdThis = managed
        ? state.runs.some((run) => run.environmentId === id && runProfile(run).name === 'author')
        : state.runs.filter((run) => run.environmentId === id).length === 2
      if (reviewStop && holdThis) {
        note('review-stop-held', { environmentId: id })
        const gate = reviewStop
        // Release a broken test boundedly so the runtime can join its remaining resources.
        const bound = setTimeout(() => {
          note('review-stop-hold-expired', { environmentId: id })
          gate.resolve()
        }, 12_000)
        try {
          await gate.promise
        } finally {
          clearTimeout(bound)
          reviewStop = undefined
        }
      }
      if (id === rejectStopFor) {
        note('managed-stop-refused', { environmentId: id, status: 409 })
        return jsonError(response, 409, {
          code: 'CONFLICT',
          message: 'Sandbox is still running',
          retryable: false,
        })
      }
      if (retain !== undefined) retainedPublication = publishReviewDraft(id!, retain)
      stoppedBoxes.add(id!)
    } else {
      if (remainingReviewRefusals > 0 && (!fullReviewHost || fullReviewHost === id)) {
        remainingReviewRefusals--
        if (firstReviewRefusal) {
          note('first-region-probe-held', { environmentId: id })
          await firstReviewRefusal.promise
          firstReviewRefusal = undefined
        }
        if (!stoppedBoxes.has(id!)) throw new Error('Capacity refusal expected a stopped sandbox')
        response.setHeader('Retry-After', '1')
        note('resume-capacity-refused', { environmentId: id, status: 503 })
        return jsonError(response, 503, {
          code: 'CAPACITY_EXHAUSTED',
          message: 'No host has capacity to resume this sandbox.',
          retryable: true,
        })
      }
      if (!stoppedBoxes.delete(id!)) throw new Error('Attempted to resume an active sandbox')
      resumedBoxes.add(id!)
      if (
        scenario === 'managed-owner-loss-during-return' &&
        state.runs.some((run) => run.environmentId === id && runProfile(run).name === 'author')
      ) {
        // The provider applied the wake, but the coordinator has no reply or native dispatch.
        note('managed-return-wake-applied', { environmentId: id, status: boxInfo(id!).status })
        holds.add(response)
        response.once('close', () => holds.delete(response))
        return
      }
    }
    note(operation!, { environmentId: id })
    return json(response, 200, {
      ...boxInfo(id!),
      ...(retainedPublication && { retainedPublication }),
    })
  }
  const match = url.pathname.match(/^\/v1\/sandboxes\/([^/]+)(?:\/runtime(.*))?$/)
  if (match) {
    const id = decodeURIComponent(match[1]!)
    if (match[2] !== undefined) {
      return runtime(request, response, url, id, match[2])
    }
    if (request.method === 'DELETE') {
      if (id === rejectDeleteFor) {
        note('managed-delete-refused', { environmentId: id, status: 403 })
        return jsonError(response, 403, {
          code: 'FORBIDDEN',
          message: 'Delete refused',
          retryable: false,
        })
      }
      if (scenario.startsWith('json-') && !state.finish) {
        note('json-result-delete-held', { environmentId: id })
        holds.add(response)
        response.once('close', () => holds.delete(response))
        return
      }
      note('delete', { environmentId: id })
      state.lost.push(id)
      return json(response, 200, { id, outcome: 'destroyed', removal: 'complete' })
    }
    if (
      scenario.startsWith('json-observation-long-auth-') &&
      request.method === 'GET' &&
      state.runs.length > 0 &&
      !state.finish
    ) {
      const status = Number(scenario.split('-').at(-2))
      note('retained-read-refused', { environmentId: id, status })
      return jsonError(response, status, {
        code: status === 500 ? 'CONFIGURATION_ERROR' : 'UNAUTHORIZED',
        message:
          status === 500
            ? 'Upstream service credential was refused'
            : 'Invalid or missing authentication token',
        retryable: false,
      })
    }
    // A controller from before the 503 answered a resume its host had no room for as a 500 that
    // carried the host-slot code; its body is the Worker's flat shape, not the catalog's.
    if (
      scenario === 'json-observation-long-host-full-success' &&
      request.method === 'GET' &&
      state.runs.length > 0 &&
      !state.finish
    ) {
      note('retained-read-refused', { environmentId: id, status: 500 })
      return json(response, 500, {
        error: 'Failed to resume project',
        details:
          'Failed to start container box-1: Host capacity reservation failed before resume: container box-1 host CPU admits no further box',
        code: 'HOST_SLOT_UNAVAILABLE',
      })
    }
    if (request.method === 'GET' && request.headers['x-fixture-review-lookup'] === '1') {
      if (
        holdAuthorReviewLookup &&
        state.boxes.some((box) => box.id === id && object(box.backend.profile).name === 'author')
      ) {
        note('managed-review-lookup-held', { environmentId: id })
        holds.add(response)
        response.once('close', () => holds.delete(response))
        return
      }
      note('managed-review-lookup', { environmentId: id, absent: state.lost.includes(id) })
    }
    if (
      request.method === 'GET' &&
      switchedReturn?.source === id &&
      ((switchedReturn.stage === 'preflight' &&
        stoppedBoxes.has(id) &&
        request.headers['x-fixture-review-lookup'] === '1') ||
        (switchedReturn.stage === 'provider-get' &&
          resumedBoxes.has(id) &&
          request.headers['x-fixture-provider-lookup'] === '1'))
    ) {
      note('return-identity-switched', {
        stage: switchedReturn.stage,
        requested: id,
        reported: switchedReturn.reported,
      })
      await identityReply?.promise
      return json(response, 200, boxInfo(switchedReturn.reported))
    }
    if (request.method === 'GET' && capacityRefused(response, id, 'acquisition')) return
    note('get', { environmentId: id, absent: state.lost.includes(id) })
    return json(
      response,
      state.lost.includes(id) ? 404 : 200,
      state.lost.includes(id) ? { error: { message: 'authoritatively absent' } } : boxInfo(id),
    )
  }
  throw new Error(`unexpected SDK route ${request.method} ${url.pathname}`)
}
const server = createServer((request, response) => {
  void route(request, response).catch((error) => {
    state.failures.push(String(error))
    note('fixture-failure', { error: String(error) })
    if (!response.headersSent) json(response, 500, { error: { message: String(error) } })
    else response.destroy()
  })
})
// No idle close: a loaded test process reused a socket the 5 s keep-alive had just closed (ECONNRESET).
server.keepAliveTimeout = 0
server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no HTTP address')
  origin = `http://127.0.0.1:${address.port}`
  writeAtomicDurableFile(
    join(directory, 'service-ready.json'),
    JSON.stringify({ url: origin, pid: process.pid }),
  )
  note('service-ready', { url: origin, pid: process.pid })
})
process.on('SIGTERM', () => {
  stopping.abort('fixture shutdown')
  server.closeAllConnections()
  server.close()
})
