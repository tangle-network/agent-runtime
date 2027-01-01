import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentProfile,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
  sha256Bytes,
} from '@tangle-network/agent-interface'
import { afterEach, describe, expect, it } from 'vitest'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { replaySpawnTree } from '../../src/durable/spawn-journal/replay'
import { FileResultBlobStore } from '../../src/durable/spawn-journal/result-blob-store'
import { materializeTreeView } from '../../src/durable/spawn-journal/tree-view'
import { RuntimeRunStateError } from '../../src/errors'
import {
  type HarnessTranscriptCapture,
  type HarnessTranscriptEvidence,
  harnessTranscriptArtifact,
} from '../../src/runtime/harness-transcript'
import { withRuntimeLimits } from '../../src/runtime/runtime-limits'
import type { BridgeSeam } from '../../src/runtime/supervise/bridge-config'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { LEAF_CONTINUATION_TASK } from '../../src/runtime/supervise/leaf-continuation'
import { RetainedExecutionPendingError } from '../../src/runtime/supervise/retained-executor'
import { cancelRun, readRunCancellation } from '../../src/runtime/supervise/run-cancellation'
import { createExecutor, type ExecutorConfig } from '../../src/runtime/supervise/runtime'
import { createRootHandle } from '../../src/runtime/supervise/supervisor'
import type { NodeId, SpawnEvent, SpawnJournal } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { superviseForTest as superviseTree } from '../helpers/runtime-with-test-brain'
import { runtimeToolDeclarations } from './test-agent-profile'

// These cases pin a fixed topology: every child runs exactly as its manager authored it.
const supervise: typeof superviseTree = (profile, task, options) =>
  superviseTree(profile, task, { inheritSpawnRights: false, ...options })

type BridgeRequest = {
  model: string
  run_id: string
  session_id: string
  agent_profile: AgentProfile
  runtime_attachments?: { mcp: Record<string, { transport?: string; url?: string }> }
  messages: Array<{ role: string; content: string }>
}

const TEST_RUN_DIGEST = `sha256:${'c'.repeat(64)}`

/** An in-memory journal that also exposes every appended event in append order. */
function recordingJournal(into: SpawnEvent[]): SpawnJournal {
  const journal = new InMemorySpawnJournal()
  return {
    loadTree: (root: NodeId) => journal.loadTree(root),
    beginTree: (root: NodeId, at: string) => journal.beginTree(root, at),
    appendEvent: async (root: NodeId, event: SpawnEvent) => {
      into.push(event)
      await journal.appendEvent(root, event)
    },
  }
}

function codexTestProfile(
  name: string,
  systemPrompt?: string,
  runtimeTools: ReadonlyArray<string> = [],
): AgentProfile {
  return {
    name,
    harness: 'codex',
    model: { provider: 'openai', default: 'test' },
    ...(systemPrompt ? { prompt: { systemPrompt } } : {}),
    ...(runtimeTools.length > 0 ? { tools: runtimeToolDeclarations(...runtimeTools) } : {}),
  }
}

function routerTestProfile(
  name: string,
  systemPrompt?: string,
  runtimeTools: ReadonlyArray<string> = [],
): AgentProfile {
  return {
    name,
    harness: 'cli-base',
    model: { provider: 'tangle-router', default: 'test' },
    ...(systemPrompt ? { prompt: { systemPrompt } } : {}),
    ...(runtimeTools.length > 0 ? { tools: runtimeToolDeclarations(...runtimeTools) } : {}),
  }
}

/**
 * The fake bridge enforces the real one's exact session binding: cli-bridge records the canonical
 * AgentProfile digest plus the model on a session's first request and answers 400 to any later
 * request that changes either (`assertSessionProfileBinding`). Without that rule a resume test
 * passes even when the runtime moves the digest between turns, which is exactly how the coordination
 * port reached the bound profile unnoticed.
 */
const bridgeRequestBodies = new WeakMap<object, BridgeRequest>()

/**
 * The routes the real bridge answers pre-flight questions on, mirrored here so a pre-flight test
 * exercises the same shapes: `/v1/capabilities?model=` 404s `no backend matches model` for an
 * unrouted wire id, and `/health` reports `admission.{active,maxActive}`.
 */
interface FakeBridgeRoutes {
  /** Wire ids this bridge routes. Any other id 404s. Omit = route everything. */
  routedModels?: ReadonlySet<string>
  /** Whether each route declares `toolCallSpans`: its stream reports tool calls at start and end. */
  toolCallSpans?: boolean
  /** Admission counters `/health` reports. Omit = report no admission snapshot at all. */
  admission?: {
    active: number
    maxActive: number
    bulkMaxActive?: number
    activeByClass?: { bulk: number; reserved: number }
  }
  /** Every request at the bridge boundary, before the fake handles it. */
  onRequest?: (request: { method: string | undefined; url: string | undefined }) => void
}

function createBridgeServer(
  handler: Parameters<typeof createServer>[0],
  routes: FakeBridgeRoutes = {},
): Server {
  const sessionBindings = new Map<string, string>()
  return createServer((req, res) => {
    routes.onRequest?.({ method: req.method, url: req.url })
    if (req.method === 'GET' && req.url?.startsWith('/v1/capabilities')) {
      const model = new URL(req.url, 'http://bridge.test').searchParams.get('model') ?? ''
      if (routes.routedModels && !routes.routedModels.has(model)) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: { message: `no backend matches model ${JSON.stringify(model)}` },
          }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model,
          backend: 'fake',
          ...(routes.toolCallSpans === undefined ? {} : { toolCallSpans: routes.toolCallSpans }),
        }),
      )
      return
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          status: 'ok',
          ...(routes.admission ? { admission: routes.admission } : {}),
        }),
      )
      return
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          capabilities: {
            profileMaterialization: 'cli-bridge.profile-materialization.v2',
            usageCostProvenance: 'cli-bridge.usage-cost.v1',
            runtimeAttachments: { mcp: true },
          },
        }),
      )
      return
    }
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
      return handler(req, res)
    }
    void (async () => {
      const body = await readJson(req)
      bridgeRequestBodies.set(req, body)
      const binding = JSON.stringify({
        effectiveProfileDigest: canonicalAgentProfileDigest(body.agent_profile),
        model: body.model,
      })
      const bound = sessionBindings.get(body.session_id)
      if (bound === undefined) sessionBindings.set(body.session_id, binding)
      else if (bound !== binding) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              message: `session ${JSON.stringify(body.session_id)} is bound to a different AgentProfile/model`,
              type: 'parse_error',
            },
          }),
        )
        return
      }
      await handler(req, res)
    })()
  })
}

function numberSseDataFrames(body: string, afterEventId = 0): string {
  let seq = afterEventId
  return body.replace(/^data: (?!\[DONE\])/gmu, () => `id: ${++seq}\ndata: `)
}

/**
 * What cli-bridge 0.3.0 really puts in `reasoningEffort.applied`, transcribed from the argv
 * builders that spawn each CLI — claude.ts, codex.ts, pi.ts, kimi.ts and opencode.ts — and NOT
 * from `nativeReasoningControl`. Reading the shared table here would make this test assert that
 * the runtime agrees with itself: the previous version of this fake echoed the runtime's own
 * mapping, which is how a stale codex expectation survived long enough to refuse three of the
 * seven rungs in production.
 *
 * A harness with no case plumbs no thinking flag, so its receipt carries `null`.
 */
function fakeBridgeAppliedReasoning(harness: string, requested: string | null): string | null {
  if (requested === null) return null
  switch (harness) {
    case 'claude-code':
      if (requested === 'none' || requested === 'minimal') return 'low'
      return requested === 'ultracode' ? 'max' : requested
    case 'codex':
      return requested === 'ultracode' ? 'ultra' : requested
    case 'pi':
      if (requested === 'none') return 'off'
      return requested === 'ultracode' ? 'xhigh' : requested
    case 'kimi-code':
      if (requested === 'medium') return null
      return requested === 'none' || requested === 'minimal' || requested === 'low'
        ? '--no-thinking'
        : '--thinking'
    case 'opencode':
      return requested
    default:
      return null
  }
}

function respondWithBridgeStream(
  res: ServerResponse,
  request: BridgeRequest,
  stream: string,
  withInference = false,
  afterEventId = 0,
): void {
  if (!res.headersSent) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'x-run-id': request.run_id,
      'x-run-request-digest': TEST_RUN_DIGEST,
    })
  }
  const normalized = stream
    .split('\n')
    .map((line) => {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') return line
      const payload = JSON.parse(line.slice('data: '.length)) as { usage?: Record<string, unknown> }
      if (!payload.usage) return line
      payload.usage = {
        ...payload.usage,
        ...(typeof payload.usage.cost === 'number'
          ? { cost_known: true, cost_provenance: 'provider-receipt' }
          : { cost_known: false }),
      }
      return `data: ${JSON.stringify(payload)}`
    })
    .join('\n')
  const parts = request.model.split('/')
  const requested = request.agent_profile.model?.reasoningEffort ?? null
  const applied = fakeBridgeAppliedReasoning(parts[0] ?? '', requested)
  const receipt = `data: ${JSON.stringify({
    profile_materialization: {
      schema: 'cli-bridge.profile-materialization.v2',
      effectiveProfileDigest: canonicalAgentProfileDigest(request.agent_profile),
      harness: parts[0],
      provider: parts[1] ?? null,
      model: request.model,
      reasoningEffort: { requested, applied },
      workspacePlanDigest: `sha256:${'d'.repeat(64)}`,
      files: [],
      unsupported: [],
      // A jailed harness reaches its model only through the bridge-owned loopback transport, and
      // cli-bridge reports that endpoint in the same v2 receipt. Present here because the real
      // bridge sends it on every pi run.
      ...(withInference
        ? {
            inference: {
              effectiveEndpoint: 'http://127.0.0.1:41234/v1',
              apiMode: 'openai-chat',
              transport: 'scoped-loopback',
            },
          }
        : {}),
    },
  })}`
  const withReceipt = normalized.replace('data: [DONE]', `${receipt}\n\ndata: [DONE]`)
  res.end(numberSseDataFrames(withReceipt, afterEventId))
}

function cancelledRunId(url: string | undefined): string | undefined {
  const match = url?.match(/^\/v1\/runs\/([^/]+)\/cancel(?:\?|$)/u)
  return match?.[1] ? decodeURIComponent(match[1]) : undefined
}

/** `status` is how the run ended: a cancel that arrives after its end answers with that end. */
function respondWithTerminalCancellation(
  res: ServerResponse,
  runId: string,
  status: 'cancelled' | 'done' | 'error' | 'unknown' = 'cancelled',
): void {
  res.writeHead(200, {
    'content-type': 'application/json',
    'x-run-id': runId,
    'x-run-request-digest': TEST_RUN_DIGEST,
  })
  res.end(
    JSON.stringify({
      terminal: true,
      run: {
        id: runId,
        requestDigest: TEST_RUN_DIGEST,
        terminal: true,
        status,
      },
    }),
  )
}

/** Open a run's stream with one numbered frame, and leave it open. */
function startBridgeStream(res: ServerResponse, request: BridgeRequest, delta: object): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'x-run-id': request.run_id,
    'x-run-request-digest': TEST_RUN_DIGEST,
  })
  res.write(numberSseDataFrames(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`))
}

/** The bridge keeps the frames of an ended run for a minute. */
function respondWithExpiredReplay(res: ServerResponse): void {
  res.writeHead(410, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: 'replay expired', type: 'replay_expired' } }))
}

/**
 * A bridge whose first run sends one frame, falls silent and is `status` by the time the cancel
 * arrives. The same run id with a cursor reads the rest of it, unless that has `expired`; a new run
 * id is a second paid run, which succeeds. `dropped` cancels lose their connection.
 */
function runEndedInSilence(status: 'done' | 'unknown', expired: boolean, dropped: number) {
  const chats: Array<{ runId: string; after: string | undefined }> = []
  let drops = dropped
  const server = createBridgeServer(
    async (req, res) => {
      const cancelled = cancelledRunId(req.url)
      if (cancelled !== undefined) {
        if (drops-- > 0) return void res.socket?.destroy()
        return respondWithTerminalCancellation(res, cancelled, status)
      }
      const body = await readJson(req)
      const after = req.headers['last-event-id'] as string | undefined
      chats.push({ runId: body.run_id, after })
      if (chats.length === 1) return startBridgeStream(res, body, { content: 'The answer ' })
      if (after !== undefined && expired) return respondWithExpiredReplay(res)
      respondWithBridgeStream(res, body, successStream('is 42'), false, Number(after ?? 0))
    },
    { toolCallSpans: true },
  )
  return { server, chats }
}

async function readJson(req: AsyncIterable<Uint8Array>): Promise<BridgeRequest> {
  const buffered = bridgeRequestBodies.get(req as object)
  if (buffered) return buffered
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as BridgeRequest
}

async function callCoordination(url: string, name: string, args: unknown): Promise<string> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `${name}-${Date.now()}`,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  if (!response.ok) throw new Error(`coordination ${name} returned ${response.status}`)
  return response.text()
}

function successStream(content: string, cost = 0.01): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
    `data: ${JSON.stringify({ usage: { prompt_tokens: 11, completion_tokens: 7, cost } })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

/** A root turn that says something and then decides to call a tool, as cli-bridge relays it. */
function rootToolCallStream(content: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call-1',
                type: 'function',
                function: { name: 'note', arguments: JSON.stringify({ text: 'hello' }) },
              },
            ],
          },
        },
      ],
    })}`,
    `data: ${JSON.stringify({ usage: { prompt_tokens: 11, completion_tokens: 7, cost: 0.01 } })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

function unknownCostStream(content: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
    `data: ${JSON.stringify({ usage: { prompt_tokens: 11, completion_tokens: 7 } })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

function unknownTokenStream(content: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}`,
    `data: ${JSON.stringify({ usage: { cost: 0.01 } })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

function overBudgetSubmissionStream(): string {
  return [
    `data: ${JSON.stringify({
      model: 'test',
      choices: [{ delta: { content: 'accepted answer' } }],
    })}`,
    `data: ${JSON.stringify({
      usage: {
        prompt_tokens: 229_329,
        completion_tokens: 6_528,
      },
    })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

/**
 * A manager that ends its turn with work open is woken with a further bridge request. A fake
 * manager acts on its first request and only reports on its wakes, so this says which request is
 * the first for `manager`.
 */
function firstTurnOf(): (manager: string) => boolean {
  const taken = new Set<string>()
  return (manager) => {
    if (taken.has(manager)) return false
    taken.add(manager)
    return true
  }
}

describe('supervise — complete profiles over recursive cli-bridge managers', () => {
  let server: Server | undefined

  afterEach(async () => {
    if (server) await new Promise((resolve) => server?.close(resolve))
    server = undefined
  })

  it.each([
    { session: 'fresh' as const, failFinal: false },
    { session: 'fresh' as const, failFinal: true },
  ])(
    'retains every manager native capture ($session, final failure: $failFinal)',
    async ({ session, failFinal }) => {
      const requests: BridgeRequest[] = []
      const captures: Parameters<NonNullable<BridgeSeam['harnessTranscript']>>[0][] = []
      const firstTurn = firstTurnOf()
      const journal = new InMemorySpawnJournal()
      const blobs = new InMemoryResultBlobStore()
      const runId = 'manager-native-capture'
      let releaseCapture!: () => void
      const captureGate = new Promise<void>((resolve) => {
        releaseCapture = resolve
      })
      let rootCaptureStarted = false
      let completed = false
      server = createBridgeServer(async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) return respondWithTerminalCancellation(res, cancelled)
        try {
          const body = await readJson(req)
          requests.push(body)
          const name = body.agent_profile.name
          const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
          if (coordination?.url && firstTurn(name)) {
            await callCoordination(coordination.url, 'spawn_worker', {
              profile: codexTestProfile(
                name === 'root' ? 'manager' : 'worker',
                'Measure.',
                name === 'root' ? ['spawn_worker'] : [],
              ),
              task: { instruction: 'Return the measurement.', case: name },
            })
          }
          respondWithBridgeStream(res, body, successStream('RESULT=42'))
        } catch (error) {
          res.writeHead(500)
          res.end(String(error))
        }
      })
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      const task = { task: 'Delegate a measurement.', trigger: { event: 'case-1' } }
      const running = supervise(codexTestProfile('root', 'Lead.', ['spawn_worker']), task, {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test',
          harnessTranscript: async (request): Promise<HarnessTranscriptCapture> => {
            captures.push(request)
            const root = request.node?.nodeId === runId
            const rootCaptures = captures.filter((capture) => capture.node?.nodeId === runId)
            if (root && rootCaptures.length === 1) {
              rootCaptureStarted = true
              await captureGate
            }
            if (root && rootCaptures.length === 2 && failFinal)
              return { status: 'unavailable', reason: 'capture-failed' }
            const content = JSON.stringify(
              requests
                .filter((turn) => turn.session_id === request.sessionId)
                .map((turn) => turn.messages),
            )
            return {
              status: 'captured',
              artifact: {
                schemaVersion: 1,
                harness: request.harness,
                binding: {
                  kind: 'bridge',
                  node: request.node,
                  sessionId: request.sessionId,
                  nativeSessionId: `native-${request.sessionId}`,
                  profileDigest: request.profileDigest,
                  runs: request.runs,
                },
                files: [
                  {
                    path: `${request.sessionId}.jsonl`,
                    bytes: Buffer.byteLength(content),
                    content,
                  },
                ],
                skipped: [],
              },
              fileCount: 1,
              totalBytes: Buffer.byteLength(content),
              skippedCount: 0,
              coverageComplete: true,
              missing: [],
            }
          },
        },
        budget: { maxIterations: 20, maxTokens: 100_000 },
        perWorker: { maxIterations: 8, maxTokens: 20_000 },
        maxDepth: 3,
        driverRetry: { enabled: false },
        deliverable: {
          check: (out) =>
            typeof out === 'object' &&
            out !== null &&
            (out as { content?: unknown }).content === 'RESULT=42',
        },
        continuation: testContinuation({ session }),
        journal,
        blobs,
        runId,
      }).then((result) => {
        completed = true
        return result
      })
      try {
        await expect.poll(() => rootCaptureStarted).toBe(true)
        expect(completed).toBe(false)
        expect(requests.filter((request) => request.agent_profile.name === 'root')).toHaveLength(1)
      } finally {
        releaseCapture()
      }
      const result = await running
      expect(requests.map((request) => request.agent_profile.name)).toEqual([
        'root',
        'manager',
        'worker',
        'manager',
        'root',
      ])
      const rootCaptures = captures.filter((capture) => capture.node?.nodeId === runId)
      expect(rootCaptures).toHaveLength(2)
      expect(new Set(rootCaptures.map((capture) => capture.sessionId)).size).toBe(
        session === 'fresh' ? 2 : 1,
      )
      const events = (await journal.loadTree(runId)) ?? []
      const retained: Array<{
        attemptId: string
        node: { nodeId: string }
        taskRef: string
        harnessTranscript: HarnessTranscriptEvidence
      }> = []
      for (const event of events) {
        if (event.kind !== 'execution-evidence') continue
        const value = await blobs.get(event.outRef)
        expect(value).toMatchObject({ kind: 'harness-transcript', schemaVersion: 1 })
        // The record holds content; the journal row names the exact attempt.
        expect(value).not.toHaveProperty('node.attemptId')
        expect(event.attemptId).toEqual(expect.any(String))
        retained.push({
          ...(value as Omit<(typeof retained)[number], 'attemptId'>),
          attemptId: event.attemptId!,
        })
      }
      expect(retained).toHaveLength(4)
      expect(new Set(retained.map((value) => value.attemptId)).size).toBe(4)
      const rootEvidence = retained.filter((value) => value.node.nodeId === runId)
      expect(await blobs.get(rootEvidence[0]!.taskRef)).toEqual(task)
      expect(await blobs.get(rootEvidence[1]!.taskRef)).not.toEqual(task)
      for (const evidence of retained) {
        if (evidence === rootEvidence[1] && failFinal) {
          expect(evidence.harnessTranscript).toEqual({
            status: 'unavailable',
            reason: 'capture-failed',
          })
          continue
        }
        const artifact = await harnessTranscriptArtifact(evidence.harnessTranscript, blobs)
        expect(artifact?.binding?.node?.attemptId).toBe(evidence.attemptId)
        const request = requests.find(
          (request) => request.run_id === artifact?.binding?.runs[0]?.runId,
        )
        expect(request).toBeDefined()
        expect(artifact?.files[0]?.content).toContain(JSON.stringify(request!.messages))
      }
      if (failFinal)
        expect(result.rootHarnessTranscript).toEqual({
          status: 'unavailable',
          reason: 'capture-failed',
        })
      else
        expect(result.rootHarnessTranscript).toMatchObject({
          status: 'available',
          coverageComplete: true,
        })
      const manager = events.find((event) => event.kind === 'spawned' && event.label === 'manager')
      expect(manager).toBeDefined()
      const settledManager = events.find(
        (event) => event.kind === 'settled' && event.id === manager?.id,
      )
      expect(settledManager).toMatchObject({
        harnessTranscript: { status: 'available', coverageComplete: true },
      })
    },
  )

  it.each([
    { label: 'unchecked bridge leaf', tools: [], inherit: false, runs: true },
    { label: 'explicit submit grant', tools: ['submit_result'], inherit: false, runs: false },
    { label: 'inherited completion grant', tools: [], inherit: true, runs: false },
  ])('keeps null child-check selection honest with $label', async ({ tools, inherit, runs }) => {
    const requests: BridgeRequest[] = []
    const blobs = new InMemoryResultBlobStore()
    const events: SpawnEvent[] = []
    const childProfile = codexTestProfile('unchecked-child', 'Report the measurement.', tools)
    let checkerCalls = 0
    const firstTurn = firstTurnOf()
    server = createBridgeServer(async (req, res) => {
      try {
        const body = await readJson(req)
        requests.push(body)
        const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
        if (body.agent_profile.name === 'root' && coordination?.url && firstTurn('root')) {
          await callCoordination(coordination.url, 'spawn_worker', {
            profile: childProfile,
            task: 'Return the unassessed measurement.',
          })
        }
        respondWithBridgeStream(
          res,
          body,
          successStream('Measured result awaiting outside assessment.'),
        )
      } catch (error) {
        res.writeHead(500)
        res.end(String(error))
      }
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const runId = 'unchecked-managed-child'
    const result = await supervise(
      codexTestProfile('root', 'Lead.', ['spawn_worker', 'submit_result']),
      'Collect a report without judging the child.',
      {
        backend: { backend: 'bridge', bridgeUrl: `http://127.0.0.1:${port}`, bridgeBearer: 'test' },
        budget: { maxIterations: 10, maxTokens: 100_000 },
        perWorker: { maxIterations: 4, maxTokens: 10_000 },
        deliverable: {
          describe: 'Outside assessment remains pending.',
          check: () => {
            checkerCalls += 1
            return false
          },
        },
        resolveDeliverable: () => null,
        continuation: testContinuation({ deadline: 1 }),
        inheritSpawnRights: inherit,
        driverRetry: { enabled: false },
        journal: recordingJournal(events),
        blobs,
        runId,
      },
    )
    expect(requests.map((request) => request.agent_profile.name)).toEqual(
      runs ? ['root', 'unchecked-child', 'root'] : ['root', 'root'],
    )
    if (runs) {
      const child = requests[1]!
      const { tools: _childTools, ...visibleChildProfile } = childProfile
      expect(canonicalAgentProfileDigest(child.agent_profile)).toBe(
        canonicalAgentProfileDigest(visibleChildProfile),
      )
    }
    const settled = events.filter((event) => event.kind === 'settled')
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ status: runs ? 'done' : 'down' })
    expect(settled[0]).not.toHaveProperty('verdict.valid', true)
    if (runs) expect(settled[0]).not.toHaveProperty('verdict')
    else expect(JSON.stringify(settled)).toContain('unavailable')
    expect(result.kind).toBe('no-winner')
    expect(checkerCalls).toBe(0)
  })

  it('resolves mounted resource paths through bridge root, child and grandchild managers', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'nested-bridge-resources-'))
    const skill = '# Profile authoring\nKeep the exact mounted bytes: αβ.\n'
    await writeFile(join(directory, 'root-skill.md'), skill)
    const requests: BridgeRequest[] = []
    const receipts: unknown[] = []
    const journal = new InMemorySpawnJournal()
    const blobs = new InMemoryResultBlobStore()
    const firstTurn = firstTurnOf()
    server = createBridgeServer(async (req, res) => {
      try {
        const body = await readJson(req)
        requests.push(body)
        const name = body.agent_profile.name
        const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
        if (name === 'manager') {
          // The bridge materializes the exact child resource before that manager delegates it.
          const resource = body.agent_profile.resources?.skills?.[0]
          if (resource?.kind !== 'inline' || typeof resource.content !== 'string') {
            throw new Error('manager did not receive inline skill bytes')
          }
          await writeFile(join(directory, 'child-skill.md'), resource.content)
        }
        if (coordination?.url && firstTurn(name)) {
          const profile: AgentProfile = {
            ...codexTestProfile(
              name === 'root' ? 'manager' : 'grandchild',
              undefined,
              name === 'root' ? ['spawn_worker'] : [],
            ),
            resources: {
              skills: [
                {
                  kind: 'inline',
                  name: 'profile-authoring',
                  path: name === 'root' ? 'root-skill.md' : 'child-skill.md',
                },
              ],
            },
          }
          const response = await fetch(coordination.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: name,
              method: 'tools/call',
              params: {
                name: 'spawn_worker',
                arguments: { profile, task: 'Use the mounted method.' },
              },
            }),
          })
          const payload = (await response.json()) as {
            result?: { content?: Array<{ text?: string }> }
          }
          const result = JSON.parse(payload.result?.content?.[0]?.text ?? '{}')
          receipts.push(result)
          if (!response.ok || typeof result.workerId !== 'string') {
            throw new Error(`resource spawn refused: ${JSON.stringify(result)}`)
          }
        }
        respondWithBridgeStream(res, body, successStream('resource consumer completed'))
      } catch (error) {
        res.writeHead(500)
        res.end(String(error))
      }
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      await supervise(
        codexTestProfile('root', undefined, ['spawn_worker']),
        'Delegate the exact mounted method through two generations.',
        {
          backend: {
            backend: 'bridge',
            bridgeUrl: `http://127.0.0.1:${port}`,
            bridgeBearer: 'test',
            cwd: directory,
          },
          budget: { maxIterations: 20, maxTokens: 100_000 },
          perWorker: { maxIterations: 8, maxTokens: 20_000 },
          maxDepth: 3,
          driverRetry: { enabled: false },
          journal,
          blobs,
          runId: 'resource-tree',
        },
      )
      // Each manager is woken once with its worker's result: the manager, then the root.
      expect(requests.map((request) => request.agent_profile.name)).toEqual([
        'root',
        'manager',
        'grandchild',
        'manager',
        'root',
      ])
      for (const request of requests.slice(1, 3)) {
        expect(request.agent_profile.resources?.skills?.[0]).toEqual({
          kind: 'inline',
          name: 'profile-authoring',
          content: skill,
        })
      }
      expect(receipts).toEqual([
        expect.objectContaining({
          resourcesFromPath: [
            {
              at: 'skills[0]',
              path: 'root-skill.md',
              byteLength: Buffer.byteLength(skill),
              sha256: sha256Bytes(Buffer.from(skill)).replace('sha256:', ''),
              readFrom: await realpath(join(directory, 'root-skill.md')),
            },
          ],
        }),
        expect.objectContaining({
          resourcesFromPath: [
            {
              at: 'skills[0]',
              path: 'child-skill.md',
              byteLength: Buffer.byteLength(skill),
              sha256: sha256Bytes(Buffer.from(skill)).replace('sha256:', ''),
              readFrom: await realpath(join(directory, 'child-skill.md')),
            },
          ],
        }),
      ])
      expect(await replaySpawnTree(journal, blobs, 'resource-tree/resource-tree:s0')).toHaveLength(
        1,
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('cancels a quiet external invocation from its durable request without admitting a successor', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'external-run-cancel-'))
    const requests: BridgeRequest[] = []
    const cancelled: string[] = []
    const handle = createRootHandle<unknown>()
    let started!: () => void
    const firstRequest = new Promise<void>((resolve) => {
      started = resolve
    })
    server = createBridgeServer(async (req, res) => {
      const cancelledId = cancelledRunId(req.url)
      if (cancelledId !== undefined) {
        cancelled.push(cancelledId)
        respondWithTerminalCancellation(res, cancelledId)
        return
      }
      const body = await readJson(req)
      requests.push(body)
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-run-id': body.run_id,
        'x-run-request-digest': TEST_RUN_DIGEST,
      })
      res.write(
        `id: 1\ndata: ${JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0.01, cost_known: true, cost_provenance: 'provider-receipt' } })}\n\n`,
      )
      started()
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    let finished = false
    const running = supervise(codexTestProfile('root'), 'Continue until cancelled.', {
      rootHandle: handle,
      runDir: directory,
      runId: 'external-cancel',
      backend: { backend: 'bridge', bridgeUrl: `http://127.0.0.1:${port}`, bridgeBearer: 'test' },
      budget: { maxIterations: 10, maxTokens: 100_000 },
    }).finally(() => {
      finished = true
    })
    try {
      await firstRequest
      expect(cancelRun(directory, 'cancel-active', { operator: 'test' }).effect).toBe('unknown')
      await expect.poll(() => cancelled.length).toBe(1)
      const result = await running
      expect(result).toMatchObject({ kind: 'no-winner', reason: 'cancelled' })
      expect(requests).toHaveLength(1)
      expect(cancelled).toEqual([requests[0]!.run_id])
      expect(readRunCancellation(directory, 'cancel-active')?.effect).toBe('cancelled')
    } finally {
      if (!finished) handle.abort('test cleanup')
      await running
      server.closeAllConnections()
      await rm(directory, { recursive: true, force: true })
    }
  })
  it.each([
    ['memory', false],
    ['file', true],
  ] as const)(
    'retains unassessed nested completion and its leaf artifact with %s blobs (manager throws: %s)',
    async (storage, managerThrows) => {
      const directory = await mkdtemp(join(tmpdir(), 'unassessed-nested-'))
      const blobs =
        storage === 'file' ? new FileResultBlobStore(directory) : new InMemoryResultBlobStore()
      const journal = new InMemorySpawnJournal()
      const requests: string[] = []
      const firstTurn = firstTurnOf()
      server = createBridgeServer(async (req, res) => {
        try {
          const body = await readJson(req)
          const name = body.agent_profile.name ?? ''
          requests.push(name)
          const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
          const first = coordination?.url !== undefined && firstTurn(name)
          if (coordination?.url && first) {
            await callCoordination(coordination.url, 'spawn_worker', {
              profile:
                name === 'root'
                  ? codexTestProfile('manager', 'Inspect the leaf artifact.', ['spawn_worker'])
                  : codexTestProfile('leaf', 'Return the measured artifact.'),
              task: 'Measure the payload.',
            })
          }
          // The manager fails on its wake, after its leaf delivered the artifact.
          if (name === 'manager' && managerThrows && !first) {
            throw new Error('manager execution failed')
          }
          respondWithBridgeStream(
            res,
            body,
            successStream(name === 'leaf' ? 'MEASURED=42' : 'unassessed report'),
          )
        } catch (error) {
          res.writeHead(500)
          res.end(String(error))
        }
      })
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      try {
        const result = await supervise(
          codexTestProfile('root', 'Inspect the manager.', ['spawn_worker']),
          'Run an ungraded recursive measurement.',
          {
            backend: {
              backend: 'bridge',
              bridgeUrl: `http://127.0.0.1:${port}`,
              bridgeBearer: 'test',
            },
            budget: { maxIterations: 20, maxTokens: 100_000 },
            perWorker: { maxIterations: 8, maxTokens: 20_000 },
            maxDepth: 3,
            driverRetry: { enabled: false },
            journal,
            blobs,
            runId: 'unassessed',
          },
        )
        expect(requests).toEqual(['root', 'manager', 'leaf', 'manager', 'root'])
        expect(result.kind).toBe('no-winner')
        const parentRows = await replaySpawnTree(journal, blobs, 'unassessed')
        expect(parentRows).toHaveLength(1)
        if (managerThrows) {
          expect(parentRows[0]).toMatchObject({
            kind: 'down',
            reason: expect.stringContaining('manager execution failed'),
          })
        } else {
          expect(parentRows[0]).toMatchObject({
            kind: 'done',
            out: { content: 'unassessed report' },
          })
        }
        if (parentRows[0]?.kind === 'done') {
          expect(parentRows[0].verdict).toBeUndefined()
        }
        const leafRows = await replaySpawnTree(journal, blobs, 'unassessed/unassessed:s0')
        expect(leafRows).toHaveLength(1)
        expect(leafRows[0]).toMatchObject({ kind: 'done', out: { content: 'MEASURED=42' } })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it('forcefully steers a live bridge root and resumes the same manager session', async () => {
    const requests: BridgeRequest[] = []
    const cancelled: string[] = []
    let markFirstRequest!: () => void
    const firstRequest = new Promise<void>((resolve) => {
      markFirstRequest = resolve
    })
    server = createBridgeServer(async (req, res) => {
      const cancelledId = cancelledRunId(req.url)
      if (cancelledId !== undefined) {
        cancelled.push(cancelledId)
        respondWithTerminalCancellation(res, cancelledId)
        return
      }
      const body = await readJson(req)
      requests.push(body)
      if (requests.length === 1) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-run-id': body.run_id,
          'x-run-request-digest': TEST_RUN_DIGEST,
        })
        res.write(
          `id: 1\ndata: ${JSON.stringify({ usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0.01, cost_known: true, cost_provenance: 'provider-receipt' } })}\n\n`,
        )
        markFirstRequest()
        return
      }
      respondWithBridgeStream(res, body, successStream('corrected manager turn'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const handle = createRootHandle<unknown>()
    const running = supervise(
      {
        name: 'pi-leader',
        harness: 'codex',
        prompt: { systemPrompt: 'Lead the pursuit.' },
        model: { provider: 'openai', default: 'gpt-5.6' },
      },
      'Choose the next experiment.',
      {
        rootHandle: handle,
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 4, maxTokens: 10_000 },
      },
    )

    await firstRequest
    expect(
      handle.deliver({
        steer: 'replace the weak plan with the falsification test',
        interrupt: true,
      }),
    ).toBe(true)
    await running

    expect(requests).toHaveLength(2)
    expect(cancelled).toEqual([requests[0]?.run_id])
    expect(requests[1]?.session_id).toBe(requests[0]?.session_id)
    expect(requests[1]?.messages).toEqual([
      {
        role: 'user',
        content: expect.stringContaining('replace the weak plan with the falsification test'),
      },
    ])
    expect(() => handle.deliver({ steer: 'after completion' })).toThrow()
  })

  it('meters an interrupted preflight as zero spend before the resumed paid attempt', async () => {
    const runId = 'bridge-preflight-meter-order'
    const events: SpawnEvent[] = []
    const journal = recordingJournal(events)
    const handle = createRootHandle<unknown>()
    let routeReads = 0
    let markFirstRouteRead!: () => void
    const firstRouteRead = new Promise<void>((resolve) => {
      markFirstRouteRead = resolve
    })
    const requests: BridgeRequest[] = []
    server = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            capabilities: {
              profileMaterialization: 'cli-bridge.profile-materialization.v2',
              usageCostProvenance: 'cli-bridge.usage-cost.v1',
              runtimeAttachments: { mcp: true },
            },
          }),
        )
        return
      }
      if (req.method === 'GET' && req.url?.startsWith('/v1/capabilities?model=')) {
        routeReads += 1
        if (routeReads === 1) {
          markFirstRouteRead()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ available: true }))
        return
      }
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ admission: { active: 0, maxActive: 4 } }))
        return
      }
      const body = await readJson(req)
      requests.push(body)
      const servedModel = 'openai/test@fp_preflight_resume'
      const stream = [
        `data: ${JSON.stringify({ model: servedModel, choices: [{ delta: { content: 'served' } }] })}`,
        `data: ${JSON.stringify({
          model: servedModel,
          usage: { prompt_tokens: 3, completion_tokens: 1, cost: 0.01 },
        })}`,
        'data: [DONE]',
        '',
      ].join('\n\n')
      respondWithBridgeStream(res, body, stream)
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const running = supervise(codexTestProfile('bridge-root', 'Lead.'), 'Choose.', {
      rootHandle: handle,
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      driverRetry: { enabled: false },
      journal,
      runId,
    })

    await firstRouteRead
    expect(handle.deliver({ steer: 'use the corrected plan', interrupt: true })).toBe(true)
    await running

    expect(routeReads).toBe(2)
    expect(requests).toHaveLength(1)
    const metered = events.filter(
      (event): event is Extract<typeof event, { kind: 'metered' }> =>
        event.kind === 'metered' && event.id === runId,
    )
    expect(metered).toHaveLength(2)
    expect(metered[0]).toMatchObject({
      spend: { iterations: 0, tokens: { input: 0, output: 0 }, usd: 0 },
      providerModel: {
        attempts: [{ observations: [], providerDispatch: 'not_started' }],
      },
    })
    expect(metered[1]).toMatchObject({
      spend: { tokens: { input: 3, output: 1 }, usd: 0.01 },
      providerModel: {
        attempts: [{ observations: ['openai/test@fp_preflight_resume'] }],
      },
    })
  })

  it('re-enters the run when a silent root turn runs out its bridge deadline', async () => {
    // magnetar-rust-20261019b: one silent root turn hit timeoutMs 14,400,000 and the AbortError it
    // surfaced as settled a 48-hour run at 4 hours.
    const chats: string[] = []
    const cancels: string[] = []
    server = createBridgeServer(async (req, res) => {
      const cancelled = cancelledRunId(req.url)
      if (cancelled !== undefined) {
        cancels.push(cancelled)
        respondWithTerminalCancellation(res, cancelled)
        return
      }
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const body = await readJson(req)
      chats.push(body.run_id)
      if (chats.length === 1) {
        // The turn opens its stream and then says nothing, as the 4-hour root turn did.
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-run-id': body.run_id,
          'x-run-request-digest': TEST_RUN_DIGEST,
        })
        return
      }
      respondWithBridgeStream(res, body, successStream('managed after the timed-out turn'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const attempts: DriverAttemptRecord[] = []
    const result = await supervise(codexTestProfile('bridge-root', 'Lead.'), 'Choose.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
        timeoutMs: 300,
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      driverRetry: { initialBackoffMs: 1 },
      onDriverAttempt: (attempt) => void attempts.push(attempt),
    })
    expect(attempts.map((attempt) => attempt.stop ?? attempt.classification)).toEqual([
      'transient',
      'completed',
    ])
    expect(attempts[0]?.error).toContain('ran out its 300 ms deadline')
    expect(chats).toHaveLength(2)
    expect(cancels).toEqual([chats[0]])
    expect(result.kind === 'no-winner' ? result.reason : 'winner').not.toBe('driver-failed')
  })

  it('cuts a silent model call at modelSilenceMs and re-enters the run', async () => {
    const chats: string[] = []
    const cancels: string[] = []
    server = createBridgeServer(
      async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) {
          cancels.push(cancelled)
          respondWithTerminalCancellation(res, cancelled)
          return
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        const body = await readJson(req)
        chats.push(body.run_id)
        if (chats.length === 1) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'x-run-id': body.run_id,
            'x-run-request-digest': TEST_RUN_DIGEST,
          })
          return
        }
        respondWithBridgeStream(res, body, successStream('managed after the silent call'))
      },
      { toolCallSpans: true },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const attempts: DriverAttemptRecord[] = []
    const startedAt = Date.now()
    await supervise(codexTestProfile('bridge-root', 'Lead.'), 'Choose.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
        modelSilenceMs: 300,
        timeoutMs: 60_000,
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      driverRetry: { initialBackoffMs: 1 },
      onDriverAttempt: (attempt) => void attempts.push(attempt),
    })
    // Cut at the silence bound, long before the turn's own 60 s deadline.
    expect(Date.now() - startedAt).toBeLessThan(10_000)
    expect(attempts.map((attempt) => attempt.stop ?? attempt.classification)).toEqual([
      'transient',
      'completed',
    ])
    expect(attempts[0]?.error).toContain('sent nothing for 300 ms with no tool call open')
    expect(cancels).toEqual([chats[0]])
  })

  it.each([
    ['continues in its session', undefined],
    ['fails when it has no turn left', 1],
  ])('a worker whose model goes silent past the run limit %s', async (_then, maxTurns) => {
    const chats: BridgeRequest[] = []
    const cancels: string[] = []
    server = createBridgeServer(
      async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) {
          cancels.push(cancelled)
          respondWithTerminalCancellation(res, cancelled)
          return
        }
        const body = await readJson(req)
        chats.push(body)
        if (chats.length > 1) {
          respondWithBridgeStream(res, body, successStream('finished after the silent call'))
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-run-id': body.run_id,
          'x-run-request-digest': TEST_RUN_DIGEST,
        })
        const delta = { choices: [{ delta: { content: 'I think about' } }] }
        res.write(numberSseDataFrames(`data: ${JSON.stringify(delta)}\n\n`))
      },
      { toolCallSpans: true },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const { signal } = new AbortController()
    const executor = createExecutor({
      backend: 'bridge',
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-token',
    })(
      {
        profile: {
          ...codexTestProfile('worker'),
          model: {
            provider: 'openai',
            default: 'test',
            ...(maxTurns === undefined ? {} : { metadata: { maxTurns } }),
          },
        },
        harness: null,
      },
      { signal },
    )
    const worked = withRuntimeLimits({ 'model-silence-seconds': 0.3 }, async () => {
      for await (const _event of executor.execute(
        'Do the work.',
        signal,
      ) as AsyncIterable<unknown>);
    })
    if (maxTurns !== undefined) {
      // An unfinished turn is no result: the worker must not settle as done with an empty answer.
      await expect(worked).rejects.toThrow('sent nothing for 300 ms with no tool call open')
      expect(cancels).toEqual(chats.map(({ run_id }) => run_id))
      expect(chats).toHaveLength(1)
      return
    }
    await worked
    expect(chats.map(({ messages }) => messages.at(-1)?.content)).toEqual([
      'Do the work.',
      LEAF_CONTINUATION_TASK,
    ])
    expect(chats[1]?.session_id).toBe(chats[0]?.session_id)
    expect(cancels).toEqual([chats[0]?.run_id])
    expect(JSON.stringify(executor.resultArtifact())).toContain('finished after the silent call')
  })

  it.each([
    ['settles with the result that run finished with', 'done', false, 0],
    ['settles with that result when the first cancel loses its connection', 'done', false, 1],
    ['stays pending when that result cannot be read', 'done', true, 0],
    ['stays pending when the bridge cannot say how the run ended', 'unknown', false, 0],
  ] as const)('worker whose run ended before the cut %s', async (_, status, expired, drop) => {
    const bridge = runEndedInSilence(status, expired, drop)
    const { chats } = bridge
    server = bridge.server
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const { signal } = new AbortController()
    const executor = createExecutor({
      backend: 'bridge',
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-token',
      modelSilenceMs: 300,
    })({ profile: codexTestProfile('worker'), harness: null }, { signal })
    const failure = await (async () => {
      const events = executor.execute('Do the work.', signal) as AsyncIterable<unknown>
      for await (const _event of events);
    })().then(
      () => undefined,
      (error: unknown) => error,
    )
    const runs = new Set(chats.map(({ runId }) => runId))
    expect(runs.size, 'runs paid for one finished turn').toBe(1)
    if (status === 'unknown' || expired) {
      expect(failure).toBeInstanceOf(RetainedExecutionPendingError)
      return
    }
    expect(failure, 'why the finished run was not read').toBeUndefined()
    expect(chats.map(({ after }) => after)).toEqual([undefined, '1'])
    expect(JSON.stringify(executor.resultArtifact())).toContain('The answer is 42')
  })

  it('drives a manager again after an unread run, and its worker goes on', async () => {
    const managerRuns: string[] = []
    const prompts: string[] = []
    const cancels: string[] = []
    const events: SpawnEvent[] = []
    const attempts: DriverAttemptRecord[] = []
    let workerRuns = 0
    let finishWorker!: () => void
    const workerMayFinish = new Promise<void>((resolve) => {
      finishWorker = resolve
    })
    server = createBridgeServer(
      async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) {
          cancels.push(cancelled)
          return respondWithTerminalCancellation(res, cancelled, 'done')
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        const body = await readJson(req)
        if (body.agent_profile.name === 'worker') {
          workerRuns += 1
          // An open tool call holds the worker's own silence clock.
          const call = { index: 0, id: 'build', type: 'function' }
          startBridgeStream(res, body, {
            tool_calls: [{ ...call, function: { name: 'Bash', arguments: '{}' } }],
          })
          await workerMayFinish
          respondWithBridgeStream(res, body, successStream('RESULT=42'), false, 1)
          return
        }
        if (managerRuns.includes(body.run_id)) return respondWithExpiredReplay(res)
        managerRuns.push(body.run_id)
        prompts.push(body.messages.at(-1)?.content ?? '')
        if (managerRuns.length === 1) {
          const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
          await callCoordination(String(coordination?.url), 'spawn_worker', {
            profile: codexTestProfile('worker', 'Measure.'),
            task: 'Return RESULT=42.',
          })
          startBridgeStream(res, body, { content: 'I started a worker.' })
          return
        }
        finishWorker()
        respondWithBridgeStream(res, body, successStream('managed'))
      },
      { toolCallSpans: true },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await supervise(codexTestProfile('root', 'Lead.', ['spawn_worker']), 'Delegate.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
        modelSilenceMs: 1_000,
      },
      budget: { maxIterations: 20, maxTokens: 200_000 },
      perWorker: { maxIterations: 4, maxTokens: 20_000 },
      continuation: testContinuation({ deadline: 1 }),
      driverRetry: { initialBackoffMs: 1 },
      journal: recordingJournal(events),
      onDriverAttempt: (attempt) => void attempts.push(attempt),
      runId: 'unread-manager-turn',
    })
    expect(managerRuns.length, 'manager turns').toBeGreaterThan(1)
    expect(attempts[0]).toMatchObject({ classification: 'transient' })
    expect(attempts[0]?.stop).toBeUndefined()
    // The team is untouched: one worker, one paid run, never cancelled, and its result is in.
    expect(cancels).toEqual([managerRuns[0]])
    expect(workerRuns).toBe(1)
    expect(events.filter((event) => event.kind === 'settled')).toMatchObject([{ status: 'done' }])
    // The turn that is paid again starts from the coordinator's state and does not start it over.
    expect(prompts[1]).toContain('Do not spawn a replacement for a worker that is running')
  })

  it('tells a manager to use a new key when a Bridge worker ended in doubt', async () => {
    const workerRuns: string[] = []
    const answers: string[] = []
    let managerTurns = 0
    server = createBridgeServer(
      async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) {
          return respondWithTerminalCancellation(res, cancelled, 'unknown')
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        const body = await readJson(req)
        if (body.agent_profile.name === 'worker') {
          workerRuns.push(body.run_id)
          if (workerRuns.length === 1) startBridgeStream(res, body, { content: 'I think about' })
          else respondWithBridgeStream(res, body, successStream('RESULT=42'))
          return
        }
        managerTurns += 1
        const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
        const spawn = (key: string) =>
          callCoordination(String(coordination?.url), 'spawn_worker', {
            profile: codexTestProfile('worker', 'Measure.'),
            task: 'Return RESULT=42.',
            key,
          })
        if (managerTurns === 1) await spawn('measure')
        if (managerTurns === 2) answers.push(await spawn('measure'), await spawn('measure-again'))
        respondWithBridgeStream(res, body, successStream('managed'))
      },
      { toolCallSpans: true },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await supervise(codexTestProfile('root', 'Lead.', ['spawn_worker']), 'Delegate.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
        modelSilenceMs: 1_000,
      },
      budget: { maxIterations: 20, maxTokens: 200_000 },
      perWorker: { maxIterations: 4, maxTokens: 20_000 },
      continuation: testContinuation({ deadline: 1 }),
      driverRetry: { enabled: false },
      runId: 'bridge-worker-in-doubt',
    })
    expect(answers[0]).toContain('in-doubt')
    expect(answers[0]).toContain('spawn it under a new key')
    expect(answers[0]).not.toContain('recover that exact execution')
    // The advice works: the second key pays for a second run, and the first never ran again.
    expect(answers[1]).toContain('workerId')
    expect(new Set(workerRuns).size).toBe(2)
    expect(workerRuns).toHaveLength(2)
  })

  it('keeps a turn whose tool call stays open longer than modelSilenceMs', async () => {
    // magnetar-rust-20261018b ran one tool for 32 minutes with no output; here the call stays open
    // for three times the bound.
    const chats: string[] = []
    const cancels: string[] = []
    const toolStream = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'running the build' } }] })}`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call-1',
                  type: 'function',
                  function: { name: 'shell', arguments: JSON.stringify({ cmd: 'make' }) },
                },
              ],
            },
          },
        ],
      })}`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_results: [{ id: 'call-1', name: 'shell', status: 'completed', output: 'ok' }],
            },
          },
        ],
      })}`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'built' } }] })}`,
      `data: ${JSON.stringify({ usage: { prompt_tokens: 11, completion_tokens: 7, cost: 0.01 } })}`,
      'data: [DONE]',
      '',
    ].join('\n\n')
    server = createBridgeServer(
      async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) {
          cancels.push(cancelled)
          respondWithTerminalCancellation(res, cancelled)
          return
        }
        if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
          return
        }
        const body = await readJson(req)
        chats.push(body.run_id)
        // Frame the whole stream as the bridge would, then hold everything after the tool call.
        let framed = ''
        let headers: Record<string, string> = {}
        respondWithBridgeStream(
          {
            writeHead: (_status: number, sent: Record<string, string>) => {
              headers = sent
            },
            end: (text: string) => {
              framed = text
            },
          } as unknown as ServerResponse,
          body,
          toolStream,
        )
        const split = framed.indexOf('id: ', framed.indexOf('"tool_calls"'))
        res.writeHead(200, headers)
        res.write(framed.slice(0, split))
        await new Promise((resolve) => setTimeout(resolve, 900))
        res.end(framed.slice(split))
      },
      { toolCallSpans: true },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const attempts: DriverAttemptRecord[] = []
    await supervise(codexTestProfile('bridge-root', 'Lead.'), 'Choose.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
        modelSilenceMs: 300,
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      driverRetry: { initialBackoffMs: 1 },
      onDriverAttempt: (attempt) => void attempts.push(attempt),
    })
    expect(attempts.map((attempt) => attempt.stop ?? attempt.classification)).toEqual(['completed'])
    expect(chats).toHaveLength(1)
    expect(cancels).toEqual([])
  })

  it.each([
    ['continues when the end of an open command never comes', 'bash', 2],
    ['waits for a quiet subagent', 'task', 1],
  ] as const)('a worker %s', async (_, tool, turns) => {
    const chats: BridgeRequest[] = []
    const cancels: string[] = []
    let texts = 0
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    server = createBridgeServer(
      async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) {
          cancels.push(cancelled)
          respondWithTerminalCancellation(res, cancelled)
          return
        }
        const body = await readJson(req)
        chats.push(body)
        if (chats.length > 1) return respondWithBridgeStream(res, body, successStream('done after'))
        const call = { index: 0, id: 'call-1', type: 'function' }
        startBridgeStream(res, body, {
          tool_calls: [{ ...call, function: { name: tool, arguments: '{"a":1}' } }],
        })
        // The model writes for longer than the limit beside its open call, and then all is quiet.
        while (texts < 5) {
          await wait(300)
          texts += 1
          const frame = { choices: [{ delta: { content: `${texts}` } }] }
          res.write(numberSseDataFrames(`data: ${JSON.stringify(frame)}\n\n`, texts))
        }
        await wait(2_500)
        if (!res.closed) respondWithBridgeStream(res, body, successStream('done'), false, texts + 1)
      },
      { toolCallSpans: true },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const { signal } = new AbortController()
    const executor = createExecutor({
      backend: 'bridge',
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-token',
    })({ profile: codexTestProfile('worker'), harness: null }, { signal })
    const limits = { 'model-silence-seconds': 'unlimited', 'open-tool-silence-seconds': 1 } as const
    await withRuntimeLimits(limits, async () => {
      const events = executor.execute('Do the work.', signal) as AsyncIterable<unknown>
      for await (const _event of events);
    })
    expect(texts).toBe(5)
    expect(chats).toHaveLength(turns)
    expect(new Set(chats.map(({ session_id }) => session_id)).size).toBe(1)
    expect(cancels).toEqual(turns === 2 ? [chats[0]?.run_id] : [])
  })

  it('continues a silent worker on a route that does not report a call when it starts', {
    timeout: 15_000,
  }, async () => {
    const chats: BridgeRequest[] = []
    const cancels: string[] = []
    server = createBridgeServer(async (req, res) => {
      const cancelled = cancelledRunId(req.url)
      if (cancelled !== undefined) {
        cancels.push(cancelled)
        respondWithTerminalCancellation(res, cancelled)
        return
      }
      const body = await readJson(req)
      chats.push(body)
      if (chats.length > 1) return respondWithBridgeStream(res, body, successStream('done after'))
      startBridgeStream(res, body, { content: 'I think about' })
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const { signal } = new AbortController()
    const executor = createExecutor({
      backend: 'bridge',
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-token',
    })({ profile: codexTestProfile('worker'), harness: null }, { signal })
    // The silence may be a tool that this route hides, so the model's own limit cannot cut it.
    const limits = { 'model-silence-seconds': 0.1, 'open-tool-silence-seconds': 1 }
    const startedAt = Date.now()
    await withRuntimeLimits(limits, async () => {
      const events = executor.execute('Do the work.', signal) as AsyncIterable<unknown>
      for await (const _event of events);
    })
    expect(Date.now() - startedAt).toBeGreaterThan(900)
    expect(chats).toHaveLength(2)
    expect(chats[1]?.session_id).toBe(chats[0]?.session_id)
    expect(cancels).toEqual([chats[0]?.run_id])
  })

  it('refuses modelSilenceMs on an opencode route that does not declare toolCallSpans', async () => {
    // cli-bridge's opencode backend reports a tool call only once it has finished: on
    // magnetar-rust-20261018b a 32-minute tool left no event for 32.4 minutes.
    const chats: string[] = []
    server = createBridgeServer(async (req, res) => {
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const body = await readJson(req)
      chats.push(body.run_id)
      respondWithBridgeStream(res, body, successStream('should not run'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const attempts: DriverAttemptRecord[] = []
    const opencodeRoot: AgentProfile = {
      name: 'bridge-root',
      harness: 'opencode',
      model: { provider: 'zai', default: 'glm-5.3' },
      prompt: { systemPrompt: 'Lead.' },
    }
    const result = await supervise(opencodeRoot, 'Choose.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
        modelSilenceMs: 900_000,
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      driverRetry: { initialBackoffMs: 1 },
      onDriverAttempt: (attempt) => void attempts.push(attempt),
    })
    expect(chats).toEqual([])
    expect(attempts).toHaveLength(1)
    expect(attempts[0]?.classification).toBe('terminal')
    expect(attempts[0]?.error).toContain('does not declare toolCallSpans')
    expect(result.kind).toBe('no-winner')
  })

  it('maxTurns caps the bridge manager turns; the same run without it keeps resuming', async () => {
    // The harness owns its own loop, so `maxTurns` can only bound it at a turn boundary. Each
    // steer would produce one more bridge request; the cap stops the loop after N of them.
    async function runWithCap(maxTurns?: number): Promise<number> {
      const requests: BridgeRequest[] = []
      const steersToSend = 4
      const handle = createRootHandle<unknown>()
      const local = createBridgeServer(async (req, res) => {
        const cancelledId = cancelledRunId(req.url)
        if (cancelledId !== undefined) {
          respondWithTerminalCancellation(res, cancelledId)
          return
        }
        const body = await readJson(req)
        requests.push(body)
        // Queue the next turn's prompt while the run is provably live: without a pending message
        // the bridge session settles after one turn, so this is what makes a turn CAP observable.
        if (requests.length <= steersToSend)
          handle.deliver({ steer: `continue ${requests.length}` })
        respondWithBridgeStream(res, body, successStream(`manager turn ${requests.length}`))
      })
      await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve))
      const { port } = local.address() as AddressInfo
      try {
        await supervise(
          {
            name: 'pi-leader',
            harness: 'codex',
            prompt: { systemPrompt: 'Lead the pursuit.' },
            model: { provider: 'openai', default: 'gpt-5.6' },
          },
          'Choose the next experiment.',
          {
            rootHandle: handle,
            backend: {
              backend: 'bridge',
              bridgeUrl: `http://127.0.0.1:${port}`,
              bridgeBearer: 'test-token',
            },
            budget: { maxIterations: 20, maxTokens: 100_000 },
            ...(maxTurns === undefined ? {} : { maxTurns }),
          },
        )
      } finally {
        await new Promise((resolve) => local.close(resolve))
      }
      return requests.length
    }

    const capped = await runWithCap(2)
    const uncapped = await runWithCap()
    expect(capped).toBe(2)
    // The control proves the cap did the stopping: identical steer pressure, more turns.
    expect(uncapped).toBeGreaterThan(capped)
  })

  it('meters legacy additive usage from every root bridge iteration', async () => {
    const runId = 'bridge-additive-iteration-accounting'
    const handle = createRootHandle<unknown>()
    const journal = new InMemorySpawnJournal()
    let requests = 0
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests++
      if (requests === 1) handle.deliver({ steer: 'Continue with the second check.' })
      respondWithBridgeStream(
        res,
        body,
        [
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'checked' } }] })}`,
          `data: ${JSON.stringify({ usage: { prompt_tokens: requests === 1 ? 10 : 7, completion_tokens: requests === 1 ? 2 : 3, cost: 0.01 } })}`,
          'data: [DONE]',
          '',
        ].join('\n\n'),
      )
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const result = await supervise(codexTestProfile('root', 'Run both checks.'), 'Check.', {
      rootHandle: handle,
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 4, maxTokens: 100 },
      journal,
      runId,
    })
    expect(requests).toBe(2)
    const metered = ((await journal.loadTree(runId)) ?? []).flatMap((event) =>
      event.kind === 'metered' && event.spend.tokens.input > 0 ? [event.spend.tokens] : [],
    )
    expect(metered).toMatchObject([
      { input: 10, output: 2 },
      { input: 7, output: 3 },
    ])
    expect(result.spentTotal.tokens).toMatchObject({ input: 17, output: 5 })
  })

  it('journals every outstanding served model when a resumed turn dies before terminal proof', async () => {
    const runId = 'bridge-two-outstanding-provider-attempts'
    const journal = new InMemorySpawnJournal()
    const handle = createRootHandle<unknown>()
    const requests: BridgeRequest[] = []
    const firstRequest = new Promise<void>((resolve) => {
      server = createBridgeServer(async (req, res) => {
        const cancelledId = cancelledRunId(req.url)
        if (cancelledId !== undefined) {
          respondWithTerminalCancellation(res, cancelledId)
          return
        }
        const body = await readJson(req)
        requests.push(body)
        if (requests.length === 1) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'x-run-id': body.run_id,
            'x-run-request-digest': TEST_RUN_DIGEST,
          })
          res.write(
            `id: 1\ndata: ${JSON.stringify({
              model: 'openai/test@fp_x',
              usage: {
                prompt_tokens: 13,
                completion_tokens: 5,
                cost: 0.02,
                cost_known: true,
                cost_provenance: 'provider-receipt',
              },
            })}\n\n`,
          )
          setTimeout(resolve, 20)
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-run-id': body.run_id,
          'x-run-request-digest': TEST_RUN_DIGEST,
        })
        res.write(
          `id: 1\ndata: ${JSON.stringify({
            model: 'openai/test@fp_y',
            usage: {
              prompt_tokens: 17,
              completion_tokens: 7,
              cost: 0.03,
              cost_known: true,
              cost_provenance: 'provider-receipt',
            },
          })}\n\n`,
        )
        setTimeout(() => res.socket?.destroy(new Error('socket died before terminal receipt')), 10)
      })
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const running = supervise(codexTestProfile('pi-leader', 'Lead.'), 'Choose.', {
      rootHandle: handle,
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      driverRetry: { enabled: false },
      journal,
      runId,
    })

    await firstRequest
    expect(handle.deliver({ steer: 'continue with the falsification test', interrupt: true })).toBe(
      true,
    )
    const result = await running
    expect(result.kind).toBe('no-winner')
    if (result.kind !== 'no-winner') return
    expect(result.reason).toBe('driver-failed')
    expect(result.providerModel).toMatchObject({
      status: 'unknown',
      reason: 'provider-model-conflict',
    })

    const events = (await journal.loadTree(runId)) ?? []
    const metered = events.filter(
      (event): event is Extract<typeof event, { kind: 'metered' }> => event.kind === 'metered',
    )
    expect(metered.map((event) => event.providerModel?.attempts[0]?.observations[0])).toEqual([
      'openai/test@fp_x',
      'openai/test@fp_y',
    ])
  })

  it('selects heterogeneous leaf completion checks from the exact authorized spawn context', async () => {
    const requests: BridgeRequest[] = []
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests.push(body)
      const content =
        body.agent_profile.name === 'worker'
          ? 'WORK=42'
          : body.agent_profile.name === 'evaluator'
            ? 'EVAL=pass'
            : 'FALLBACK=ready'
      respondWithBridgeStream(res, body, successStream(content))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const contexts: Array<{
      name: string | undefined
      task: unknown
      key: string | undefined
      assignmentId: string
      depth: number
      frozen: boolean
      candidateDigest: string | undefined
    }> = []
    let turn = 0
    const result = await supervise(
      routerTestProfile('root', 'Run all checks.', ['spawn_worker']),
      'Compare implementation and evaluation evidence.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 20, maxTokens: 20_000 },
        perWorker: { maxIterations: 4, maxTokens: 2_000 },
        deliverable: {
          check: (out) =>
            typeof out === 'object' &&
            out !== null &&
            (out as { content?: unknown }).content === 'FALLBACK=ready',
          describe: 'fallback artifact is ready',
        },
        continuation: testContinuation({ deadline: 1 }),
        wake: { debounceMs: 0 },
        brain: async () => {
          turn += 1
          if (turn === 1) {
            return {
              toolCalls: [
                {
                  id: 'worker',
                  name: 'spawn_worker',
                  arguments: JSON.stringify({
                    profile: codexTestProfile('worker'),
                    task: { kind: 'implement', expected: 'WORK=42' },
                    key: 'worker',
                  }),
                },
                {
                  id: 'evaluator',
                  name: 'spawn_worker',
                  arguments: JSON.stringify({
                    profile: codexTestProfile('evaluator'),
                    task: { kind: 'evaluate', expected: 'EVAL=pass' },
                    key: 'evaluator',
                  }),
                },
                {
                  id: 'fallback',
                  name: 'spawn_worker',
                  arguments: JSON.stringify({
                    profile: codexTestProfile('fallback'),
                    task: { kind: 'archive', expected: 'FALLBACK=ready' },
                    key: 'fallback',
                  }),
                },
              ],
            }
          }
          // Every later turn ends the turn: Runtime wakes this manager with each result and
          // completes it once none is left.
          return { content: 'done', toolCalls: [] }
        },
        authorizeSpawn: (input) => ({
          profile: input.profile,
          execution: {
            candidateDigest: canonicalCandidateDigest({ candidate: input.profile.name }),
            correlation: { campaign: 'heterogeneous-checks' },
          },
        }),
        resolveDeliverable: (input) => {
          contexts.push({
            name: input.profile.name,
            task: input.task,
            key: input.key,
            assignmentId: input.assignmentId,
            depth: input.depth,
            frozen:
              Object.isFrozen(input) &&
              Object.isFrozen(input.profile) &&
              Object.isFrozen(input.parent) &&
              Object.isFrozen(input.parentIdentity) &&
              Object.isFrozen(input.execution) &&
              Object.isFrozen(input.task) &&
              Object.isFrozen(input.budget),
            candidateDigest: input.execution.candidateDigest,
          })
          if (input.profile.name === 'fallback') return undefined
          const expected = input.profile.name === 'worker' ? 'WORK=42' : 'EVAL=pass'
          return {
            check: (out) =>
              typeof out === 'object' &&
              out !== null &&
              (out as { content?: unknown }).content === expected,
            describe: `${input.profile.name} emits ${expected}`,
          }
        },
      },
    )

    expect(result.kind).toBe('winner')
    expect(requests.map((request) => request.agent_profile.name).sort()).toEqual([
      'evaluator',
      'fallback',
      'worker',
    ])
    expect(contexts).toHaveLength(3)
    expect(contexts.map((context) => context.name).sort()).toEqual([
      'evaluator',
      'fallback',
      'worker',
    ])
    expect(contexts.every((context) => context.frozen)).toBe(true)
    expect(contexts.map((context) => context.depth)).toEqual([1, 1, 1])
    expect(contexts.map((context) => context.assignmentId).sort()).toEqual([
      'key:evaluator',
      'key:fallback',
      'key:worker',
    ])
    for (const context of contexts) {
      expect(context.candidateDigest).toBe(canonicalCandidateDigest({ candidate: context.name }))
      expect(context.task).toMatchObject({ expected: expect.any(String) })
      expect(context.key).toBe(context.name)
    }
  })

  it('reports and journals a spawn that authorization ran on another model than its parent authored', async () => {
    const requests: BridgeRequest[] = []
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests.push(body)
      respondWithBridgeStream(res, body, successStream('REVIEW=ok'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const events: SpawnEvent[] = []
    const journal = recordingJournal(events)
    const seen: string[] = []
    let turn = 0
    await supervise(
      routerTestProfile('root', 'Get an outside-family review.', ['spawn_worker']),
      'Get an outside-family review.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 8, maxTokens: 8_000 },
        perWorker: { maxIterations: 2, maxTokens: 1_000 },
        journal,
        runId: 'model-substitution',
        continuation: testContinuation({ deadline: 1 }),
        wake: { debounceMs: 0 },
        // magnetar-rust-20261017c: the seat policy re-seated a claude-opus referee on GLM.
        authorizeSpawn: (input) =>
          input.profile.name === 'referee'
            ? {
                profile: {
                  ...input.profile,
                  harness: 'opencode',
                  model: { provider: 'zai-coding-plan', default: 'glm-5.3' },
                },
              }
            : { profile: input.profile },
        brain: async (messages) => {
          turn += 1
          for (const message of messages) {
            if (typeof message.content === 'string') seen.push(message.content)
          }
          if (turn === 1) {
            return {
              toolCalls: [
                {
                  id: 'referee',
                  name: 'spawn_worker',
                  arguments: JSON.stringify({
                    profile: {
                      name: 'referee',
                      harness: 'claude-code',
                      model: { provider: 'anthropic', default: 'claude-opus-5-5' },
                    },
                    task: 'review the release',
                    key: 'referee',
                  }),
                },
                {
                  id: 'worker',
                  name: 'spawn_worker',
                  arguments: JSON.stringify({
                    profile: codexTestProfile('worker'),
                    task: 'build the release',
                    key: 'worker',
                  }),
                },
              ],
            }
          }
          return { content: 'done', toolCalls: [] }
        },
      },
    )

    const substitution = {
      requested: 'claude-code/anthropic/claude-opus-5-5',
      ran: 'opencode/zai-coding-plan/glm-5.3',
    }
    const spawned = events.filter(
      (event): event is Extract<SpawnEvent, { kind: 'spawned' }> => event.kind === 'spawned',
    )
    expect(spawned.find((event) => event.key === 'referee')?.modelSubstitution).toEqual(
      substitution,
    )
    // An authorization that keeps the authored model records nothing.
    expect(spawned.find((event) => event.key === 'worker')).not.toHaveProperty('modelSubstitution')
    // The bridge ran the authorized route, and the manager was told so in the spawn result.
    expect(requests.find((request) => request.agent_profile.name === 'referee')?.model).toContain(
      'glm-5.3',
    )
    const spawnResult = seen.find(
      (text) => text.includes('"workerId"') && text.includes('modelSubstitution'),
    )
    expect(spawnResult).toBeDefined()
    expect(JSON.parse(spawnResult as string)).toMatchObject({
      modelSubstitution: substitution,
      modelWarning: expect.stringContaining(
        'attribute its work to opencode/zai-coding-plan/glm-5.3',
      ),
    })
    const tree = materializeTreeView((await journal.loadTree('model-substitution')) ?? [])
    expect(tree.nodes.filter((node) => node.modelSubstitution !== undefined)).toEqual([
      expect.objectContaining({ modelSubstitution: substitution }),
    ])
  })

  it('refuses an unrouted wire id before any journal entry, naming the id', async () => {
    const requests: BridgeRequest[] = []
    server = createBridgeServer(
      async (req, res) => {
        const body = await readJson(req)
        requests.push(body)
        respondWithBridgeStream(res, body, successStream('never reached'))
      },
      { routedModels: new Set(['pi/tangle-router/glm-5.2']) },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const events: SpawnEvent[] = []
    const journal = recordingJournal(events)
    const toolResults: string[] = []
    let turn = 0
    await supervise(routerTestProfile('root', 'Delegate.', ['spawn_worker']), 'Delegate.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 8, maxTokens: 8_000 },
      perWorker: { maxIterations: 2, maxTokens: 1_000 },
      journal,
      runId: 'unrouted-wire-id',
      brain: async (messages) => {
        turn += 1
        if (turn === 1) {
          return {
            toolCalls: [
              {
                id: 'spawn',
                name: 'spawn_worker',
                arguments: JSON.stringify({
                  profile: {
                    name: 'ghost',
                    harness: 'pi',
                    model: { provider: 'tangle-router', default: 'deepseek-v4-flash' },
                  },
                  task: 'do the work',
                  key: 'ghost',
                }),
              },
            ],
          }
        }
        for (const message of messages) {
          if (typeof message.content === 'string') toolResults.push(message.content)
        }
        return { content: 'done', toolCalls: [] }
      },
    })

    expect(events.filter((event) => event.kind === 'spawned' && event.key === 'ghost')).toEqual([])
    expect(requests).toEqual([])
    const refusal = toolResults.find((text) => text.includes('preflight-refused'))
    expect(refusal).toBeDefined()
    expect(refusal).toContain('model-route')
    expect(refusal).toContain('pi/tangle-router/deepseek-v4-flash')
  })

  it('refuses a bulk-full root bridge in a split topology with known zero spend and no remote run', async () => {
    const bridgeRequests: Array<{ method: string | undefined; url: string | undefined }> = []
    server = createBridgeServer(
      (_req, res) => {
        res.writeHead(500)
        res.end('unexpected request')
      },
      {
        admission: {
          active: 3,
          maxActive: 4,
          bulkMaxActive: 3,
          activeByClass: { bulk: 3, reserved: 0 },
        },
        onRequest: (request) => bridgeRequests.push(request),
      },
    )
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const events: SpawnEvent[] = []
    const attempts: DriverAttemptRecord[] = []
    const result = await supervise(codexTestProfile('root', 'Lead.'), 'Choose.', {
      backend: {
        backend: 'sandbox',
        sandboxClient: {
          create: async () => {
            throw new Error('split topology must not create a worker box')
          },
        },
      },
      driverBackend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      driverRetry: { enabled: false },
      journal: recordingJournal(events),
      runId: 'split-root-full-bridge',
      onDriverAttempt: (attempt) => void attempts.push(attempt),
    })

    expect(result.kind).toBe('no-winner')
    if (result.kind !== 'no-winner') return
    expect(result.reason).toBe('driver-failed')
    expect(attempts).toMatchObject([
      { classification: 'transient', stop: 'retry-disabled', madeProgress: false },
    ])
    expect(bridgeRequests).toEqual([
      { method: 'GET', url: '/' },
      {
        method: 'GET',
        url: '/v1/capabilities?model=codex%2Fopenai%2Ftest',
      },
      { method: 'GET', url: '/health' },
    ])
    expect(result.rootProviderModel).toEqual({
      status: 'unknown',
      attempts: [{ observations: [], providerDispatch: 'not_started' }],
      models: [],
      reason: 'provider-model-missing',
    })
    expect(result.providerModel).toEqual(result.rootProviderModel)
    expect(result.spentTotal).toMatchObject({
      iterations: 0,
      tokens: { input: 0, output: 0 },
      tokensKnown: true,
      usd: 0,
      usdKnown: true,
    })
    expect(
      events.filter(
        (event): event is Extract<SpawnEvent, { kind: 'metered' }> => event.kind === 'metered',
      ),
    ).toMatchObject([
      {
        spend: {
          iterations: 0,
          tokens: { input: 0, output: 0 },
          usd: 0,
        },
        providerModel: {
          attempts: [{ observations: [], providerDispatch: 'not_started' }],
        },
      },
    ])
  })

  it('reuses the recorded per-spawn completion result on durable resume', async () => {
    let requests = 0
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests += 1
      respondWithBridgeStream(res, body, successStream('RESULT=durable'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const runDir = await mkdtemp(join(tmpdir(), 'per-spawn-deliverable-resume-'))
    let resolutions = 0
    const makeBrain = () => {
      let turn = 0
      return async () => {
        turn += 1
        if (turn === 1) {
          return {
            toolCalls: [
              {
                id: 'spawn',
                name: 'spawn_worker',
                arguments: JSON.stringify({
                  profile: codexTestProfile('durable-worker'),
                  task: 'produce the durable result',
                  key: 'durable-worker',
                }),
              },
            ],
          }
        }
        return { content: 'done', toolCalls: [] }
      }
    }
    const common = {
      backend: {
        backend: 'bridge' as const,
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 8, maxTokens: 10_000 },
      perWorker: { maxIterations: 2, maxTokens: 1_000 },
      runDir,
      runId: 'per-spawn-deliverable-resume',
      resolveDeliverable: () => {
        resolutions += 1
        return {
          check: (out: unknown) =>
            typeof out === 'object' &&
            out !== null &&
            (out as { content?: unknown }).content === 'RESULT=durable',
        }
      },
    }
    const profile = routerTestProfile('root', undefined, ['spawn_worker'])
    try {
      const first = await supervise(profile, 'resume the exact result', {
        ...common,
        brain: makeBrain(),
      })
      const second = await supervise(profile, 'resume the exact result', {
        ...common,
        brain: makeBrain(),
      })

      expect(first.kind).toBe('winner')
      expect(second.kind).toBe('winner')
      expect(requests).toBe(1)
      // The resumed manager re-authorizes and re-resolves the exact keyed request, but Scope returns
      // the recorded settlement before constructing or executing a replacement backend worker.
      expect(resolutions).toBe(2)
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it('runs PI → nested supervisor → worker without dropping any authored profile axis', async () => {
    const requests: BridgeRequest[] = []
    const journal = new InMemorySpawnJournal()
    const resolvedDeliverables: string[] = []
    const authorizations: Array<{
      depth: number
      frozen: boolean
      profile: AgentProfile
      task: unknown
    }> = []
    const firstTurn = firstTurnOf()
    server = createBridgeServer(async (req, res) => {
      try {
        const body = await readJson(req)
        requests.push(body)
        const profile = body.agent_profile
        const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
        const depth = profile.metadata?.depth

        if (coordination?.url && firstTurn(String(profile.name))) {
          if (depth === 0) {
            await callCoordination(coordination.url, 'spawn_worker', {
              profile: {
                name: 'methods-supervisor',
                description: 'Run the discriminating experiment',
                harness: 'codex',
                prompt: { systemPrompt: 'Supervise one empirical worker.' },
                model: { provider: 'openai', default: 'gpt-5.6', reasoningEffort: 'high' },
                tools: {
                  shell: true,
                  agent_runtime_coordination_spawn_worker: true,
                },
                resources: {
                  skills: [
                    {
                      kind: 'inline',
                      name: 'experimental-method',
                      content: '# Experimental method\nChange one variable at a time.',
                    },
                  ],
                  failOnError: true,
                },
                subagents: {
                  critic: { description: 'Find a confound', prompt: 'Challenge the result.' },
                },
                modes: { adversarial: { prompt: 'Try to falsify the claim.' } },
                metadata: { depth: 1, family: 'scientific-method' },
              },
              task: 'Run one experiment and return its measured result.',
            })
          } else {
            await callCoordination(coordination.url, 'spawn_worker', {
              profile: {
                name: 'experiment-worker',
                description: 'Execute and report the measurement',
                harness: 'codex',
                prompt: { systemPrompt: 'Return the exact measured result.' },
                model: { provider: 'openai', default: 'gpt-5.6', reasoningEffort: 'medium' },
                permissions: { shell: 'allow' },
                tools: { shell: true, web: false },
                resources: {
                  files: [
                    {
                      path: 'protocol.txt',
                      resource: {
                        kind: 'inline',
                        name: 'protocol',
                        content: 'Measure twice; report both observations.',
                      },
                    },
                  ],
                  failOnError: true,
                },
                metadata: { depth: 2, family: 'scientific-method' },
              },
              task: 'Measure the system and report RESULT=42.',
            })
          }
        }

        respondWithBridgeStream(
          res,
          body,
          successStream(profile.name === 'experiment-worker' ? 'RESULT=42' : 'managed'),
        )
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(error instanceof Error ? error.message : String(error))
      }
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const backend: ExecutorConfig = {
      backend: 'bridge',
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-token',
    }
    const rootProfile: AgentProfile = {
      name: 'pi-leader',
      description: 'Lead the full pursuit',
      harness: 'codex',
      prompt: { systemPrompt: 'Choose and supervise the most informative experiment.' },
      model: { provider: 'openai', default: 'gpt-5.6', reasoningEffort: 'xhigh' },
      tools: {
        web: true,
        agent_runtime_coordination_spawn_worker: true,
      },
      mcp: {
        literature: { transport: 'http', url: 'https://papers.example.test/mcp' },
      },
      resources: {
        instructions: 'Keep hypotheses separate from observations.',
        failOnError: true,
      },
      metadata: { depth: 0, family: 'discovery-native' },
    }
    const rootTask = 'Resolve the pursuit with one measured experiment.'

    const result = await supervise(rootProfile, rootTask, {
      backend,
      budget: { maxIterations: 20, maxTokens: 100_000 },
      perWorker: { maxIterations: 8, maxTokens: 20_000 },
      maxDepth: 4,
      deliverable: {
        check: (out) =>
          typeof out === 'object' &&
          out !== null &&
          (out as { content?: unknown }).content === 'RESULT=42',
        describe: 'worker reports RESULT=42',
      },
      continuation: testContinuation({ deadline: 1 }),
      profileSecurity: {
        allowLocalMcp: false,
        allowHooks: false,
        allowedMcpHosts: ['papers.example.test'],
      },
      journal,
      runId: 'identity-run',
      execution: {
        candidateDigest: canonicalCandidateDigest({ candidate: 'pi-leader' }),
        correlation: { pursuitId: 'pursuit-1', experimentId: 'experiment-root' },
      },
      authorizeSpawn: (input) => {
        authorizations.push({
          depth: input.depth,
          frozen:
            Object.isFrozen(input) &&
            Object.isFrozen(input.profile) &&
            Object.isFrozen(input.task) &&
            Object.isFrozen(input.budget),
          profile: input.profile,
          task: input.task,
        })
        const name = input.profile.name ?? 'unnamed'
        return {
          profile: input.profile,
          execution: {
            candidateDigest: canonicalCandidateDigest({ candidate: name }),
            correlation: {
              pursuitId: 'pursuit-1',
              experimentId: `experiment-${input.depth}`,
            },
          },
        }
      },
      resolveDeliverable: (input) => {
        resolvedDeliverables.push(input.profile.name ?? 'unnamed')
        return undefined
      },
    })

    expect(result.kind).toBe('winner')
    // Each manager is woken once with its worker's result, on its own session: the nested
    // supervisor, then the leader.
    expect(requests.map((request) => request.agent_profile.name)).toEqual([
      'pi-leader',
      'methods-supervisor',
      'experiment-worker',
      'methods-supervisor',
      'pi-leader',
    ])
    expect(requests.map((request) => request.model)).toEqual(Array(5).fill('codex/openai/gpt-5.6'))
    const sessions = requests.map((request) => request.session_id)
    expect(sessions).toEqual([
      expect.stringMatching(/^supervised-manager-[a-f0-9]{64}$/),
      expect.stringMatching(/^supervised-manager-[a-f0-9]{64}$/),
      expect.stringMatching(/^supervised-worker-[a-f0-9]{64}$/),
      sessions[1],
      sessions[0],
    ])
    expect(new Set(sessions).size).toBe(3)

    const pi = requests[0]!.agent_profile
    expect(pi.tools).toEqual({ web: true })
    expect(pi.mcp).toEqual({
      literature: { transport: 'http', url: 'https://papers.example.test/mcp' },
    })
    expect(requests[0]?.runtime_attachments?.mcp['agent-runtime-coordination']).toMatchObject({
      transport: 'http',
    })

    const nested = requests[1]!.agent_profile
    expect(nested.resources?.skills?.[0]).toMatchObject({ name: 'experimental-method' })
    expect(nested.subagents?.critic?.prompt).toBe('Challenge the result.')
    expect(nested.modes?.adversarial?.prompt).toBe('Try to falsify the claim.')
    expect(nested.mcp).toBeUndefined()
    expect(requests[1]?.runtime_attachments?.mcp['agent-runtime-coordination']).toMatchObject({
      transport: 'http',
    })

    // A leaf worker drives nothing, so it receives no coordination attachment at all.
    const worker = requests[2]!.agent_profile
    expect(worker.permissions).toEqual({ shell: 'allow' })
    expect(worker.resources?.files?.[0]?.path).toBe('protocol.txt')
    expect(requests[2]?.runtime_attachments).toBeUndefined()
    expect(requests.every((request) => request.messages[0]?.role === 'user')).toBe(true)
    // Five bridge requests of 11 input and 7 output tokens each: three first turns and two wakes.
    expect(result.spentTotal.tokens).toEqual({
      input: 55,
      output: 35,
      cacheBreakdownKnown: false,
    })
    expect(result.spentTotal.iterations).toBe(1)
    expect(authorizations).toEqual([
      {
        depth: 1,
        frozen: true,
        profile: expect.objectContaining({ name: 'methods-supervisor' }),
        task: 'Run one experiment and return its measured result.',
      },
      {
        depth: 2,
        frozen: true,
        profile: expect.objectContaining({ name: 'experiment-worker' }),
        task: 'Measure the system and report RESULT=42.',
      },
    ])
    expect(resolvedDeliverables).toEqual(['methods-supervisor', 'experiment-worker'])

    const rootEvents = await journal.loadTree('identity-run')
    expect(JSON.stringify(rootEvents)).not.toContain(backend.bridgeUrl)
    expect(JSON.stringify(rootEvents)).not.toContain(backend.bridgeBearer)
    expect(JSON.stringify(rootEvents)).not.toContain(
      String(requests[0]?.runtime_attachments?.mcp['agent-runtime-coordination']?.url),
    )
    const rootSpawn = rootEvents?.find(
      (event) => event.kind === 'spawned' && event.id === 'identity-run',
    )
    const nestedSpawn = rootEvents?.find(
      (event) => event.kind === 'spawned' && event.id !== 'identity-run',
    )
    expect(rootSpawn?.identity).toEqual({
      profileDigest: canonicalCandidateDigest(rootProfile),
      taskDigest: canonicalCandidateDigest(rootTask),
      candidateDigest: canonicalCandidateDigest({ candidate: 'pi-leader' }),
      correlation: { pursuitId: 'pursuit-1', experimentId: 'experiment-root' },
    })
    const rootMaterialized = rootEvents?.find(
      (event) => event.kind === 'materialized' && event.id === 'identity-run',
    )
    expect(rootMaterialized).toMatchObject({
      kind: 'materialized',
      id: 'identity-run',
      receipt: {
        status: 'known',
        authoredProfileDigest: canonicalCandidateDigest(rootProfile),
        effectiveProfileDigest: canonicalAgentProfileDigest(pi),
        runtime: 'cli',
        backend: 'bridge',
        model: { status: 'known', id: 'codex/openai/gpt-5.6' },
        execution: { kind: 'session', id: requests[0]!.session_id },
      },
    })
    expect(
      rootMaterialized?.kind === 'materialized'
        ? rootMaterialized.receipt.platformAttachmentsDigest
        : undefined,
    ).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(
      rootEvents?.find((event) => event.kind === 'execution-bound' && event.id === 'identity-run'),
    ).toMatchObject({
      binding: {
        status: 'known',
        descriptor: { kind: 'bridge-session', transport: 'http', coordination: true },
      },
    })
    expect(nestedSpawn?.identity).toEqual({
      profileDigest: canonicalCandidateDigest(authorizations[0]!.profile),
      taskDigest: canonicalCandidateDigest(authorizations[0]!.task),
      candidateDigest: canonicalCandidateDigest({ candidate: 'methods-supervisor' }),
      correlation: { pursuitId: 'pursuit-1', experimentId: 'experiment-1' },
    })
    const nestedEvents = await journal.loadTree('identity-run/identity-run:s0')
    expect(JSON.stringify(nestedEvents)).not.toContain(backend.bridgeUrl)
    expect(JSON.stringify(nestedEvents)).not.toContain(backend.bridgeBearer)
    const workerSpawn = nestedEvents?.find(
      (event) =>
        event.kind === 'spawned' &&
        event.parent === 'identity-run:s0' &&
        event.id === 'identity-run:s0:s0',
    )
    expect(workerSpawn?.identity).toEqual({
      profileDigest: canonicalCandidateDigest(authorizations[1]!.profile),
      taskDigest: canonicalCandidateDigest(authorizations[1]!.task),
      candidateDigest: canonicalCandidateDigest({ candidate: 'experiment-worker' }),
      correlation: { pursuitId: 'pursuit-1', experimentId: 'experiment-2' },
    })
  })

  it('names the bridge session of a manager whose turn ended before the bridge acknowledged it', async () => {
    // magnetar-rust-20261018b:s2 ran 177 model calls in its bridge session, then its turn was
    // aborted; its receipts read 'root-agent-did-not-report' and named no session at all.
    const sessions: string[] = []
    server = createBridgeServer(async (req, res) => {
      // Session teardown after the lost stream carries no chat body.
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const body = await readJson(req)
      sessions.push(body.session_id)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'working' } }] })}\n\n`)
      setTimeout(() => res.destroy(), 20)
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const events: SpawnEvent[] = []
    const journal = recordingJournal(events)
    await supervise(
      {
        name: 'memory-lead',
        harness: 'codex',
        prompt: { systemPrompt: 'Lead the memory stage.' },
        model: { provider: 'openai', default: 'gpt-5.6' },
      },
      'Wire the memory stages.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 4, maxTokens: 10_000 },
        driverRetry: { enabled: false },
        journal,
        runId: 'aborted-manager-session',
      },
    ).catch(() => undefined)

    expect(sessions.length).toBeGreaterThan(0)
    expect(new Set(sessions).size).toBe(1)
    const own = events.filter(
      (event) =>
        (event.kind === 'materialized' || event.kind === 'execution-bound') &&
        event.id === 'aborted-manager-session',
    )
    expect(own).toEqual([
      expect.objectContaining({
        kind: 'materialized',
        receipt: expect.objectContaining({
          status: 'unknown',
          reason: 'executor-failed-before-receipt',
        }),
      }),
      expect.objectContaining({
        kind: 'execution-bound',
        binding: expect.objectContaining({
          status: 'unknown',
          reason: 'executor-failed-before-receipt',
          execution: { kind: 'session', id: sessions[0] },
        }),
      }),
    ])
  })

  it('isolates identical concurrent managers but reuses one durable manager session on restart', async () => {
    const sessions: string[] = []
    const coordinationUrls: string[] = []
    const profileMcpAliases: string[][] = []
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      sessions.push(body.session_id)
      const attachment = body.runtime_attachments?.mcp['agent-runtime-coordination']
      if (attachment?.url) coordinationUrls.push(attachment.url)
      profileMcpAliases.push(Object.keys(body.agent_profile.mcp ?? {}))
      respondWithBridgeStream(res, body, successStream('managed'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const profile = {
      name: 'pi-leader',
      harness: 'codex',
      prompt: { systemPrompt: 'Lead the pursuit.' },
      model: { provider: 'openai', default: 'gpt-5.6' },
    } as const
    const backend = {
      backend: 'bridge' as const,
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-token',
    }
    const task = 'Choose the next experiment.'

    await Promise.all([
      supervise(profile, task, {
        backend,
        budget: { maxIterations: 4, maxTokens: 10_000 },
        runId: 'same-visible-run-id',
      }),
      supervise(profile, task, {
        backend,
        budget: { maxIterations: 4, maxTokens: 10_000 },
        runId: 'same-visible-run-id',
      }),
    ])
    expect(sessions).toHaveLength(2)
    expect(new Set(sessions).size).toBe(2)

    sessions.length = 0
    coordinationUrls.length = 0
    profileMcpAliases.length = 0
    const runDir = await mkdtemp(join(tmpdir(), 'manager-stable-session-'))
    try {
      const options = {
        backend,
        budget: { maxIterations: 4, maxTokens: 10_000 },
        runDir,
        runId: 'durable-manager-session',
      }
      await supervise(profile, task, options)
      await supervise(profile, task, options)

      expect(sessions).toHaveLength(2)
      expect(sessions[0]).toMatch(/^supervised-manager-[a-f0-9]{64}$/)
      expect(sessions[1]).toBe(sessions[0])
      // Each run serves coordination on a fresh ephemeral port. The bridge accepted the second
      // turn on the same durable session, so the rebound endpoint never entered the bound profile:
      // it rode `runtime_attachments`, and the authored profile declared no MCP server at all.
      expect(new Set(coordinationUrls).size).toBe(2)
      expect(profileMcpAliases).toEqual([[], []])
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it('refuses a durable manager run whose authored profile changed instead of reusing the stale bridge session', async () => {
    const sessions: string[] = []
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      sessions.push(body.session_id)
      respondWithBridgeStream(res, body, successStream('managed'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const profile = {
      name: 'pi-leader',
      harness: 'codex',
      prompt: { systemPrompt: 'Lead the pursuit.' },
      model: { provider: 'openai', default: 'gpt-5.6' },
    } as const
    const runDir = await mkdtemp(join(tmpdir(), 'manager-failover-session-'))
    try {
      const options = {
        backend: {
          backend: 'bridge' as const,
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 4, maxTokens: 10_000 },
        runDir,
        runId: 'failover-manager-session',
      }
      await supervise(profile, 'Choose the next experiment.', options)
      expect(sessions).toHaveLength(1)

      // The model failover a seat performs: same run layout, a different authored profile. The
      // authored profile digest is part of the recorded run identity, so this is refused here —
      // it never reaches the bridge, which would answer the stale session with a 400.
      await expect(
        supervise(
          { ...profile, model: { ...profile.model, default: 'gpt-5.5' } },
          'Choose the next experiment.',
          options,
        ),
      ).rejects.toBeInstanceOf(RuntimeRunStateError)
      expect(sessions).toHaveLength(1)
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it('captures mutable supervision policy, profiles, limits, and callback selection at intake', async () => {
    const requests: BridgeRequest[] = []
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests.push(body)
      respondWithBridgeStream(res, body, successStream('RESULT=42'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    let releaseFirstTurn!: () => void
    const firstTurnHeld = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve
    })
    let markFirstTurnEntered!: () => void
    const firstTurnEntered = new Promise<void>((resolve) => {
      markFirstTurnEntered = resolve
    })
    let turn = 0
    const callbackCalls: string[] = []
    const brain = async () => {
      turn += 1
      if (turn === 1) {
        markFirstTurnEntered()
        await firstTurnHeld
        return {
          toolCalls: [
            {
              id: 'spawn',
              name: 'spawn_worker',
              arguments: JSON.stringify({
                profile: {
                  name: 'policy-worker',
                  harness: 'codex',
                  model: { provider: 'openai', default: 'safe-model' },
                  mcp: {
                    allowed: { transport: 'http', url: 'https://allowed.test/mcp' },
                  },
                },
                task: 'Return RESULT=42.',
              }),
            },
          ],
          usage: { input: 1, output: 1 },
          costUsd: 0,
        }
      }
      return { content: 'done', toolCalls: [], usage: { input: 1, output: 1 }, costUsd: 0 }
    }
    const rootProfile: AgentProfile = {
      name: 'original-root',
      harness: 'cli-base',
      model: { provider: 'tangle-router', default: 'safe-model' },
      prompt: { systemPrompt: 'Use the worker.' },
      tools: {
        agent_runtime_coordination_spawn_worker: true,
      },
    }
    const backend = {
      backend: 'bridge' as const,
      bridgeUrl: `http://127.0.0.1:${port}`,
      bridgeBearer: 'test-token',
    }
    const profileSecurity = {
      allowLocalMcp: false,
      allowHooks: false,
      allowedMcpHosts: ['allowed.test'],
    }
    const perWorker = { maxIterations: 2, maxTokens: 100 }
    const allowedModels = ['safe-model']
    const deliverable = {
      check: (out: unknown) =>
        typeof out === 'object' &&
        out !== null &&
        (out as { content?: unknown }).content === 'RESULT=42',
      describe: 'the measured result',
    }
    const options = {
      backend,
      budget: { maxIterations: 10, maxTokens: 10_000 },
      perWorker,
      profileSecurity,
      allowedModels,
      deliverable,
      brain,
      maxTurns: 4,
      authorizeSpawn: (input: {
        profile: AgentProfile
        parent: AgentProfile
        task: unknown
        budget: { maxIterations: number; maxTokens: number }
      }) => {
        callbackCalls.push('original-authorizer')
        expect(input.parent.name).toBe('original-root')
        expect(input.budget).toMatchObject({ maxIterations: 2, maxTokens: 100 })
        return { profile: input.profile }
      },
    }

    const run = supervise(rootProfile, { pursuit: 'original-task' }, options)
    await firstTurnEntered
    rootProfile.name = 'mutated-root'
    backend.bridgeUrl = 'http://127.0.0.1:1'
    profileSecurity.allowedMcpHosts.splice(0, 1, 'mutated.test')
    perWorker.maxIterations = 0
    perWorker.maxTokens = 1
    allowedModels.splice(0, 1, 'mutated-model')
    deliverable.check = () => false
    options.maxTurns = 1
    options.authorizeSpawn = (input) => {
      callbackCalls.push('replacement-authorizer')
      return { profile: input.profile }
    }
    options.brain = async () => ({ content: 'replacement', toolCalls: [] })
    releaseFirstTurn()

    const result = await run
    expect(result.kind).toBe('winner')
    expect(callbackCalls).toEqual(['original-authorizer'])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      model: 'codex/openai/safe-model',
      agent_profile: {
        name: 'policy-worker',
        mcp: { allowed: { url: 'https://allowed.test/mcp' } },
      },
    })
    expect(requests[0]?.agent_profile.mcp?.['agent-runtime-coordination']).toBeUndefined()
  })

  it('accepts the v2 receipt a jailed harness produces, inference block and all', async () => {
    // cli-bridge reports the bridge-owned model transport inside the SAME v2 receipt, and its own
    // type declares that block optional under this schema. Pinning the key set exactly made this
    // executor refuse a conformant receipt: every jailed pi run settled `down` with "missing or
    // unknown fields", which reads as a broken bridge rather than a validator holding an older
    // spelling of the same version.
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      respondWithBridgeStream(res, body, successStream('managed'), true)
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const result = await supervise(codexTestProfile('pi-leader', 'Lead.'), 'Choose.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 2, maxTokens: 10_000 },
    })

    // The run reaches a terminal state on its own terms rather than dying on receipt validation.
    expect(result.kind === 'no-winner' ? result.reason : 'winner').not.toBe('driver-failed')
  })

  it('publishes an acknowledged root receipt when accepted work exceeds the token budget', async () => {
    const journal = new InMemorySpawnJournal()
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
      if (!coordination || typeof coordination.url !== 'string') {
        throw new Error('bridge test request did not carry the coordination MCP')
      }
      await callCoordination(coordination.url, 'submit_result', {
        result: { answer: 42 },
      })
      respondWithBridgeStream(res, body, overBudgetSubmissionStream())
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const runId = 'accepted-submit-terminal-error'

    const result = await supervise(
      codexTestProfile('pi-leader', 'Lead.', ['submit_result']),
      'Choose.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 2, maxTokens: 200_000 },
        deliverable: {
          describe: 'an object whose answer is 42',
          check: (value) => (value as { answer?: unknown }).answer === 42,
        },
        continuation: testContinuation({ deadline: 1 }),
        driverRetry: { enabled: false },
        journal,
        runId,
      },
    )

    expect(result.kind).toBe('winner')
    if (result.kind === 'winner') expect(result.out).toEqual({ answer: 42 })
    const events = (await journal.loadTree(runId)) ?? []
    expect(events.find((event) => event.kind === 'materialized')).toMatchObject({
      id: runId,
      receipt: {
        status: 'known',
        runtime: 'cli',
        backend: 'bridge',
        model: { status: 'known', id: 'codex/openai/test' },
      },
    })
  })

  it('keeps the budget error when a terminal receipt arrives without an accepted result', async () => {
    const journal = new InMemorySpawnJournal()
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      respondWithBridgeStream(res, body, overBudgetSubmissionStream())
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const runId = 'unaccepted-submit-terminal-error'
    const attempts: DriverAttemptRecord[] = []

    const result = await supervise(codexTestProfile('pi-leader', 'Lead.'), 'Choose.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 2, maxTokens: 200_000 },
      driverRetry: { enabled: false },
      onDriverAttempt: (record) => void attempts.push(record),
      journal,
      runId,
    })

    expect(result.kind).toBe('no-winner')
    if (result.kind === 'no-winner') {
      expect(result.reason).toBe('budget-exhausted')
    }
    // The over-budget turn ends the drive at its boundary instead of being thrown away.
    expect(attempts.at(-1)?.error).toBeUndefined()
    const events = (await journal.loadTree(runId)) ?? []
    expect(events.find((event) => event.kind === 'materialized')).toMatchObject({
      id: runId,
      receipt: {
        status: 'known',
        runtime: 'cli',
        backend: 'bridge',
        model: { status: 'known', id: 'codex/openai/test' },
      },
    })
  })

  it("keeps a worker's turn that ran past its token budget, and names the overspend to its manager", async () => {
    // queens21-h22-capture-root-2-20261019c: workers capped at 42,000 tokens metered 7.3M-13.2M in
    // one turn, then 'supervisor budget exhausted' discarded the turn's result.
    const requests: BridgeRequest[] = []
    const events: SpawnEvent[] = []
    const blobs = new InMemoryResultBlobStore()
    const firstTurn = firstTurnOf()
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests.push(body)
      const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
      if (body.agent_profile.name === 'root' && coordination?.url && firstTurn('root')) {
        await callCoordination(coordination.url, 'spawn_worker', {
          profile: codexTestProfile('capped', 'Count.', ['submit_result']),
          task: 'Count the solutions.',
          key: 'count',
          budget: { maxTokens: 42_000 },
        })
        respondWithBridgeStream(res, body, successStream('spawned the counter'))
        return
      }
      if (body.agent_profile.name === 'capped') {
        respondWithBridgeStream(res, body, overBudgetSubmissionStream())
        return
      }
      respondWithBridgeStream(res, body, successStream('read the counter'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    await supervise(codexTestProfile('root', 'Lead.', ['spawn_worker', 'submit_result']), 'Lead.', {
      backend: { backend: 'bridge', bridgeUrl: `http://127.0.0.1:${port}`, bridgeBearer: 'test' },
      budget: { maxIterations: 10, maxTokens: 2_000_000 },
      perWorker: { maxIterations: 4, maxTokens: 42_000 },
      deliverable: { describe: 'never met', check: () => false },
      continuation: testContinuation({ deadline: 1 }),
      driverRetry: { enabled: false },
      journal: recordingJournal(events),
      blobs,
      runId: 'over-budget-worker-keeps-turn',
    })
    const settled = events.find(
      (event): event is Extract<SpawnEvent, { kind: 'settled' }> =>
        event.kind === 'settled' && event.id.endsWith(':s0'),
    )
    // The committed result is kept; budgetViolation marks it as budget-stopped work for readers.
    expect(settled).toMatchObject({ status: 'done' })
    expect(await blobs.get(settled!.outRef!)).toMatchObject({ content: 'accepted answer' })
    expect(settled?.verdict).toBeUndefined()
    expect(settled?.budgetViolation?.overspent).toContainEqual(
      expect.objectContaining({ channel: 'tokens', reserved: 42_000, spent: 235_857 }),
    )
    // The manager's wake names the channel and both numbers.
    const wakes = requests
      .filter((request) => request.agent_profile.name === 'root')
      .slice(1)
      .flatMap((request) => request.messages.map((message) => message.content))
    expect(wakes.join('\n')).toContain(
      '"budgetViolation":{"overspent":[{"channel":"tokens","reserved":42000,"spent":235857}]},"budgetStop":"tokens 235,857 of 42,000"',
    )
  })

  it('retries a transient bridge failure on the same session and finishes the run (#741)', async () => {
    // The exact production shape: the harness process dies once mid-run (here, the bridge answers
    // 502 on the first execution). Before the fix that ONE failure ended the whole run as
    // `driver-failed`. The retry re-enters the driver on the same scope and the same session id, so
    // the bridge reattaches the harness conversation rather than starting a new one.
    const requests: BridgeRequest[] = []
    let executions = 0
    server = createBridgeServer(async (req, res) => {
      // The failed attempt's executor tears its run down before the retry re-enters, so the fake
      // bridge has to answer the cancel exactly as a real one does.
      const cancelling = cancelledRunId(req.url)
      if (cancelling !== undefined) {
        respondWithTerminalCancellation(res, cancelling)
        return
      }
      const body = await readJson(req)
      requests.push(body)
      executions += 1
      if (executions === 1) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'upstream harness died' }))
        return
      }
      respondWithBridgeStream(res, body, successStream('managed'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const attempts: DriverAttemptRecord[] = []
    const result = await supervise(codexTestProfile('pi-leader', 'Lead the pursuit.'), 'Choose.', {
      backend: {
        backend: 'bridge',
        bridgeUrl: `http://127.0.0.1:${port}`,
        bridgeBearer: 'test-token',
      },
      budget: { maxIterations: 4, maxTokens: 10_000 },
      // The wait itself is not under test; the decision to wait is.
      driverRetry: { initialBackoffMs: 1 },
      onDriverAttempt: (record) => void attempts.push(record),
    })

    // One transient failure, one completion — and the run is NOT a driver failure.
    expect(attempts.map((a) => a.stop ?? a.classification)).toEqual(['transient', 'completed'])
    expect(result.kind === 'no-winner' ? result.reason : 'winner').not.toBe('driver-failed')
    expect(requests).toHaveLength(2)
    // The durable execution id is what lets the replacement attempt reattach the same harness
    // conversation instead of opening a second one.
    expect(requests[1]?.session_id).toBe(requests[0]?.session_id)
  })

  it('preserves a provider failure when unknown cost closes a dollar-capped budget', async () => {
    const providerError = new Error('provider admission failed')
    let calls = 0

    const result = await supervise(routerTestProfile('pi-leader', 'Lead the pursuit.'), 'Choose.', {
      backend: { backend: 'bridge', bridgeUrl: 'http://127.0.0.1:1', bridgeBearer: 'test-token' },
      budget: { maxIterations: 4, maxTokens: 10_000, maxUsd: 1 },
      brain: async () => {
        calls += 1
        throw providerError
      },
    })

    expect(result.kind).toBe('no-winner')
    if (result.kind !== 'no-winner') return
    expect(result.reason).toBe('driver-failed')
    if (result.reason === 'driver-failed') {
      expect(result.error.message).toContain('provider admission failed')
    }
    expect(calls).toBe(1)
    expect(result.spentTotal.usdKnown).toBe(false)
  })

  it('ends a manager whose finished turn has no known cost at its dollar limit, not as a failure', async () => {
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      respondWithBridgeStream(res, body, unknownCostStream('managed'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const result = await supervise(
      {
        name: 'pi-leader',
        harness: 'codex',
        prompt: { systemPrompt: 'Lead the pursuit.' },
        model: { provider: 'openai', default: 'gpt-5.6-sol' },
      },
      'Choose the next experiment.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 2, maxTokens: 10_000, maxUsd: 1 },
      },
    )

    expect(result.kind).toBe('no-winner')
    if (result.kind !== 'no-winner') return
    // The turn is finished and spent, so it is recorded and closes the limit. It is no failure of
    // the manager, whose answer would have stood.
    expect(result.reason).toBe('budget-exhausted')
    // The turn carried no receipt, so its dollars are the catalog price of what it presented —
    // recorded, and explicitly not a measurement. Pricing an estimate does not open the limit.
    expect(result.spentTotal.usdKnown).toBe(false)
    expect(result.spentTotal.usd).toBeGreaterThan(0)
    expect(result.spentTotal.usdEstimated).toBe(result.spentTotal.usd)
  })

  it('records a manager with unknown token usage as unknown telemetry without ending the run', async () => {
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      respondWithBridgeStream(res, body, unknownTokenStream('managed'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const result = await supervise(
      {
        name: 'pi-leader',
        harness: 'codex',
        prompt: { systemPrompt: 'Lead the pursuit.' },
        model: { provider: 'openai', default: 'gpt-5.6' },
      },
      'Choose the next experiment.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 2, maxTokens: 10_000 },
      },
    )

    expect(result.kind).toBe('no-winner')
    if (result.kind !== 'no-winner') return
    // Tokens are always capped, so ONE unreported turn must not end the run: the manager keeps
    // running, the pool marks the balance a ceiling rather than a measurement, and the terminal
    // accounting carries the unknown instead of a silent zero. The manager spawned nothing, so
    // the settle reason names that rather than a fleet failure.
    expect(result.reason).toBe('no-children-spawned')
    expect(result.spentTotal).toMatchObject({
      tokens: { input: 0, output: 0 },
      tokensKnown: false,
    })
  })

  it('records a partial manager stream as unknown and refuses a replacement after restart', async () => {
    const runDir = await mkdtemp(join(tmpdir(), 'manager-partial-stream-'))
    let requests = 0
    try {
      server = createBridgeServer(async (req, res) => {
        const cancelled = cancelledRunId(req.url)
        if (cancelled !== undefined) {
          respondWithTerminalCancellation(res, cancelled)
          return
        }
        const body = await readJson(req)
        requests += 1
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-run-id': body.run_id,
          'x-run-request-digest': TEST_RUN_DIGEST,
        })
        res.write(
          `id: 1\ndata: ${JSON.stringify({ usage: { prompt_tokens: 13, completion_tokens: 5, cost: 0.02, cost_known: true, cost_provenance: 'provider-receipt' } })}\n\n`,
        )
        setTimeout(() => res.socket?.destroy(new Error('socket died before terminal receipt')), 10)
      })
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo
      const profile = {
        name: 'pi-leader',
        harness: 'codex',
        prompt: { systemPrompt: 'Lead the pursuit.' },
        model: { provider: 'openai', default: 'gpt-5.6' },
      } as const
      const options = {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        } as const,
        budget: { maxIterations: 2, maxTokens: 100, maxUsd: 1 },
        runDir,
        runId: 'partial-manager-restart',
      }

      const first = await supervise(profile, 'Choose the next experiment.', options)
      expect(first.kind).toBe('no-winner')
      expect(first.spentTotal).toMatchObject({
        tokens: { input: 13, output: 5 },
        tokensKnown: false,
        usd: 0.02,
        usdKnown: false,
      })

      const resumed = await supervise(profile, 'Choose the next experiment.', options)
      expect(resumed.kind).toBe('no-winner')
      expect(resumed.spentTotal).toMatchObject({
        tokens: { input: 13, output: 5 },
        tokensKnown: false,
        usd: 0.02,
        usdKnown: false,
      })
      // One reconnect under the same durable run id proves the first transport loss before the
      // repeated event id fails continuity. Resume itself starts no replacement manager.
      expect(requests).toBe(2)
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it('retains the bridge-placed root stream in the run directory and references it apart from the winner outRef', async () => {
    // agent-runtime#1233: a child's full event stream is retained in its `outRef` blob, while the
    // root's is discarded at the drain loop. On a `winner` run `result.outRef` is the SELECTED
    // CHILD's artifact (verified on cpp-glm: result.outRef === child s6's settled outRef), so the
    // root's own stream needs its own record and its own reference.
    const runDir = await mkdtemp(join(tmpdir(), 'root-stream-bridge-'))
    const requests: BridgeRequest[] = []
    const firstTurn = firstTurnOf()
    server = createBridgeServer(async (req, res) => {
      try {
        const body = await readJson(req)
        requests.push(body)
        const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
        if (body.agent_profile.name === 'root' && coordination?.url && firstTurn('root')) {
          await callCoordination(coordination.url, 'spawn_worker', {
            profile: codexTestProfile('worker', 'Return the measured result.'),
            task: 'Measure and report RESULT=42.',
          })
        }
        respondWithBridgeStream(
          res,
          body,
          body.agent_profile.name === 'worker'
            ? successStream('RESULT=42')
            : rootToolCallStream('root says hi'),
        )
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(error instanceof Error ? error.message : String(error))
      }
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      const result = await supervise(
        codexTestProfile('root', 'Lead the pursuit.', ['spawn_worker']),
        'Delegate one measurement.',
        {
          backend: {
            backend: 'bridge',
            bridgeUrl: `http://127.0.0.1:${port}`,
            bridgeBearer: 'test-token',
          },
          budget: { maxIterations: 6, maxTokens: 10_000 },
          perWorker: { maxIterations: 2, maxTokens: 1_000 },
          runDir,
          runId: 'root-stream-bridge',
          deliverable: {
            check: (out) =>
              typeof out === 'object' &&
              out !== null &&
              (out as { content?: unknown }).content === 'RESULT=42',
          },
          continuation: testContinuation({ deadline: 1 }),
        },
      )
      expect(requests.map((request) => request.agent_profile.name)).toEqual([
        'root',
        'worker',
        'root',
      ])
      expect(result.kind).toBe('winner')
      if (result.kind !== 'winner') return

      // The root's stream is journaled AS IT ARRIVES into the run directory, one line per
      // progress event, in arrival order, with the drive attempt that produced it. The root's
      // wake is a second attempt, and its stream continues the first.
      const bytes = await readFile(join(runDir, 'root-stream.jsonl'))
      const lines = bytes
        .toString('utf8')
        .split('\n')
        .filter((line) => line.length > 0)
        .map(
          (line) =>
            JSON.parse(line) as { seq: number; at: string; attempt: number; event: unknown },
        )
      const turn = [
        { kind: 'text_delta', text: 'root says hi' },
        { kind: 'tool_call', toolName: 'note', toolCallId: 'call-1', args: { text: 'hello' } },
      ]
      expect(lines.map((line) => line.event)).toEqual([...turn, ...turn])
      expect(lines.map((line) => line.seq)).toEqual([1, 2, 3, 4])
      expect(lines.map((line) => line.attempt)).toEqual([1, 1, 2, 2])
      expect(lines.every((line) => Number.isFinite(Date.parse(line.at)))).toBe(true)

      // The result references the root stream by the content address of the file's bytes,
      // SEPARATELY from the winner's outRef, which keeps naming the selected child's blob.
      expect(result.rootStream).toEqual({ ref: sha256Bytes(bytes), events: 4 })
      const events =
        (await new FileSpawnJournal(join(runDir, 'spawn-journal.jsonl')).loadTree(
          'root-stream-bridge',
        )) ?? []
      const settled = events.filter(
        (event): event is Extract<SpawnEvent, { kind: 'settled' }> => event.kind === 'settled',
      )
      expect(settled).toHaveLength(1)
      expect(result.outRef).toBe(settled[0]?.outRef)
      expect(result.outRef).not.toBe(result.rootStream?.ref)
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it('continues the root stream across a driver retry, numbering each attempt', async () => {
    // A retry re-enters `drive()` with a fresh executor. The first attempt's lines must survive
    // it and the second attempt's lines must say which attempt they came from.
    const runDir = await mkdtemp(join(tmpdir(), 'root-stream-retry-'))
    const runIds: string[] = []
    server = createBridgeServer(async (req, res) => {
      const cancelled = cancelledRunId(req.url)
      if (cancelled !== undefined) {
        respondWithTerminalCancellation(res, cancelled)
        return
      }
      const body = await readJson(req)
      runIds.push(body.run_id)
      if (runIds.length === 1) {
        // One text chunk reaches Runtime, then the transport dies before any terminal receipt.
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-run-id': body.run_id,
          'x-run-request-digest': TEST_RUN_DIGEST,
        })
        res.write(
          `id: 1\ndata: ${JSON.stringify({ choices: [{ delta: { content: 'first attempt' } }] })}\n\n`,
        )
        setTimeout(() => res.socket?.destroy(new Error('socket died mid-stream')), 10)
        return
      }
      if (body.run_id === runIds[0]) {
        // The executor reconnects under the SAME run id inside attempt 1. Refusing it is what
        // ends attempt 1 and hands the failure to the driver retry, which starts a new run id.
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'run is gone', type: 'server_error' } }))
        return
      }
      respondWithBridgeStream(res, body, successStream('second attempt'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const attempts: DriverAttemptRecord[] = []
    try {
      const result = await supervise(codexTestProfile('root', 'Lead.'), 'Say something.', {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 6, maxTokens: 10_000 },
        runDir,
        runId: 'root-stream-retry',
        driverRetry: { maxAttempts: 2, initialBackoffMs: 0, maxBackoffMs: 0 },
        onDriverAttempt: (attempt) => void attempts.push(attempt),
      })
      expect(attempts.map((attempt) => attempt.attempt)).toEqual([1, 2])
      expect(new Set(runIds).size).toBe(2)
      expect(result.kind).toBe('no-winner')
      const bytes = await readFile(join(runDir, 'root-stream.jsonl'))
      const lines = bytes
        .toString('utf8')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { seq: number; attempt: number; event: unknown })
      expect(lines).toMatchObject([
        { seq: 1, attempt: 1, event: { kind: 'text_delta', text: 'first attempt' } },
        { seq: 2, attempt: 2, event: { kind: 'text_delta', text: 'second attempt' } },
      ])
      expect(result.rootStream).toEqual({ ref: sha256Bytes(bytes), events: 2 })
    } finally {
      await rm(runDir, { recursive: true, force: true })
    }
  })

  it("keeps a bridge manager's result above an unpriced worker under a dollar cap", async () => {
    const requests: BridgeRequest[] = []
    const firstTurn = firstTurnOf()
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests.push(body)
      const { name } = body.agent_profile
      const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
      if (coordination?.url && firstTurn(String(name))) {
        await callCoordination(coordination.url, 'spawn_worker', {
          profile: codexTestProfile('worker', 'Return the result.'),
          task: 'Return RESULT=42.',
        })
      }
      respondWithBridgeStream(
        res,
        body,
        name === 'worker' ? unknownCostStream('RESULT=42') : successStream('managed'),
      )
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const result = await supervise(
      codexTestProfile('pi-leader', 'Lead the pursuit.', ['spawn_worker']),
      'Choose the next experiment.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 4, maxTokens: 10_000, maxUsd: 1 },
        deliverable: {
          check: (out: unknown) => (out as { content?: unknown } | null)?.content === 'RESULT=42',
          describe: 'the measured result',
        },
        continuation: testContinuation(),
      },
    )

    // The worker's unknown cost closes the cap, so the manager gets no second turn.
    expect(requests.map((request) => request.agent_profile.name)).toEqual(['pi-leader', 'worker'])
    expect(result).toMatchObject({
      kind: 'winner',
      out: { content: 'RESULT=42' },
      spentTotal: { usd: expect.any(Number), usdKnown: false },
    })
  })

  it('gives no manager another turn once the limit above it is used up, and keeps the work', async () => {
    const requests: BridgeRequest[] = []
    const attempts: DriverAttemptRecord[] = []
    const firstTurn = firstTurnOf()
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests.push(body)
      const name = String(body.agent_profile.name)
      const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
      if (coordination?.url && firstTurn(name)) {
        await callCoordination(coordination.url, 'spawn_worker', {
          profile:
            name === 'pi-leader'
              ? codexTestProfile('lead', 'Lead one worker.', ['spawn_worker'])
              : codexTestProfile('worker', 'Return the result.'),
          task: 'Return RESULT=42.',
        })
      }
      respondWithBridgeStream(
        res,
        body,
        name === 'worker' ? successStream('RESULT=42', 2) : successStream('managed'),
      )
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo

    const result = await supervise(
      codexTestProfile('pi-leader', 'Lead the pursuit.', ['spawn_worker']),
      'Choose the next experiment.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 20, maxTokens: 100_000, maxUsd: 1 },
        // No dollar limit of its own for the lead or its worker.
        perWorker: { maxIterations: 8, maxTokens: 20_000 },
        maxDepth: 4,
        onDriverAttempt: (attempt) => void attempts.push(attempt),
        deliverable: {
          check: (out: unknown) => (out as { content?: unknown } | null)?.content === 'RESULT=42',
          describe: 'the measured result',
        },
        continuation: testContinuation(),
      },
    )

    // Below the limit each manager would be woken once more with its worker's result.
    expect(requests.map((request) => request.agent_profile.name)).toEqual([
      'pi-leader',
      'lead',
      'worker',
    ])
    expect(result).toMatchObject({ kind: 'winner', out: { content: 'RESULT=42' } })
    expect(attempts.at(-1)?.dollarLimit).toBe(
      "the run's dollar limit of $1 is closed: $2.02 is spent",
    )
  })

  // A Bridge cannot enforce who pays, so the limit makes no difference here. The price a limit asks
  // for is tested on a provider, in src/runtime/provider-workspace-retention.test.ts.
  it.each([{ maxUsd: 1 }, { maxUsd: undefined }])(
    'refuses a worker that names a subscription on a Bridge, and says why (run limit $maxUsd)',
    async ({ maxUsd }) => {
      const requests: BridgeRequest[] = []
      const replies: string[] = []
      const firstTurn = firstTurnOf()
      server = createBridgeServer(async (req, res) => {
        const body = await readJson(req)
        requests.push(body)
        const name = String(body.agent_profile.name)
        const coordination = body.runtime_attachments?.mcp['agent-runtime-coordination']
        if (coordination?.url && firstTurn(name)) {
          const reply = await callCoordination(coordination.url, 'spawn_worker', {
            profile: {
              ...codexTestProfile('worker', 'Return the result.'),
              model: {
                provider: 'openai',
                default: 'model-without-a-price',
                metadata: { credentialSource: 'subscription' },
              },
            },
            task: 'Return RESULT=42.',
          })
          replies.push(reply)
        }
        respondWithBridgeStream(res, body, successStream('RESULT=42'))
      })
      await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
      const { port } = server.address() as AddressInfo

      await supervise(
        codexTestProfile('pi-leader', 'Lead the pursuit.', ['spawn_worker']),
        'Choose the next experiment.',
        {
          backend: {
            backend: 'bridge',
            bridgeUrl: `http://127.0.0.1:${port}`,
            bridgeBearer: 'test-token',
          },
          budget: {
            maxIterations: 20,
            maxTokens: 100_000,
            ...(maxUsd === undefined ? {} : { maxUsd }),
          },
          perWorker: { maxIterations: 8, maxTokens: 20_000 },
        },
      )

      expect(replies).toEqual([
        expect.stringContaining('unsupported AgentProfile.model.metadata fields: credentialSource'),
      ])
      expect(requests.map((request) => request.agent_profile.name)).not.toContain('worker')
    },
  )

  it("keeps a leaf's result and its unknown dollar cost under a dollar cap", async () => {
    const requests: BridgeRequest[] = []
    server = createBridgeServer(async (req, res) => {
      const body = await readJson(req)
      requests.push(body)
      respondWithBridgeStream(res, body, unknownCostStream('RESULT=42'))
    })
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    let turn = 0

    const result = await supervise(
      {
        name: 'pi-leader',
        harness: 'cli-base',
        prompt: { systemPrompt: 'Lead the pursuit.' },
        model: { provider: 'tangle-router', default: 'safe-model' },
        tools: runtimeToolDeclarations('spawn_worker'),
      },
      'Choose the next experiment.',
      {
        backend: {
          backend: 'bridge',
          bridgeUrl: `http://127.0.0.1:${port}`,
          bridgeBearer: 'test-token',
        },
        budget: { maxIterations: 10, maxTokens: 10_000, maxUsd: 1 },
        perWorker: { maxIterations: 2, maxTokens: 100 },
        deliverable: {
          check: (out: unknown) => (out as { content?: unknown } | null)?.content === 'RESULT=42',
          describe: 'the measured result',
        },
        brain: async () => {
          turn += 1
          // Without a receipt the lead's own cost is unknown, and that closes the limit at once.
          const usage = {
            usage: { input: 1, output: 1 },
            costUsd: 0,
            costProvenance: 'provider-receipt' as const,
          }
          if (turn > 1) return { content: 'done', toolCalls: [], ...usage }
          const worker = {
            profile: {
              name: 'worker',
              harness: 'codex',
              prompt: { systemPrompt: 'Return the result.' },
              model: { provider: 'openai', default: 'gpt-5.6' },
            },
            task: 'Return RESULT=42.',
          }
          return {
            toolCalls: [{ id: 'spawn', name: 'spawn_worker', arguments: JSON.stringify(worker) }],
            ...usage,
          }
        },
        maxTurns: 4,
      },
    )

    expect(requests.map((request) => request.agent_profile.name)).toEqual(['worker'])
    expect(result).toMatchObject({
      kind: 'winner',
      out: { content: 'RESULT=42' },
      spentTotal: { usdKnown: false },
    })
  })
})
