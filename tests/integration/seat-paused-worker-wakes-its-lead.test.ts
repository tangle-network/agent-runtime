/**
 * A lead waited two hours beside two workers whose model seat had closed until the next day, and
 * sent them 7 messages (agent-runtime#3215). Nothing told it: at most a heartbeat woke it, which
 * called them "waiting for a slot". It must hear at once that the seat is closed, read the same in
 * the reply to a message, and still be able to finish.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { supervise } from '../../src/runtime/supervise/supervise'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { testContinuation } from '../helpers/continuation'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

type Reply = Record<string, unknown>

it('wakes a lead whose worker cannot run before the run ends', { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'seat-paused-wake-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'seat-paused-wake'
  const context = createFileRunContext(join(directory, 'run'))
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrappers = new Map<string, (environment: AgentEnvironment) => AgentEnvironment>()
  const resumeAt = new Date(Date.now() + 3_600_000).toISOString()
  const seatCloses = Promise.withResolvers<void>()
  const turns: string[] = []
  const replies: Record<string, Reply> = {}
  const seat = { harness: 'claude-code', provider: 'anthropic', model: 'claude-opus-5-5' } as const
  const worker = testAgentProfile('worker', {
    harness: seat.harness,
    model: { provider: seat.provider, default: seat.model },
    seats: [{ ...seat, selector: { kind: 'all-eligible' } }],
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    capabilities: async () => ({
      ...(await base.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    async create(input) {
      const attachment = input.runtimeAttachments?.mcp?.['agent-runtime-coordination']
      if (attachment?.transport !== 'http') throw new Error('missing coordination attachment')
      const call = async (name: string, args: unknown): Promise<Reply> => {
        const response = await fetch(attachment.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${input.env?.AGENT_RUNTIME_COORDINATION_TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: name,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        })
        const body = await response.json()
        if (!response.ok || body.error || body.result?.isError)
          throw new Error(JSON.stringify(body))
        return JSON.parse(body.result.content[0].text)
      }
      const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
        ...environment,
        async dispatch(turn) {
          const session = await environment.dispatch!(turn)
          turns.push(JSON.stringify(turn))
          if (turns.length === 1) {
            replies.spawned = await call('spawn_worker', { profile: worker, task: 'Do a part.' })
            // After this turn has ended.
            setTimeout(seatCloses.resolve, 500)
          } else if (turns.length === 2) {
            const { workerId } = replies.spawned ?? {}
            replies.steered = await call('steer_agent', { workerId, instruction: 'Hurry up.' })
            replies.submitted = await call('submit_result', { result: { answer: 'ROOT' } })
          }
          return session
        },
      })
      const created = await base.create(input)
      wrappers.set(created.id, wrap)
      return wrap(created)
    },
    async get(id) {
      const environment = await base.get!(id)
      const wrap = wrappers.get(id)
      return environment && wrap ? wrap(environment) : environment
    },
  }
  const backend = { backend: 'provider' as const, provider }
  const result = await supervise(
    testAgentProfile('root', {
      harness: 'claude-code',
      tools: runtimeToolDeclarations('spawn_worker', 'steer_agent', 'submit_result'),
    }),
    'Hand out a part, then submit.',
    {
      runId,
      runDir: join(directory, 'run'),
      journal: context.journal,
      blobs: context.blobs,
      backend,
      driverBackend: backend,
      async selectSeat() {
        await seatCloses.promise
        return { resumeAt }
      },
      budget: { maxIterations: 20, maxTokens: 1_000, deadlineMs: 30_000 },
      perWorker: { maxIterations: 6, maxTokens: 100 },
      driverRetry: { enabled: false },
      retainedAtSettlement: 'release',
      teardownConfirmMs: 0,
      // No heartbeat wakes this lead: only the news can.
      wake: { heartbeatMs: 600_000, deadlineWarningMs: 0, debounceMs: 20 },
      deliverable: { check: (value) => (value as { answer?: unknown })?.answer === 'ROOT' },
      resolveDeliverable: () => null,
      continuation: testContinuation(),
      coordination: {
        authentication: {
          signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
        },
        publicUrl: (address) => `http://127.0.0.1:${address.port}/manager`,
      },
    },
  )

  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: { answer: 'ROOT' } })
  expect(turns).toHaveLength(2)
  expect(turns[1]).toContain('waiting-for-seat')
  expect(turns[1]).toContain(
    `waiting for its model seat until ${resumeAt}, too late to run in this run`,
  )
  expect(turns[1]).not.toContain('waiting for a slot')
  expect(replies.steered).toMatchObject({
    gate: 'seat',
    resumeAt,
    willRunInThisRun: false,
    waitNote: expect.stringContaining('will not run in this run'),
  })
  expect(replies.submitted).toMatchObject({ accepted: true })
})
