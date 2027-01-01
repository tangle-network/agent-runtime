import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { connect, type Socket } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256DigestSchema } from '@tangle-network/agent-interface'
import { createKnowledgeTools, createRunScopedStores } from '@tangle-network/agent-knowledge'
import { Sandbox } from '@tangle-network/sandbox'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import type { CoordinationEvent } from '../../src/mcp/tools/coordination-events'
import { environmentReader } from '../../src/mcp/tools/spawn-resource-paths'
import type { CheckVerdict } from '../../src/runtime/supervise/completion-gate'
import { coordinationHttpHandler } from '../../src/runtime/supervise/coordination-http'
import {
  serveCoordinationMcp,
  serveCoordinationMcpForManager,
} from '../../src/runtime/supervise/coordination-mcp'
import {
  parseGraphSubtaskTopology,
  prepareGraphSubtask,
} from '../../src/runtime/supervise/graph-topology'
import { kernelPromptRegistry } from '../../src/runtime/supervise/prompt-registry'
import { createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import {
  coordinationSecretLost,
  storeCoordinationSecret,
} from '../../src/runtime/supervise/supervise-runtime-attachments'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type {
  Agent,
  AgentSpec,
  Budget,
  Executor,
  ExecutorResult,
  Scope,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import { jsonRpc, wakeInput } from '../helpers/coordination-http'
import { coordinationProxy } from '../helpers/coordination-proxy'
import { runtimeToolDeclarations, testAgentProfile } from './test-agent-profile'

const proxies: Awaited<ReturnType<typeof coordinationProxy>>[] = []
afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()))
})
async function publicProxy() {
  const proxy = await coordinationProxy()
  proxies.push(proxy)
  return proxy
}

// A real (simple) delivering leaf — NOT a mock of the MCP path; the HTTP→MCP→Scope.spawn is real.
function deliveringLeaf(name: string, out: unknown): Agent<unknown, unknown> {
  const ex: Executor<unknown> = {
    runtime: 'router',
    execute() {
      return (async function* () {
        yield { kind: 'iteration' } as UsageEvent
        yield { kind: 'tokens', input: 5, output: 5 } as UsageEvent
      })()
    },
    teardown: () => Promise.resolve({ destroyed: true }),
    resultArtifact: (): ExecutorResult<unknown> => ({
      outRef: `w:${name}`,
      out,
      verdict: { valid: true, score: 1 },
      spent: { iterations: 1, tokens: { input: 5, output: 5 }, usd: 0, ms: 0 },
    }),
  }
  const spec: AgentSpec = { profile: testAgentProfile(name), harness: null, executor: ex }
  return { name, act: async () => out, executorSpec: spec } as Agent<unknown, unknown> & {
    executorSpec: AgentSpec
  }
}

describe('coordination MCP over a live Scope — the real keystone (HTTP → MCP → Scope.spawn)', () => {
  it('reads paginated child content through authenticated HTTP without returning its event archive', async () => {
    const blobs = new InMemoryResultBlobStore()
    const content = 'Checked result: 🧪\n'.repeat(2000)
    const output = { content, events: [{ data: 'x'.repeat(2_000_000) }] }
    let reconstructed: unknown
    const root: Agent<unknown, unknown> = {
      name: 'reader',
      async act(_task, scope) {
        const { handle: mcp, controls } = await serveCoordinationMcpForManager({
          scope,
          blobs,
          makeWorkerAgent: () => deliveringLeaf('writer', output),
          perWorker: { maxIterations: 4, maxTokens: 1000 },
          toolNames: ['spawn_worker', 'observe_agent'],
          authentication: true,
        })
        const request = (name: string, args: unknown) =>
          jsonRpc(mcp.url, 'tools/call', { name, arguments: args }, mcp.headers)
        const call = async (name: string, args: unknown) => {
          const response = await request(name, args)
          expect(response.error).toBeUndefined()
          return JSON.parse(response.result.content[0].text)
        }
        try {
          const { workerId } = await call('spawn_worker', { profile: {}, task: 'check' })
          const settled = (await controls.awaitWake(wakeInput()))?.events[0] as unknown as {
            outputRead: unknown
            outRef: string
          }
          expect(settled.outputRead).toEqual({ tool: 'observe_agent', arguments: { workerId } })
          const chunks: string[] = []
          let outputOffset = 0
          do {
            const page = await call('observe_agent', {
              workerId,
              outputPath: ['content'],
              outputOffset,
            })
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(64 * 1024)
            const { text, nextOffset, totalChars } = page.outputPage
            // Every page but the last is full, and the last ends where the retained text does.
            expect(text).toHaveLength(Math.min(16_384, totalChars - outputOffset))
            chunks.push(text)
            outputOffset = nextOffset
          } while (outputOffset !== null)
          const total = chunks.join('').length
          const read = { workerId, outputPath: ['content'] }
          const part = await call('observe_agent', {
            ...read,
            outputOffset: 16_380,
            outputLimit: 9,
          })
          expect(part.outputPage).toMatchObject({
            text: chunks.join('').slice(16_380, 16_389),
            offset: 16_380,
            nextOffset: 16_389,
            totalChars: total,
          })
          for (const [bound, refusal] of [
            [{ outputLimit: 16_385 }, /outputLimit must be an integer from 1 to 16384/],
            [{ outputLimit: 0 }, /outputLimit must be an integer from 1 to 16384/],
            [{ outputOffset: -1 }, /outputOffset must be a nonnegative safe integer/],
            [{ outputOffset: total + 1 }, /outputOffset exceeds the retained output/],
          ] as const)
            expect(JSON.stringify(await request('observe_agent', { ...read, ...bound }))).toMatch(
              refusal,
            )
          reconstructed = JSON.parse(chunks.join(''))
          expect(await blobs.get(settled.outRef)).toEqual(output)
          const direct = await call('observe_agent', { outRef: settled.outRef })
          expect(direct.outputPage.text.length).toBeGreaterThan(0)
        } finally {
          await mcp.close()
        }
      },
    }
    await createSupervisor<unknown, unknown>().run(root, 'read retained work', {
      budget: { maxIterations: 100, maxTokens: 100_000 },
      runId: 'output-read',
      journal: new InMemorySpawnJournal(),
      blobs,
      executors: createExecutorRegistry(),
    })
    expect(reconstructed).toBe(content)
  })

  it('a real HTTP tools/call spawn_worker lands on Scope.spawn and the worker settles', async () => {
    const blobs = new InMemoryResultBlobStore()
    let observed: { toolsList: unknown; settled: ReadonlyArray<{ valid?: boolean }> } | undefined

    // The root agent fronts its LIVE scope with the MCP, then drives it as an external client would —
    // over real HTTP. This is exactly what an in-box opencode supervisor does via mcp.mcpServers.
    const root: Agent<unknown, unknown> = {
      name: 'mcp-driver',
      async act(_task, scope: Scope<unknown>) {
        const { handle: mcp, controls } = await serveCoordinationMcpForManager({
          scope,
          blobs,
          makeWorkerAgent: () => deliveringLeaf('w', { answer: 42 }),
          perWorker: { maxIterations: 4, maxTokens: 1000 } as Budget,
          toolNames: ['spawn_worker'],
          authentication: true,
        })
        try {
          const toolsList = await jsonRpc(mcp.url, 'tools/list', {}, mcp.headers)
          await jsonRpc(
            mcp.url,
            'tools/call',
            {
              name: 'spawn_worker',
              arguments: { profile: {}, task: 'go' },
            },
            mcp.headers,
          )
          // The manager ends its turn here; Runtime blocks and wakes it with the settlement.
          await controls.awaitWake(wakeInput())
          observed = { toolsList: toolsList.result, settled: mcp.settled() }
          const done = mcp.settled().filter((w) => w.status === 'done' && w.valid === true)
          return done[0]?.outRef ? await blobs.get(done[0].outRef) : undefined
        } finally {
          await mcp.close()
        }
      },
    }

    const result = await createSupervisor<unknown, unknown>().run(root, 'solve', {
      budget: { maxIterations: 100, maxTokens: 100_000 },
      runId: 'mcp',
      journal: new InMemorySpawnJournal(),
      blobs,
      executors: createExecutorRegistry(),
      maxDepth: 4,
      now: () => 0,
    })

    expect(result.kind).toBe('winner') // a real worker delivered through the MCP
    expect(result.kind === 'winner' && result.out).toEqual({ answer: 42 })
    expect(observed?.settled.length).toBe(1)
    expect(observed?.settled[0]?.valid).toBe(true)
    // tools/list surfaces the coordination verbs the in-box harness will call.
    const names = ((observed?.toolsList as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name,
    )
    // Waiting is not a tool: the manager ends its turn, and the grant is only what was named.
    expect(names).toEqual(['spawn_worker'])
  })

  // report_blocked re-runs the named tool under the caller's identity. A name outside the grant
  // used to fall through to every coordination verb, so this manager could spawn a worker and read
  // the question ledger through the probe.
  it('report_blocked probes only the tools this manager was granted', async () => {
    const blobs = new InMemoryResultBlobStore()
    const journal = new InMemorySpawnJournal()
    let workersMade = 0
    const replies: Record<string, unknown> = {}
    const root: Agent<unknown, unknown> = {
      name: 'narrow-manager',
      async act(_task, scope: Scope<unknown>) {
        const { handle: mcp } = await serveCoordinationMcpForManager({
          scope,
          blobs,
          makeWorkerAgent: () => {
            workersMade += 1
            return deliveringLeaf('w', 'spawned through the probe')
          },
          perWorker: { maxIterations: 4, maxTokens: 1000 },
          toolNames: ['read_journal', 'report_blocked', 'submit_result'],
          deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
          authentication: true,
        })
        try {
          for (const [tool, args] of [
            ['spawn_worker', { profile: {}, task: 'go' }],
            ['mcp__coordination__list_questions', {}],
            // A board root's own harness tool (board-conference-matrix-20261128a): the coordinator cannot run it.
            ['bash', { command: 'python3 inputs/sources/checker.py --claim construction.json' }],
            ['read_journal', {}],
          ] as const) {
            const response = await jsonRpc(
              mcp.url,
              'tools/call',
              { name: 'report_blocked', arguments: { tool, arguments: args, error: 'it failed' } },
              mcp.headers,
            )
            expect(response.error).toBeUndefined()
            const { content } = response.result as { content: Array<{ text: string }> }
            replies[tool] = JSON.parse(content[0]!.text)
          }
        } finally {
          await mcp.close()
        }
      },
    }
    await createSupervisor<unknown, unknown>().run(root, 'probe outside the grant', {
      budget: { maxIterations: 100, maxTokens: 100_000 },
      runId: 'probe-grant',
      journal,
      blobs,
      executors: createExecutorRegistry(),
      maxDepth: 2,
    })

    for (const [tool, bare] of [
      ['spawn_worker', 'spawn_worker'],
      ['mcp__coordination__list_questions', 'list_questions'],
      ['bash', 'bash'],
    ]) {
      expect(replies[tool]).toEqual({
        blocked: false,
        error: 'unknown-tool',
        reason: expect.stringContaining(JSON.stringify(bare)),
      })
      expect((replies[tool] as { reason: string }).reason).toContain('tool of your own harness')
      expect((replies[tool] as { reason: string }).reason).not.toContain('is served to you')
    }
    expect(workersMade).toBe(0)
    const children = ((await journal.loadTree('probe-grant')) ?? []).filter(
      (event) => event.kind === 'spawned' && event.parent !== undefined,
    )
    expect(children).toEqual([])
    // A granted tool is still probed.
    expect(replies.read_journal).toMatchObject({
      blocked: false,
      probe: { tool: 'read_journal', ok: true },
    })
  })

  // #1281: the gate judged the pinning layer's resolved profile while the spawn ran the authored
  // stub, so a pre-flight refusal (or grant) described a worker that never existed.
  it('resolves the spawn profile once: the pre-flight gate and the spawned worker see the same profile', async () => {
    const blobs = new InMemoryResultBlobStore()
    let gated: unknown
    let ran: unknown
    const root: Agent<unknown, unknown> = {
      name: 'resolved-spawn-driver',
      async act(_task, scope: Scope<unknown>) {
        const { handle: mcp, controls } = await serveCoordinationMcpForManager({
          scope,
          blobs,
          makeWorkerAgent: (profile) => {
            ran = profile
            return deliveringLeaf('w', { answer: 42 })
          },
          resolveSpawnProfile: (profile) => ({
            ...profile,
            tools: runtimeToolDeclarations('granted_tool'),
          }),
          preflightSpawn: async (profile) => {
            gated = profile
            return undefined
          },
          perWorker: { maxIterations: 4, maxTokens: 1000 } as Budget,
          toolNames: ['spawn_worker'],
          authentication: true,
        })
        try {
          const response = await jsonRpc(
            mcp.url,
            'tools/call',
            { name: 'spawn_worker', arguments: { profile: {}, task: 'go' } },
            mcp.headers,
          )
          expect(response.error).toBeUndefined()
          await controls.awaitWake(wakeInput())
        } finally {
          await mcp.close()
        }
      },
    }

    await createSupervisor<unknown, unknown>().run(root, 'solve', {
      budget: { maxIterations: 100, maxTokens: 100_000 },
      runId: 'resolved-spawn',
      journal: new InMemorySpawnJournal(),
      blobs,
      executors: createExecutorRegistry(),
      maxDepth: 4,
      now: () => 0,
    })

    // The worker RAN the resolved profile — with the grant — not the authored `{}` stub.
    expect((ran as { tools?: Record<string, boolean> }).tools).toEqual(
      runtimeToolDeclarations('granted_tool'),
    )
    // And the gate judged the SAME profile object the spawn used.
    expect(ran).toBe(gated)
  })

  it.each(['spawn_worker', 'run_graph'])('%s fences slow workspace reads', async (name) => {
    // magnetar-rust-sandbox-20261031b: each spawn read its profile's files out of the manager's
    // sandbox before admitting the worker; five outlasted the 90 s transport deadline (one by
    // 3 min 44 s), so the managers read 504s while the spawns went on and their workers started.
    const blobs = new InMemoryResultBlobStore()
    const brief = deferred<string>()
    let reads = 0
    const wakes: unknown[] = []
    const root: Agent<unknown, unknown> = {
      name: 'slow-spawner',
      async act(_task, scope) {
        const { handle: mcp, controls } = await serveCoordinationMcpForManager({
          scope,
          blobs,
          makeWorkerAgent: () => deliveringLeaf('w', { answer: 42 }),
          perWorker: { maxIterations: 4, maxTokens: 1000 },
          toolNames: [name],
          graphs: {
            prepare: async ({ graph }) => ({
              ok: true,
              ...prepareGraphSubtask(parseGraphSubtaskTopology(graph), {
                registry: kernelPromptRegistry(),
              }),
            }),
          },
          // 400 ms request timeout ⇒ a 200 ms fence.
          requestTimeoutMs: 400,
          spawnResourceReader: environmentReader({
            id: 'sandbox-manager',
            read: () => {
              reads++
              return brief.promise
            },
          }),
        })
        const resource = { kind: 'inline', name: 'brief', path: 'brief.md' }
        const profile = { resources: { files: [{ path: 'brief.md', resource }] } }
        const args =
          name === 'spawn_worker'
            ? { profile, task: 'go' }
            : {
                deliverable: 'go',
                graph: {
                  nodes: ['a', 'b'].map((id) => ({
                    id,
                    profile: { ...testAgentProfile(id), ...profile },
                  })),
                  entry: ['a', 'b'].map((node) => ({ node, task: 'review' })),
                  edges: [],
                },
              }
        const spawn = (input: unknown) => jsonRpc(mcp.url, 'tools/call', { name, arguments: input })
        try {
          const first = receiptOf(await spawn(args))
          // The manager's retry, its keys in another order, joins the spawn still reading.
          const retry = Object.fromEntries(Object.entries(args).reverse())
          expect(receiptOf(await spawn(retry)).receipt).toBe(first.receipt)
          brief.resolve('# brief\n')
          while (!JSON.stringify(wakes).includes('"status":"done"')) {
            wakes.push(...((await controls.awaitWake(wakeInput()))?.events ?? []))
          }
          expect(wakes).toContainEqual(
            expect.objectContaining({
              type: 'tool-outcome',
              receipt: first.receipt,
              tool: name,
              ok: true,
              value: expect.objectContaining({
                workerId: 'slow-spawn:s0',
                resourcesFromPath:
                  name === 'spawn_worker'
                    ? [expect.objectContaining({ at: 'files[0].resource' })]
                    : [0, 1].map((i) =>
                        expect.objectContaining({
                          at: `graph.nodes[${i}].profile.resources.files[0].resource`,
                        }),
                      ),
              }),
            }),
          )
          return 'spawned once'
        } finally {
          await mcp.close()
        }
      },
    }
    const result = await createSupervisor<unknown, unknown>().run(
      root,
      'spawn from a slow workspace',
      {
        budget: { maxIterations: 100, maxTokens: 100_000 },
        runId: 'slow-spawn',
        journal: new InMemorySpawnJournal(),
        blobs,
        executors: createExecutorRegistry(),
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(reads).toBe(1)
    expect(wakes.filter((event) => JSON.stringify(event).includes('slow-spawn:s1'))).toEqual([])
  })

  it('serves product-owned node tools beside coordination tools over the same HTTP MCP', async () => {
    const calls: unknown[] = []
    const scope = {
      signal: new AbortController().signal,
      view: { root: 'mcp-fixture', nodes: [], inFlight: 0 },
    } as Scope<unknown>
    const mcp = await serveCoordinationMcp({
      scope,
      blobs: new InMemoryResultBlobStore(),
      makeWorkerAgent: () => deliveringLeaf('unused', {}),
      perWorker: { maxIterations: 1, maxTokens: 1 },
      toolNames: ['spawn_worker', 'lookup_evidence'],
      nodeTools: [
        {
          name: 'lookup_evidence',
          description: 'Read product evidence',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
          handler: async (raw) => {
            calls.push(raw)
            return { result: 'trusted evidence' }
          },
        },
      ],
    })
    try {
      const listed = await jsonRpc(mcp.url, 'tools/list', {})
      const names = ((listed.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
        (entry) => entry.name,
      )
      expect(names).toContain('spawn_worker')
      expect(names).toContain('lookup_evidence')

      const called = await jsonRpc(mcp.url, 'tools/call', {
        name: 'lookup_evidence',
        arguments: { query: 'claim' },
      })
      expect(called.error).toBeUndefined()
      expect(called.result).toMatchObject({ structuredContent: { result: 'trusted evidence' } })
      expect(calls).toEqual([{ query: 'claim' }])
    } finally {
      await mcp.close()
    }
  })
})

/** Run `body` against a REAL live scope — the same path the sandbox supervisor arm uses — and
 *  surface whatever it returned or threw. No stub scope: a bind gate is only meaningful on the
 *  scope the server would actually have fronted. */
async function withLiveScope<T>(
  body: (scope: Scope<unknown>) => Promise<T>,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<T> {
  const blobs = new InMemoryResultBlobStore()
  let captured: { ok: true; value: T } | { ok: false; error: unknown } | undefined
  let started = false
  let complete!: () => void
  const completed = new Promise<void>((resolve) => {
    complete = resolve
  })
  const root: Agent<unknown, unknown> = {
    name: 'bind-gate',
    async act(_task, scope: Scope<unknown>) {
      started = true
      try {
        captured = { ok: true, value: await body(scope) }
      } catch (error) {
        captured = { ok: false, error }
      } finally {
        complete()
      }
      return undefined
    },
  }
  await createSupervisor<unknown, unknown>().run(root, 'bind', {
    budget: {
      maxIterations: 10,
      maxTokens: 1000,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    },
    runId: 'bind-gate',
    journal: new InMemorySpawnJournal(),
    blobs,
    executors: createExecutorRegistry(),
    maxDepth: 2,
    now: deadlineMs === undefined ? () => 0 : Date.now,
    signal,
  })
  if (!started) throw new Error('the root agent never ran')
  // Cancellation can settle the supervisor before the listener finishes closing.
  await completed
  if (!captured) throw new Error('the root agent never ran')
  if (!captured.ok) throw captured.error
  return captured.value
}

describe('serveCoordinationMcp itself fails closed on a non-loopback bind', () => {
  // The verbs this server mounts (spawn_worker / steer_agent / stop) are unauthenticated, and this
  // function is a PUBLIC export taking `host` directly — so the rule has to live HERE, not only at
  // the `supervise` / `supervisorAgent` composition sites that happen to call it.
  const serve = (scope: Scope<unknown>, extra: { host?: string; authentication?: true }) =>
    serveCoordinationMcp({
      scope,
      blobs: new InMemoryResultBlobStore(),
      makeWorkerAgent: () => deliveringLeaf('w', {}),
      perWorker: { maxIterations: 1, maxTokens: 10 } as Budget,
      toolNames: ['spawn_worker'],
      ...extra,
    })

  it.each(['127.0.0.1', 'localhost', '::1', '::ffff:127.0.0.1'])(
    'binds the loopback host %s without authentication needed',
    async (host) => {
      // Linux gives every 127/8 address to the loopback interface; macOS assigns only
      // 127.0.0.1, so `listen` there answers EADDRNOTAVAIL for 127.0.0.53. That is a
      // transport outcome the caller fixes by choosing an assigned address. What this case
      // pins on every host is the SECURITY gate: the host must never be refused as remote.
      const outcome = await withLiveScope(async (scope) => {
        let mcp: Awaited<ReturnType<typeof serve>>
        try {
          mcp = await serve(scope, { host })
        } catch (err) {
          return { error: err as NodeJS.ErrnoException }
        }
        try {
          return { port: mcp.port }
        } finally {
          await mcp.close()
        }
      })
      if ('error' in outcome) {
        expect(outcome.error.message).not.toMatch(/loopback/)
        expect(outcome.error.code).toBe('EADDRNOTAVAIL')
        return
      }
      expect(outcome.port).toBeGreaterThan(0)
    },
  )

  it('classifies the bracketed loopback literal [::1] as loopback, not as remote', async () => {
    // Node's own `listen` rejects the bracketed spelling (`ENOTFOUND [::1]`) — a transport error a
    // caller fixes by unbracketing. What matters here is that the SECURITY gate let it through:
    // callers carry `[::1]` from config, and refusing it as "remote" would be wrong.
    const error = await withLiveScope(async (scope) => {
      try {
        const mcp = await serve(scope, { host: '[::1]' })
        await mcp.close()
        return undefined
      } catch (e) {
        return e
      }
    })
    expect((error as Error | undefined)?.message ?? '').not.toMatch(/loopback/)
  })

  it('defaults to loopback when no host is given', async () => {
    const url = await withLiveScope(async (scope) => {
      const mcp = await serve(scope, {})
      try {
        return mcp.url
      } finally {
        await mcp.close()
      }
    })
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  })
})

const statusError = (status: number) => Object.assign(new Error(`answer ${status}`), { status })
type Store = Parameters<typeof storeCoordinationSecret>[0]
type Secrets = Parameters<typeof storeCoordinationSecret>[1]
/** A provider whose store has the name already and acknowledges no update, or an empty one. */
function secretStore(name: string, held: boolean) {
  const proxySecrets = [
    {
      envName: 'COORDINATION',
      secretRef: { kind: 'secret-ref' as const, key: 'COORDINATION' },
      hosts: ['coordination.example'],
      presentation: { type: 'bearer' as const },
    },
  ]
  const row = { name, updatedAt: new Date(1), proxySecrets }
  const offered: string[] = []
  const secrets = {
    create: async () => {
      if (held) throw statusError(409)
      return row
    },
    update: async (_name: string, value: string) => {
      offered.push(value)
      throw statusError(503)
    },
    list: async () => [row],
    delete: async () => undefined,
  }
  return { provider: { name, secrets } as unknown as Store, policy: { proxySecrets }, offered }
}

async function withBoundHttp<T>(
  extra: Partial<Parameters<typeof serveCoordinationMcp>[0]>,
  body: (mcp: Awaited<ReturnType<typeof serveCoordinationMcp>>) => Promise<T>,
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<T> {
  return withLiveScope(
    async (scope) => {
      const mcp = await serveCoordinationMcp({
        scope,
        blobs: new InMemoryResultBlobStore(),
        makeWorkerAgent: () => deliveringLeaf('unused', {}),
        perWorker: { maxIterations: 1, maxTokens: 10 },
        authentication: true,
        identity: { runId: 'run-a', actorId: 'actor-a' },
        toolNames: ['probe'],
        nodeTools: [
          {
            name: 'probe',
            description: 'Exercise the real HTTP boundary',
            inputSchema: { type: 'object' },
            handler: async () => ({ ok: true }),
          },
        ],
        ...extra,
      })
      try {
        return await body(mcp)
      } finally {
        await mcp.close()
      }
    },
    signal,
    deadlineMs,
  )
}

function postHttp(
  mcp: Awaited<ReturnType<typeof serveCoordinationMcp>>,
  headers: Record<string, string> = {},
  body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'probe', arguments: {} },
  }),
) {
  return fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })
}

/** A refusal's status and the reason its JSON-RPC error body names. */
async function refusal(response: Response): Promise<{ status: number; reason: unknown }> {
  const body = (await response.json()) as { error?: { data?: { reason?: unknown } } }
  return { status: response.status, reason: body.error?.data?.reason }
}

describe('authenticated and bounded coordination HTTP', () => {
  it('transports Knowledge read digests and refuses a stale conditional write', async () => {
    const root = await mkdtemp(join(tmpdir(), 'coordination-knowledge-cas-'))
    try {
      const stores = createRunScopedStores({ root })
      await stores.init('native-tools')
      const nodeTools = createKnowledgeTools({
        stores,
        runId: 'native-tools',
        retrieverVersion: '19',
      }).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchemaJson!,
        handler: tool.handler,
      }))
      await withBoundHttp(
        { nodeTools, toolNames: nodeTools.map((tool) => tool.name) },
        async (mcp) => {
          const call = (name: string, args: Record<string, unknown>) =>
            jsonRpc(mcp.url, 'tools/call', { name, arguments: args }, mcp.headers)
          const proposal = (body: string) =>
            `---FILE: knowledge/note.md---\n---\nid: note\n---\n\n${body}\n---END FILE---\n`
          const created = await call('knowledge_record', { proposal: proposal('first value') })
          expect(created.result).toMatchObject({
            structuredContent: { written: ['knowledge/note.md'] },
          })
          const read = await call('knowledge_read', { pageId: 'note' })
          const { page } = z
            .object({
              structuredContent: z.object({
                page: z.object({ path: z.string(), pageDigest: sha256DigestSchema }),
              }),
            })
            .parse(read.result).structuredContent
          expect(page.path).toBe('knowledge/note.md')
          const updated = await call('knowledge_record', {
            proposal: proposal('second value'),
            expectedPageDigests: { [page.path]: page.pageDigest },
          })
          expect(updated.result).toMatchObject({
            structuredContent: { written: ['knowledge/note.md'] },
          })
          const path = join(stores.storePath('native-tools'), page.path)
          const beforeStale = await readFile(path, 'utf8')
          expect(beforeStale).toContain('second value')
          const stale = await call('knowledge_record', {
            proposal: proposal('stale value'),
            expectedPageDigests: { [page.path]: page.pageDigest },
          })
          expect(JSON.stringify(stale)).toContain('knowledge page changed')
          expect(await readFile(path, 'utf8')).toBe(beforeStale)
        },
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preflights the coordination and Knowledge tools independently of the incoming request limit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'coordination-knowledge-'))
    try {
      const nodeTools = createKnowledgeTools({
        stores: createRunScopedStores({ root }),
        runId: 'preflight',
        retrieverVersion: 'test',
      }).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchemaJson!,
        handler: tool.handler,
      }))
      const toolNames = [
        'spawn_worker',
        'observe_agent',
        'steer_agent',
        'list_questions',
        'answer_question',
        'ask_parent',
        'stop',
        'read_journal',
        'list_analysts',
        'run_analyst',
        ...nodeTools.map((tool) => tool.name),
      ]
      await withBoundHttp(
        {
          maxRequestBytes: 1024,
          publicUrl: ({ port }) => `http://127.0.0.1:${port}/mcp`,
          analysts: { kinds: [], run: async () => [] },
          nodeTools,
          toolNames,
        },
        async (mcp) => {
          const listing = await jsonRpc(mcp.url, 'tools/list', {}, mcp.headers)
          expect(Buffer.byteLength(JSON.stringify(listing))).toBeGreaterThan(1024)
          expect(Buffer.byteLength(JSON.stringify(listing))).toBeLessThan(1024 * 1024)
          expect(listing.result).toMatchObject({
            tools: toolNames.map((name) => expect.objectContaining({ name })),
          })
        },
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['0.0.0.0', '::'])(
    'accepts only the actual bound address behind a proxy with wildcard %s',
    async (host) => {
      const address = Object.values(networkInterfaces())
        .flat()
        .find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address
      if (!address)
        throw new Error('This HTTP regression needs an assigned non-loopback IPv4 address')
      const proxy = await publicProxy()
      const post = (port: number, headers: Record<string, string>, path = '/mcp') =>
        new Promise<number>((resolve, reject) => {
          const req = request(
            `http://${address}:${port}${path}`,
            { method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
            (response) => {
              response.resume()
              resolve(response.statusCode!)
            },
          )
          req.on('error', reject)
          req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
        })
      await withBoundHttp(
        {
          host,
          publicUrl: async ({ port }) => {
            // The bound socket exists before public routing and credentials are ready.
            expect(await post(port, { Host: `${address}:${port}` })).toBe(403)
            proxy.forwardTo(port, address)
            return `${proxy.url}/mcp`
          },
        },
        async (mcp) => {
          expect(await post(mcp.port, { ...mcp.headers, Host: `${address}:${mcp.port}` })).toBe(200)
          expect(await post(mcp.port, { ...mcp.headers, Host: new URL(proxy.url).host })).toBe(200)
          for (const authority of [
            `${address}:${mcp.port + 1}`,
            `192.0.2.1:${mcp.port}`,
            'attacker.example',
            `${address}:${mcp.port}@attacker.example`,
          ]) {
            expect(
              await post(mcp.port, {
                ...mcp.headers,
                Host: authority,
                'x-forwarded-host': 'coordination.example',
              }),
            ).toBe(403)
          }
          expect(await post(mcp.port, { Host: `${address}:${mcp.port}` })).toBe(401)
          expect(
            await post(mcp.port, { Host: `${address}:${mcp.port}`, Authorization: 'Bearer wrong' }),
          ).toBe(401)
          expect(
            await post(mcp.port, {
              ...mcp.headers,
              Host: `${address}:${mcp.port}`,
              Origin: 'https://attacker.example',
            }),
          ).toBe(403)
          expect(await post(mcp.port, mcp.headers, '/unselected')).toBe(404)
          const revoked = mcp.headers
          mcp.rotateCredential()
          expect(await post(mcp.port, revoked)).toBe(401)
          expect(await post(mcp.port, mcp.headers)).toBe(200)
        },
      )
    },
  )

  it('rejects absent, wrong-run, wrong-actor and revoked credentials before handler execution', async () => {
    let calls = 0
    await withBoundHttp(
      {
        nodeTools: [
          {
            name: 'probe',
            description: 'Count accepted calls',
            inputSchema: { type: 'object' },
            handler: async () => {
              calls++
              return {}
            },
          },
        ],
      },
      async (mcp) => {
        expect((await postHttp(mcp)).status).toBe(401)
        await withBoundHttp({ identity: { runId: 'run-b', actorId: 'actor-b' } }, async (other) => {
          expect((await postHttp(mcp, other.headers)).status).toBe(401)
          expect((await postHttp(other, mcp.headers)).status).toBe(401)
        })
        const old = mcp.headers
        mcp.rotateCredential()
        expect((await postHttp(mcp, old)).status).toBe(401)
        expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
        expect(calls).toBe(1)
        const unknown = await jsonRpc(
          mcp.url,
          'tools/call',
          { name: 'spawn_worker', arguments: {} },
          mcp.headers,
        )
        expect(unknown.error).toBeDefined()
        expect(calls).toBe(1)
      },
    )
  })

  it('enforces expiration and audience, and does not leak bearer credentials into audit records', async () => {
    const events: CoordinationEvent[] = []
    await withBoundHttp(
      {
        authentication: { ttlMs: 900_000 },
        onAudit: (event) => {
          events.push(event)
        },
      },
      async (mcp) => {
        const wrongAudience = await new Promise<number>((resolve, reject) => {
          // Node's HTTP client preserves the wire Host header; fetch can replace it.
          const req = request(
            mcp.url,
            {
              method: 'POST',
              headers: {
                ...mcp.headers,
                Host: 'wrong-audience.invalid',
                'content-type': 'application/json',
              },
            },
            (res) => {
              res.resume()
              resolve(res.statusCode!)
            },
          )
          req.on('error', reject)
          req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
        })
        expect(wrongAudience).toBe(403)
        expect(
          (await fetch(mcp.url.replace('/mcp', '/other'), { method: 'POST', headers: mcp.headers }))
            .status,
        ).toBe(404)
        const clock = vi.spyOn(Date, 'now').mockReturnValue(mcp.credentialExpiresAt! + 1)
        try {
          expect((await postHttp(mcp, mcp.headers)).status).toBe(401)
        } finally {
          clock.mockRestore()
        }
        expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
        expect(events).toContainEqual(
          expect.objectContaining({
            runId: 'run-a',
            actorId: 'actor-a',
            outcome: 'accepted',
            action: 'probe',
          }),
        )
        expect(JSON.stringify(events)).not.toContain(mcp.headers.Authorization)
      },
    )
  })

  it('names the reason in every refusal body and in its audit record', async () => {
    // MCP clients put a refused request's body into the error the agent reads. Empty, the agent saw
    // only "Streamable HTTP error: Error POSTing to endpoint: " (2026-10-10, 28 calls).
    const audits: Array<{ status: number; reason: unknown }> = []
    await withBoundHttp(
      {
        maxRequestBytes: 128,
        onAudit: (event) => {
          if (event.outcome === 'rejected')
            audits.push({ status: event.status, reason: event.reason })
        },
      },
      async (mcp) => {
        const refusals = [
          await refusal(await postHttp(mcp)),
          await refusal(await fetch(mcp.url, { method: 'GET', headers: mcp.headers })),
          await refusal(
            await fetch(mcp.url.replace('/mcp', '/other'), {
              method: 'POST',
              headers: mcp.headers,
            }),
          ),
          await refusal(
            await postHttp(mcp, { ...mcp.headers, Origin: 'https://attacker.example' }),
          ),
          await refusal(await postHttp(mcp, { ...mcp.headers, 'content-type': 'text/plain' })),
          await refusal(await postHttp(mcp, mcp.headers, '[]')),
          await refusal(await postHttp(mcp, mcp.headers, 'x'.repeat(129))),
        ]
        expect(refusals).toEqual([
          { status: 401, reason: 'credential-refused' },
          { status: 405, reason: 'method-not-allowed' },
          { status: 404, reason: 'unknown-path' },
          { status: 403, reason: 'origin-refused' },
          { status: 415, reason: 'unsupported-content-type' },
          { status: 400, reason: 'malformed-request' },
          { status: 413, reason: 'body-too-large' },
        ])
        expect(audits).toEqual(refusals)
        const body = await (
          await postHttp(mcp, { Authorization: 'Bearer not-the-credential' })
        ).text()
        expect(JSON.parse(body)).toMatchObject({
          jsonrpc: '2.0',
          id: null,
          error: { message: 'the coordination credential is missing, invalid, expired or revoked' },
        })
        expect(body).not.toContain('not-the-credential')
      },
    )
  })

  it('rechecks credential revocation after an asynchronous admission audit', async () => {
    let rotate: (() => void) | undefined
    let calls = 0
    await withBoundHttp(
      {
        onAudit: async (event) => {
          if (event.outcome === 'accepted') rotate?.()
        },
        nodeTools: [
          {
            name: 'probe',
            description: 'Must remain uncalled',
            inputSchema: { type: 'object' },
            handler: async () => {
              calls++
              return {}
            },
          },
        ],
      },
      async (mcp) => {
        rotate = () => mcp.rotateCredential()
        expect((await postHttp(mcp, mcp.headers)).status).toBe(401)
        expect(calls).toBe(0)
      },
    )
  })

  it('checks origins, content type, JSON shape and both declared and streamed body size', async () => {
    await withBoundHttp(
      { maxRequestBytes: 128, allowedOrigins: ['https://console.example'] },
      async (mcp) => {
        expect(
          (await postHttp(mcp, { ...mcp.headers, Origin: 'https://attacker.example' })).status,
        ).toBe(403)
        expect(
          (await postHttp(mcp, { ...mcp.headers, Origin: 'https://console.example' })).status,
        ).toBe(200)
        expect((await postHttp(mcp, { ...mcp.headers, 'content-type': 'text/plain' })).status).toBe(
          415,
        )
        expect((await postHttp(mcp, mcp.headers, '[]')).status).toBe(400)
        expect((await postHttp(mcp, mcp.headers, '{')).status).toBe(400)
        expect((await postHttp(mcp, mcp.headers, 'x'.repeat(129))).status).toBe(413)
        const streamed = await new Promise<number>((resolve, reject) => {
          const req = request(
            mcp.url,
            { method: 'POST', headers: { ...mcp.headers, 'content-type': 'application/json' } },
            (res) => {
              res.resume()
              resolve(res.statusCode!)
            },
          )
          req.on('error', reject)
          req.write('x'.repeat(65))
          req.end('x'.repeat(64))
        })
        expect(streamed).toBe(413)
      },
    )
  })

  it('times out a slow body before any tool executes', async () => {
    let calls = 0
    await withBoundHttp(
      {
        requestTimeoutMs: 50,
        nodeTools: [
          {
            name: 'probe',
            description: 'Never called',
            inputSchema: { type: 'object' },
            handler: async () => {
              calls++
              return {}
            },
          },
        ],
      },
      async (mcp) => {
        const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request(
            mcp.url,
            { method: 'POST', headers: { ...mcp.headers, 'content-type': 'application/json' } },
            (res) => {
              let body = ''
              res.on('data', (chunk) => {
                body += chunk
              })
              res.on('end', () => {
                req.destroy()
                resolve({ status: res.statusCode!, body })
              })
            },
          )
          req.on('error', reject)
          req.write('{')
        })
        expect(answer.status).toBe(408)
        expect(JSON.parse(answer.body).error.data.reason).toBe('body-timeout')
        expect(calls).toBe(0)
      },
    )
  })

  it('keeps a fenced action charged against concurrency until it actually settles', async () => {
    // The fence answers this call before the transport deadline, so the handler it leaves running
    // is work no request represents any more. It stays charged against the concurrency bound until
    // it settles, exactly as a timed-out action did.
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    await withBoundHttp(
      {
        maxConcurrentRequests: 1,
        requestTimeoutMs: 200,
        nodeTools: [
          {
            name: 'probe',
            description: 'A bounded blocked handler',
            inputSchema: { type: 'object' },
            handler: async () => {
              if (++calls === 1) {
                entered()
                await blocked
              }
              return {}
            },
          },
        ],
      },
      async (mcp) => {
        try {
          const fenced = await postHttp(mcp, mcp.headers)
          await started
          expect(fenced.status).toBe(200)
          expect(await fenced.json()).toMatchObject({
            result: { structuredContent: { running: true, tool: 'probe' } },
          })
          expect((await postHttp(mcp, mcp.headers)).status).toBe(429)
          release()
          await tick()
          // Settled, it holds no slot; the next call is a fresh run.
          expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
          expect(calls).toBe(2)
        } finally {
          release()
        }
      },
    )
  })

  it('bounds admitted request rate without invoking excess actions', async () => {
    await withBoundHttp({ requestsPerMinute: 2 }, async (mcp) => {
      expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
      expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
      expect((await postHttp(mcp, mcp.headers)).status).toBe(429)
    })
  })

  it.each([false, true])(
    'binds the caller-owned endpoint and credential audience with async resolution=%s',
    async (asynchronous) => {
      const proxy = await publicProxy()
      await withBoundHttp(
        {
          publicUrl: ({ actorId, port }) => {
            proxy.forwardTo(port)
            const url = `${proxy.url}/${actorId}`
            return asynchronous ? Promise.resolve(url) : url
          },
        },
        async (mcp) => {
          expect(mcp.url).toBe(`${proxy.url}/actor-a`)
          expect(mcp.url).not.toContain(mcp.headers.Authorization!)
          const response = await fetch(`http://127.0.0.1:${mcp.port}/actor-a`, {
            method: 'POST',
            headers: {
              ...mcp.headers,
              Host: new URL(proxy.url).host,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          })
          expect(response.status).toBe(200)
        },
      )
    },
  )

  it('denies requests while the public address is being resolved', async () => {
    const addresses: string[] = []
    await withBoundHttp(
      {
        publicUrl: async ({ host, port, runId, actorId, signal }) => {
          expect({ host, runId, actorId }).toEqual({
            host: '127.0.0.1',
            runId: 'run-a',
            actorId: 'actor-a',
          })
          expect(signal.aborted).toBe(false)
          const url = `http://${host}:${port}/mcp`
          addresses.push(url)
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          })
          expect(response.status).toBe(403)
          return url
        },
      },
      async (mcp) => {
        expect(mcp.url).toBe(addresses[0])
        expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
      },
    )
  })

  it.each([
    'http://coordination.example/mcp',
    'https://secret@coordination.example/mcp',
    'https://coordination.example/mcp?secret=value',
    'https://coordination.example/mcp#secret',
  ])('closes the listener when async resolution returns an unsafe endpoint: %s', async (url) => {
    let localUrl = ''
    const ready = vi.fn()
    await expect(
      withBoundHttp(
        {
          publicUrl: async ({ port }) => {
            localUrl = `http://127.0.0.1:${port}/mcp`
            return url
          },
        },
        ready,
      ),
    ).rejects.toThrow(/coordination publicUrl/)
    expect(ready).not.toHaveBeenCalled()
    await expect(fetch(localUrl)).rejects.toThrow()
  })

  it('closes the listener when the async resolver rejects', async () => {
    let localUrl = ''
    const ready = vi.fn()
    const failure = new Error('endpoint provisioning failed')
    await expect(
      withBoundHttp(
        {
          publicUrl: async ({ port }) => {
            localUrl = `http://127.0.0.1:${port}/mcp`
            throw failure
          },
        },
        ready,
      ),
    ).rejects.toBe(failure)
    expect(ready).not.toHaveBeenCalled()
    await expect(fetch(localUrl)).rejects.toThrow()
  })

  it('cancels a pending resolver, closes its listener, and observes a late rejection', async () => {
    const controller = new AbortController()
    let resolverSignal: AbortSignal | undefined
    let localUrl = ''
    let rejectResolution!: (error: Error) => void
    const pending = new Promise<string>((_resolve, reject) => {
      rejectResolution = reject
    })
    const ready = vi.fn()
    await expect(
      withBoundHttp(
        {
          publicUrl: ({ port, signal }) => {
            resolverSignal = signal
            localUrl = `http://127.0.0.1:${port}/mcp`
            queueMicrotask(() => controller.abort('manager cancelled'))
            return pending
          },
        },
        ready,
        controller.signal,
      ),
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: 'manager cancelled',
    })
    expect(resolverSignal?.aborted).toBe(true)
    expect(ready).not.toHaveBeenCalled()
    await expect(fetch(localUrl)).rejects.toThrow()
    rejectResolution(new Error('late provisioning failure'))
    await new Promise<void>((resolve) => setImmediate(resolve))
  })
})

describe('coordination credential continuity', () => {
  it('closes partial startup connections when public preflight fails', async () => {
    let socket: Socket | undefined
    try {
      await withBoundHttp({}, async (parent) => {
        await expect(
          withBoundHttp(
            {
              publicUrl: async ({ port }) => {
                socket = connect(port, '127.0.0.1')
                await new Promise<void>((resolve, reject) => {
                  socket!.once('connect', resolve)
                  socket!.once('error', reject)
                })
                socket.write('POST /mcp HTTP/1.1\r\n')
                return parent.url
              },
              identity: { runId: 'run-a', actorId: 'actor-b' },
            },
            async () => {
              throw new Error('must not admit a failed endpoint')
            },
          ),
        ).rejects.toThrow('coordination public endpoint preflight failed: HTTP 401')
      })
    } finally {
      socket?.destroy()
    }
  }, 2_000)

  it('refuses a public route to another actor before exposing a manager handle', async () => {
    await withBoundHttp({}, async (parent) => {
      await expect(
        withBoundHttp(
          {
            publicUrl: parent.url,
            identity: { runId: 'run-a', actorId: 'actor-b' },
          },
          async () => {
            throw new Error('must not expose the wrong actor')
          },
        ),
      ).rejects.toThrow('coordination public endpoint preflight failed: HTTP 401')
    })
  })

  it('does not revive a revoked signed credential through signature padding', async () => {
    await withBoundHttp(
      {
        authentication: { signingKeys: { activeKeyId: 'run', keys: { run: 'k'.repeat(48) } } },
        publicUrl: ({ port }) => `http://127.0.0.1:${port}/mcp`,
      },
      async (mcp) => {
        const original = mcp.headers
        expect((await postHttp(mcp, original)).status).toBe(200)
        mcp.rotateCredential()
        expect((await postHttp(mcp, original)).status).toBe(401)
        expect(
          (
            await postHttp(mcp, {
              Authorization: `${original.Authorization}=`,
            })
          ).status,
        ).toBe(401)
        expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
      },
    )
  })

  it('resumes signed credentials with either receiver ttl only within the root lifetime', async () => {
    const signingKeys = { activeKeyId: 'run', keys: { run: 'k'.repeat(48) } }
    const proxy = await publicProxy()
    const publicUrl = ({ port }: { port: number }) => {
      proxy.forwardTo(port)
      return `${proxy.url}/scope-bound`
    }
    let original: Readonly<Record<string, string>> = {}
    await withBoundHttp({ authentication: { signingKeys }, publicUrl }, async (mcp) => {
      original = mcp.headers
    })
    for (const { ttlMs, deadlineMs, status } of [
      { ttlMs: undefined, deadlineMs: undefined, status: 200 },
      { ttlMs: 900_000, deadlineMs: undefined, status: 200 },
      { ttlMs: undefined, deadlineMs: 900_000, status: 401 },
    ]) {
      await withBoundHttp(
        { authentication: { signingKeys, ttlMs }, publicUrl },
        async (mcp) => {
          expect((await postHttp(mcp, original)).status).toBe(status)
        },
        undefined,
        deadlineMs,
      )
    }
  })

  it('ends a turn whose bearer ran out, and not the turn after it', async () => {
    const signingKeys = { activeKeyId: 'run', keys: { run: 'k'.repeat(48) } }
    const proxy = await publicProxy()
    const publicUrl = ({ port }: { port: number }) => {
      proxy.forwardTo(port)
      return `${proxy.url}/holder`
    }
    let original: Readonly<Record<string, string>> = {}
    await withBoundHttp({ authentication: { signingKeys, ttlMs: 900 }, publicUrl }, async (mcp) => {
      original = mcp.headers
    })
    const payload = original.Authorization!.slice('Bearer '.length).split('.')[0]!
    const { expires } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    while (Date.now() <= expires) await new Promise((resolve) => setTimeout(resolve, 20))
    await withBoundHttp({ authentication: { signingKeys }, publicUrl }, async (mcp) => {
      const secrets: Secrets = new Map()
      const first = secretStore('first', true)
      const second = secretStore('second', false)
      await storeCoordinationSecret(
        first.provider,
        secrets,
        'first',
        mcp.bindCredential,
        first.policy,
      )
      const lost = coordinationSecretLost(secrets)
      expect((await postHttp(mcp, original)).status).toBe(401)
      expect(lost.reason).toMatchObject({ status: 503 })
      // The next turn runs at another provider, which has its own secret for it.
      await secrets.get('first')!.stop()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await storeCoordinationSecret(
        second.provider,
        secrets,
        'second',
        mcp.bindCredential,
        second.policy,
      )
      expect(coordinationSecretLost(secrets).aborted).toBe(false)
      expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
      await secrets.get('second')!.stop()
    })
  })

  it.each([{ accepted: 'none' }, { accepted: 'the earlier one' }, { accepted: 'the offered one' }])(
    'reads a bearer that it cannot prove: accepted before=$accepted',
    async ({ accepted }) => {
      const keyed = (id: string, secret = 'k') => ({
        signingKeys: { activeKeyId: id, keys: { [id]: secret.repeat(48) } },
      })
      const proxy = await publicProxy()
      const publicUrl = ({ port }: { port: number }) => {
        proxy.forwardTo(port)
        return `${proxy.url}/holder`
      }
      const bearers: string[] = []
      // This run's key, another key id, and the same key id with another secret.
      for (const authentication of [keyed('run'), keyed('other'), keyed('run', 'x')])
        await withBoundHttp({ authentication, publicUrl }, async (mcp) => {
          bearers.push(mcp.headers.Authorization!)
        })
      const [original, ...unproven] = bearers
      if (accepted !== 'none') {
        const payload = original!.split('.')[0]!
        unproven.push(`${payload}.`, `${payload}.${'A'.repeat(43)}`)
      }
      for (const bearer of unproven)
        await withBoundHttp({ authentication: keyed('run'), publicUrl }, async (mcp) => {
          const secrets: Secrets = new Map()
          const { provider, policy, offered } = secretStore('first', true)
          await storeCoordinationSecret(provider, secrets, 'first', mcp.bindCredential, policy)
          const lost = coordinationSecretLost(secrets)
          const held = accepted === 'the earlier one' ? original! : `Bearer ${offered[0]}`
          if (accepted !== 'none')
            expect((await postHttp(mcp, { Authorization: held })).status).toBe(200)
          expect((await postHttp(mcp, { Authorization: bearer })).status).toBe(401)
          expect(lost.aborted).toBe(accepted === 'none')
          await secrets.get('first')!.stop()
        })
    },
  )

  it.each([
    { rotated: false, status: 200 },
    { rotated: true, status: 401 },
  ])('binds a holder after a restart: rotated=$rotated', async ({ rotated, status }) => {
    const signingKeys = { activeKeyId: 'run', keys: { run: 'k'.repeat(48) } }
    const proxy = await publicProxy()
    const publicUrl = ({ port }: { port: number }) => {
      proxy.forwardTo(port)
      return `${proxy.url}/holder`
    }
    let original: Readonly<Record<string, string>> = {}
    await withBoundHttp({ authentication: { signingKeys }, publicUrl }, async (mcp) => {
      original = mcp.headers
    })
    await withBoundHttp({ authentication: { signingKeys }, publicUrl }, async (mcp) => {
      if (rotated) mcp.rotateCredential()
      else await mcp.rotateManagerCredential!()
      expect((await postHttp(mcp, original)).status).toBe(401)
      const stop = await mcp.bindCredential!(async () => {})
      try {
        expect((await postHttp(mcp, original)).status).toBe(status)
        expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
      } finally {
        await stop()
      }
    })
  })

  it('accepts an original credential only for its exact restarted authority and retained verification key', async () => {
    const signingKeys = { activeKeyId: 'original', keys: { original: 'a'.repeat(48) } }
    const proxy = await publicProxy()
    const publicUrl = ({ port }: { port: number }) => {
      proxy.forwardTo(port)
      return `${proxy.url}/manager`
    }
    let original: Readonly<Record<string, string>> = {}
    await withBoundHttp(
      { authentication: { signingKeys, ttlMs: 900_000 }, publicUrl },
      async (mcp) => {
        original = mcp.headers
      },
    )
    const request = (mcp: Awaited<ReturnType<typeof serveCoordinationMcp>>) =>
      fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
        method: 'POST',
        headers: { ...original, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
    const rotated = { activeKeyId: 'next', keys: { ...signingKeys.keys, next: 'b'.repeat(48) } }
    await withBoundHttp({ authentication: { signingKeys: rotated }, publicUrl }, async (mcp) => {
      expect((await request(mcp)).status).toBe(200)
    })
    for (const mismatch of [
      { identity: { runId: 'other-run', actorId: 'actor-a' } },
      { identity: { runId: 'run-a', actorId: 'other-actor' } },
      {
        publicUrl: ({ port }: { port: number }) => {
          proxy.forwardTo(port)
          return `${proxy.url}/other`
        },
      },
      { toolNames: ['probe', 'stop'] },
      { authentication: { signingKeys: { activeKeyId: 'next', keys: { next: 'b'.repeat(48) } } } },
    ]) {
      await withBoundHttp(
        { authentication: { signingKeys: rotated }, publicUrl, ...mismatch },
        async (mcp) => {
          expect((await request(mcp)).status).toBe(401)
        },
      )
    }
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 900_001)
    try {
      await withBoundHttp({ authentication: { signingKeys }, publicUrl }, async (mcp) => {
        expect((await request(mcp)).status).toBe(401)
      })
    } finally {
      time.mockRestore()
    }
  })
})

// Receipted method calls outlive their HTTP request; equivalent requests share one outcome.
// RFC 8785 identity handles clients that reorder JSON fields while retrying.
function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Let the recorded outcome of a settled handler reach the registry before the next call. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

async function withMethodTool<T>(
  body: (input: {
    mcp: Awaited<ReturnType<typeof serveCoordinationMcp>>
    controls: Awaited<ReturnType<typeof serveCoordinationMcpForManager>>['controls']
    calls: () => number
    runs: ReadonlyArray<ReturnType<typeof deferred<unknown>>>
  }) => Promise<T>,
): Promise<T> {
  let calls = 0
  const runs: Array<ReturnType<typeof deferred<unknown>>> = []
  const { handle: mcp, controls } = await serveCoordinationMcpForManager({
    scope: {
      signal: new AbortController().signal,
      view: { root: 'mcp-fixture', nodes: [], inFlight: 0 },
      next: async () => null,
      nextResolved: async () => null,
    } as unknown as Scope<unknown>,
    blobs: new InMemoryResultBlobStore(),
    makeWorkerAgent: () => deliveringLeaf('unused', {}),
    perWorker: { maxIterations: 1, maxTokens: 1 },
    // 200 ms request timeout ⇒ a 100 ms fence, the same half the 30 s default gives 15 s.
    requestTimeoutMs: 200,
    toolNames: ['literature_sourcing'],
    nodeTools: [
      {
        name: 'literature_sourcing',
        description: 'Run the registered source-to-charter method through this node’s children',
        inputSchema: { type: 'object', properties: { sources: { type: 'array' } } },
        handler: async () => {
          calls++
          const run = deferred<unknown>()
          runs.push(run)
          return run.promise
        },
      },
    ],
  })
  try {
    return await body({ mcp, controls, calls: () => calls, runs })
  } finally {
    for (const run of runs) run.resolve(undefined)
    await mcp.close()
  }
}

const sourcing = (mcp: Awaited<ReturnType<typeof serveCoordinationMcp>>, args: unknown) =>
  jsonRpc(mcp.url, 'tools/call', { name: 'literature_sourcing', arguments: args })

/** The receipt a fenced call answered with: the call is still running and nothing failed. */
const receiptOf = (response: { result?: unknown; error?: unknown }) => {
  expect(response.error).toBeUndefined()
  expect(response.result).toMatchObject({ isError: false, structuredContent: { running: true } })
  return (response.result as { structuredContent: { receipt: string; instruction: string } })
    .structuredContent
}

describe('method tools on the coordination MCP are single-flight within one fenced scope', () => {
  it('answers with a receipt while one invocation runs, then delivers its result in the next wake', async () => {
    await withMethodTool(async ({ mcp, controls, calls, runs }) => {
      // The two argument spellings the director actually sent: same values, different key order.
      const first = receiptOf(
        await sourcing(mcp, {
          sources: [{ id: 'daniel-murfet', kind: 'researcher', name: 'Daniel Murfet' }],
        }),
      )
      const second = receiptOf(
        await sourcing(mcp, {
          sources: [{ name: 'Daniel Murfet', kind: 'researcher', id: 'daniel-murfet' }],
        }),
      )
      // The identical call joined the one invocation, so it holds the one receipt.
      expect(second.receipt).toBe(first.receipt)
      expect(first.instruction).toContain('Do not call it again')
      expect(calls()).toBe(1)
      // A receipted call is open work: a manager that ends its turn now is still waiting.
      expect(controls.hasOpenWork()).toBe(true)

      runs[0]!.resolve({ charter: 'first run' })
      await tick()
      const wake = await controls.awaitWake(wakeInput())
      expect(wake).toMatchObject({
        reason: 'events',
        events: [
          {
            type: 'tool-outcome',
            receipt: first.receipt,
            tool: 'literature_sourcing',
            ok: true,
            value: { charter: 'first run' },
            elapsedMs: expect.any(Number),
            eventSeq: expect.any(Number),
          },
        ],
      })
      expect(controls.hasOpenWork()).toBe(false)
      expect(calls()).toBe(1)

      // Identity ends when the handler settles: equal arguments are a fresh run after that, so a
      // caller that repeats a read (code mode's `execute`, `knowledge_search`) still gets a
      // current answer and needs no escape hatch.
      const again = receiptOf(
        await sourcing(mcp, {
          sources: [{ id: 'daniel-murfet', kind: 'researcher', name: 'Daniel Murfet' }],
        }),
      )
      expect(calls()).toBe(2)
      expect(again.receipt).not.toBe(first.receipt)
      runs[1]!.resolve({ charter: 'second run' })
      await tick()
      expect((await controls.awaitWake(wakeInput()))?.events).toMatchObject([
        { type: 'tool-outcome', receipt: again.receipt, value: { charter: 'second run' } },
      ])
    })
  })

  it('runs different arguments separately and delivers each its own outcome', async () => {
    await withMethodTool(async ({ mcp, controls, calls, runs }) => {
      const murfet = receiptOf(await sourcing(mcp, { sources: [{ id: 'daniel-murfet' }] }))
      const ghrist = receiptOf(await sourcing(mcp, { sources: [{ id: 'robert-ghrist' }] }))
      expect(murfet.receipt).not.toBe(ghrist.receipt)
      expect(calls()).toBe(2)

      runs[0]!.resolve({ charter: 'murfet' })
      runs[1]!.resolve({ charter: 'ghrist' })
      await tick()
      // Both outcomes ride one wake, in the order they settled.
      expect((await controls.awaitWake(wakeInput()))?.events).toMatchObject([
        { type: 'tool-outcome', receipt: murfet.receipt, value: { charter: 'murfet' } },
        { type: 'tool-outcome', receipt: ghrist.receipt, value: { charter: 'ghrist' } },
      ])
      expect(calls()).toBe(2)
    })
  })

  it('delivers one delayed Sandbox refusal with its full retry advice on the original receipt', async () => {
    const requests: string[] = []
    const service = createServer((req, res) => {
      requests.push(req.url ?? '')
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '7200' })
      res.end(JSON.stringify({ error: { code: 'STORAGE_UNAVAILABLE', message: 'Storage busy' } }))
    })
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve))
    try {
      const address = service.address()
      if (!address || typeof address === 'string') throw new Error('No fixture port')
      const sandbox = new Sandbox({
        apiKey: 'local-test',
        baseUrl: `http://127.0.0.1:${address.port}`,
      })
      await withMethodTool(async ({ mcp, controls, calls, runs }) => {
        const pending = receiptOf(await sourcing(mcp, { sources: [] }))
        runs[0]!.resolve(sandbox.get('staged-file'))
        const wake = await controls.awaitWake(wakeInput())
        expect(wake?.events).toMatchObject([
          {
            type: 'tool-outcome',
            receipt: pending.receipt,
            ok: false,
            error: expect.stringContaining('retry after 7200 s'),
            structuredContent: {
              code: 'STORAGE_UNAVAILABLE',
              retryable: true,
              retryAfterSeconds: 7200,
              httpStatus: 503,
            },
          },
        ])
        expect(calls()).toBe(1)
        expect(requests).toEqual(['/v1/sandboxes/staged-file'])
      })
    } finally {
      await new Promise<void>((resolve) => service.close(() => resolve()))
    }
  })

  it('delivers a rejected handler as a failed outcome without invoking it again', async () => {
    await withMethodTool(async ({ mcp, controls, calls, runs }) => {
      const pending = receiptOf(await sourcing(mcp, { sources: [{ id: 'tai-danae-bradley' }] }))

      runs[0]!.reject(new Error('extract stage exhausted its budget'))
      await tick()
      expect((await controls.awaitWake(wakeInput()))?.events).toMatchObject([
        {
          type: 'tool-outcome',
          receipt: pending.receipt,
          tool: 'literature_sourcing',
          ok: false,
          error: 'extract stage exhausted its budget',
        },
      ])
      expect(calls()).toBe(1)
    })
  })

  it('wakes a manager that waits on nothing but a receipted call as soon as its outcome lands', async () => {
    await withMethodTool(async ({ mcp, controls, runs }) => {
      receiptOf(await sourcing(mcp, { sources: [{ id: 'daniel-murfet' }] }))
      // No worker is live and no event is queued: only the running call is open. A long heartbeat
      // shows the outcome itself ends the wait.
      const wake = controls.awaitWake(wakeInput({ heartbeatMs: 500 }))
      await tick()
      runs[0]!.resolve({ charter: 'late' })
      const woken = await wake
      expect(woken).toMatchObject({
        reason: 'events',
        events: [{ type: 'tool-outcome', ok: true, value: { charter: 'late' } }],
      })
      expect(woken?.idleMs).toBeLessThan(400)
    })
  })
})

// A check can outlive submit_result’s HTTP request; its receipt must retain the verdict.
async function withSlowCheck<T>(
  body: (input: {
    mcp: Awaited<ReturnType<typeof serveCoordinationMcp>>
    controls: Awaited<ReturnType<typeof serveCoordinationMcpForManager>>['controls']
    checks: () => number
    verdicts: ReadonlyArray<ReturnType<typeof deferred<boolean | CheckVerdict>>>
  }) => Promise<T>,
  options: { maxConcurrentRequests?: number; feedback?: 'pass-only' } = {},
): Promise<T> {
  const { feedback = 'verbatim', ...transport } = options
  let checks = 0
  const verdicts: Array<ReturnType<typeof deferred<boolean | CheckVerdict>>> = []
  const { handle: mcp, controls } = await serveCoordinationMcpForManager({
    scope: {
      signal: new AbortController().signal,
      view: { root: 'mcp-fixture', nodes: [], inFlight: 0 },
      next: async () => null,
      nextResolved: async () => null,
    } as unknown as Scope<unknown>,
    blobs: new InMemoryResultBlobStore(),
    makeWorkerAgent: () => deliveringLeaf('unused', {}),
    perWorker: { maxIterations: 1, maxTokens: 1 },
    // 500 ms request timeout ⇒ a 250 ms fence, the same half the 30 s default gives 15 s. The
    // receipt leaves 250 ms before the transport's 504, room for a loaded CI runner.
    requestTimeoutMs: 500,
    ...transport,
    toolNames: ['submit_result'],
    deliverable: {
      describe: 'a verified product packet',
      feedback,
      check: () => {
        checks++
        const verdict = deferred<boolean | CheckVerdict>()
        verdicts.push(verdict)
        return verdict.promise
      },
    },
  })
  try {
    return await body({ mcp, controls, checks: () => checks, verdicts })
  } finally {
    for (const verdict of verdicts) verdict.resolve(false)
    await mcp.close()
  }
}

const submit = (mcp: Awaited<ReturnType<typeof serveCoordinationMcp>>, result: unknown) =>
  fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...mcp.headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'submit_result', arguments: { result } },
    }),
  })

const structured = async (response: Response) => {
  expect(response.status).toBe(200)
  const body = (await response.json()) as { result?: { structuredContent?: unknown } }
  return body.result?.structuredContent as Record<string, unknown>
}

describe('submit_result on the coordination MCP is single-flight and fenced', () => {
  it('answers with a receipt instead of 504 while the check runs, then delivers the verdict and its reason in the next wake', async () => {
    await withSlowCheck(async ({ mcp, controls, checks, verdicts }) => {
      const first = await structured(await submit(mcp, { status: 'complete', evidence: ['a'] }))
      expect(first).toMatchObject({
        running: true,
        tool: 'submit_result',
        receipt: expect.any(String),
      })
      expect(String(first.instruction)).toContain('Do not call it again')
      // The resubmission re-emits the packet with its keys in another order: it joins the check.
      const second = await structured(await submit(mcp, { evidence: ['a'], status: 'complete' }))
      expect(second).toMatchObject({ running: true, receipt: first.receipt })
      expect(checks()).toBe(1)

      verdicts[0]!.resolve({
        pass: false,
        items: { verify_product: 0, artifact_present: 1 },
        failures: ['FAIL verify_product testCommand: exited 1'],
      })
      await tick()
      const wake = await controls.awaitWake(wakeInput())
      expect(wake?.events).toMatchObject([
        {
          type: 'tool-outcome',
          receipt: first.receipt,
          tool: 'submit_result',
          ok: true,
          value: { accepted: false, stop: false },
        },
      ])
      expect(wake?.events[0]?.value).toMatchObject({
        checkRead: 1,
        reason: expect.stringContaining('1 of 2 checked items failed'),
      })
      expect(JSON.stringify(wake?.events[0]?.value)).toContain(
        'FAIL verify_product testCommand: exited 1',
      )
      expect(checks()).toBe(1)
      expect(mcp.submittedResult()).toBeUndefined()
    })
  })

  it('accepts a passing verdict delivered after the fence, and checks again once a verdict was returned', async () => {
    await withSlowCheck(async ({ mcp, controls, checks, verdicts }) => {
      for (let index = 0; index < 7; index++)
        controls.recordCheckRead({ source: 'turn-end', verdict: { pass: false } })
      expect(await structured(await submit(mcp, { n: 1 }))).toMatchObject({ running: true })
      const waiting = 'Release r4 passed. The operator decides when the run ends.'
      verdicts[0]!.resolve({ pass: false, failures: [waiting] })
      await tick()
      const refusal = (await controls.awaitWake(wakeInput()))?.events[0]?.value
      expect(refusal).toMatchObject({
        accepted: false,
        stop: false,
        checkRead: 8,
        reason: expect.stringContaining(waiting),
      })
      expect(refusal).toMatchObject({
        reason: expect.stringContaining(
          'Manager completion evaluation #8 (submissions and turn-end checks).',
        ),
      })
      expect(JSON.stringify(refusal)).not.toContain('outside check failed')
      // Identity ended with that verdict: the same packet after a repair is a fresh check.
      expect(await structured(await submit(mcp, { n: 1 }))).toMatchObject({ running: true })
      expect(checks()).toBe(2)
      verdicts[1]!.resolve(true)
      await tick()
      expect((await controls.awaitWake(wakeInput()))?.events).toMatchObject([
        {
          type: 'tool-outcome',
          ok: true,
          value: { accepted: true, retained: 'this-result', stop: true },
        },
      ])
      expect(mcp.submittedResult()).toMatchObject({ result: { n: 1 } })
    })
  })

  it('keeps a check that outlived its request charged against the concurrency bound until it settles', async () => {
    await withSlowCheck(
      async ({ mcp, controls, checks, verdicts }) => {
        expect(await structured(await submit(mcp, { n: 1 }))).toMatchObject({ running: true })
        // Answering with a receipt freed the request, not the work: the running check holds the one slot.
        expect((await submit(mcp, { n: 2 })).status).toBe(429)
        expect(checks()).toBe(1)
        verdicts[0]!.resolve({ pass: false, failures: ['FAIL private evidence'] })
        await tick()
        // Settled, it no longer holds the slot, and its verdict waits for the manager's next wake.
        expect(await structured(await submit(mcp, { n: 2 }))).toMatchObject({ running: true })
        expect(checks()).toBe(2)
        const hidden = (await controls.awaitWake(wakeInput()))?.events
        expect(hidden).toMatchObject([
          { type: 'tool-outcome', ok: true, value: { accepted: false, checkRead: 1 } },
        ])
        expect(JSON.stringify(hidden)).not.toContain('private evidence')
      },
      { maxConcurrentRequests: 1, feedback: 'pass-only' },
    )
  })
})

describe('the coordination HTTP boundary keeps its own deadline', () => {
  it('answers 504 and holds the slot until a still-executing action settles', async () => {
    // A coordination verb can still outrun the request deadline — a slow spawn preflight, an
    // analyst turn — so the transport keeps its own answer and its own accounting for that case.
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const audits: string[] = []
    const server = createServer(
      coordinationHttpHandler({
        options: {
          maxConcurrentRequests: 1,
          requestTimeoutMs: 50,
          onAudit: (event) => {
            audits.push(`${event.outcome}:${event.status}`)
          },
        },
        identity: { runId: 'run-a', actorId: 'actor-a' },
        authorize: () => undefined,
        toolNames: new Set(['slow_verb']),
        backgroundActions: () => 0,
        handle: async () => {
          entered()
          await blocked
          return { jsonrpc: '2.0' as const, id: 1, result: {} }
        },
      }),
    )
    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        resolve(typeof address === 'object' && address ? address.port : 0)
      })
    })
    const call = () =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'slow_verb', arguments: {} },
        }),
      })
    try {
      const timing = call()
      await started
      expect(await refusal(await timing)).toEqual({ status: 504, reason: 'action-timeout' })
      expect(await refusal(await call())).toEqual({ status: 429, reason: 'request-limit' })
      release()
      await tick()
      expect((await call()).status).toBe(200)
      expect(audits).toContain('completed-after-deadline:504')
    } finally {
      release()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('caller-owned long-lived coordination credentials', () => {
  it('revokes scope-bound credentials immediately when the scope is cancelled', async () => {
    const controller = new AbortController()
    await withBoundHttp(
      {},
      async (mcp) => {
        expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
        controller.abort('owner cancelled')
        expect((await postHttp(mcp, mcp.headers)).status).toBe(401)
      },
      controller.signal,
    )
  })

  it.each([false, true])(
    'keeps a live manager authenticated beyond three hours (signed=%s)',
    async (signed) => {
      await withBoundHttp(
        signed
          ? {
              authentication: {
                signingKeys: { activeKeyId: 'run', keys: { run: 'k'.repeat(48) } },
              },
              publicUrl: ({ port }) => `http://127.0.0.1:${port}/mcp`,
            }
          : {},
        async (mcp) => {
          const headers = mcp.headers
          const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 60 * 60 * 1_000)
          try {
            expect((await postHttp(mcp, headers)).status).toBe(200)
            expect((await postHttp(mcp)).status).toBe(401)
            mcp.rotateCredential()
            expect((await postHttp(mcp, headers)).status).toBe(401)
            expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
          } finally {
            clock.mockRestore()
          }
        },
      )
    },
  )

  it('honors a finite lifetime beyond one day and still enforces its exact expiry', async () => {
    const ttlMs = 30 * 24 * 60 * 60 * 1_000
    await withBoundHttp({ authentication: { ttlMs } }, async (mcp) => {
      const expires = mcp.credentialExpiresAt!
      const clock = vi.spyOn(Date, 'now').mockReturnValue(expires - 1)
      try {
        expect((await postHttp(mcp, mcp.headers)).status).toBe(200)
        clock.mockReturnValue(expires)
        expect((await postHttp(mcp, mcp.headers)).status).toBe(401)
      } finally {
        clock.mockRestore()
      }
    })
  })
})

describe('public coordination address lifetime', () => {
  it('releases its registered address on normal close while the manager remains live', async () => {
    const proxy = await publicProxy()
    let addressSignal: AbortSignal | undefined
    const blobs = new InMemoryResultBlobStore()
    const root: Agent<unknown, unknown> = {
      name: 'address-owner',
      async act(_task, scope) {
        const mcp = await serveCoordinationMcp({
          scope,
          blobs,
          makeWorkerAgent: () => deliveringLeaf('unused', {}),
          perWorker: { maxIterations: 1, maxTokens: 1000 },
          authentication: true,
          toolNames: [],
          publicUrl: (address) => {
            addressSignal = address.signal
            proxy.forwardTo(address.port)
            return `${proxy.url}/mcp`
          },
        })
        expect(addressSignal?.aborted).toBe(false)
        await mcp.close()
        expect(scope.signal.aborted).toBe(false)
        expect(addressSignal?.aborted).toBe(true)
        await mcp.close()
        return { closed: true }
      },
    }
    const result = await createSupervisor().run(
      root,
      {},
      {
        runId: 'address-close',
        budget: { maxIterations: 10, maxTokens: 10_000 },
        journal: new InMemorySpawnJournal(),
        blobs,
        executors: createExecutorRegistry(),
      },
    )
    if (!addressSignal) throw new Error(JSON.stringify(result))
    expect(addressSignal?.aborted).toBe(true)
  })

  it('releases a registered address when public endpoint setup fails', async () => {
    const blobs = new InMemoryResultBlobStore()
    let addressSignal: AbortSignal | undefined
    const root: Agent<unknown, unknown> = {
      name: 'invalid-address',
      async act(_task, scope) {
        await expect(
          serveCoordinationMcp({
            scope,
            blobs,
            makeWorkerAgent: () => deliveringLeaf('unused', {}),
            perWorker: { maxIterations: 1, maxTokens: 1000 },
            authentication: true,
            toolNames: [],
            publicUrl: (address) => {
              addressSignal = address.signal
              return 'http://remote.invalid/mcp'
            },
          }),
        ).rejects.toThrow('must use HTTPS')
        expect(scope.signal.aborted).toBe(false)
        expect(addressSignal?.aborted).toBe(true)
        return { refused: true }
      },
    }
    const result = await createSupervisor().run(
      root,
      {},
      {
        runId: 'address-setup',
        budget: { maxIterations: 10, maxTokens: 10_000 },
        journal: new InMemorySpawnJournal(),
        blobs,
        executors: createExecutorRegistry(),
      },
    )
    if (!addressSignal) throw new Error(JSON.stringify(result))
    expect(addressSignal?.aborted).toBe(true)
  })
})
