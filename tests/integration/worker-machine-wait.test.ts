/**
 * On 2026-12-24 a provider without room refused 22 workers a machine for up to 54 minutes, while
 * `observe_agent` called them running and `steer_agent` said its messages were delivered. A lead
 * must read the wait, keep its message for the worker, and hear once when the worker starts.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { testContinuation } from '../helpers/continuation'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

type Reply = Record<string, unknown>

it('tells a lead its worker waits for a machine, holds its message and says when the worker starts', {
  timeout: 90_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worker-machine-wait-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'worker-machine-wait'
  const instruction = 'use the smaller mesh'
  const context = createFileRunContext(join(directory, 'run'))
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrappers = new Map<string, (environment: AgentEnvironment) => AgentEnvironment>()
  const turns: Record<string, string[]> = { root: [], worker: [] }
  let refused = 0
  let roomForWorker = false
  let observed: Reply = {}
  let steered: Reply = {}
  const worker = testAgentProfile('worker', {
    harness: 'claude-code',
    tools: runtimeToolDeclarations('submit_result'),
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    capabilities: async () => ({
      ...(await base.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    async create(input) {
      const role = typeof input.profile === 'string' ? input.profile : (input.profile.name ?? '')
      if (role === 'worker' && !roomForWorker) {
        refused += 1
        throw Object.assign(new Error('No host has room for this sandbox now.: customer_floor'), {
          code: 'capacity_exhausted',
          status: 503,
        })
      }
      const created = await base.create(input)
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
      const rootTurn = async (turn: string) => {
        if (turns.root?.length === 1) {
          const { workerId } = await call('spawn_worker', {
            profile: worker,
            task: 'Do what your lead says, then report.',
          })
          await expect
            .poll(
              async () => {
                observed = await call('observe_agent', { workerId })
                return (observed.waitingForMachine as { refusals?: number } | undefined)?.refusals
              },
              { timeout: 20_000 },
            )
            .toBeGreaterThanOrEqual(2)
          steered = await call('steer_agent', { workerId, instruction })
          roomForWorker = true
        } else if (turn.includes(`\\"settled\\":\\"${runId}:s0\\"`)) {
          await call('submit_result', { result: { answer: 'ROOT' } })
        }
      }
      const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
        ...environment,
        async dispatch(turn) {
          const result = await environment.dispatch!(turn)
          const text = JSON.stringify(turn)
          turns[role]?.push(text)
          if (role === 'root') await rootTurn(text)
          else if (text.includes(instruction))
            await call('submit_result', { result: { answer: 'WORKER' } })
          return result
        },
      })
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
  const { result } = await supervisePursuit(
    testAgentProfile('root', {
      harness: 'claude-code',
      tools: runtimeToolDeclarations(
        'spawn_worker',
        'observe_agent',
        'steer_agent',
        'submit_result',
      ),
    }),
    'Spawn one worker, tell it what to use, then submit.',
    {
      pursuitId: runId,
      runId,
      runDir: join(directory, 'run'),
      journal: context.journal,
      blobs: context.blobs,
      backend,
      driverBackend: backend,
      budget: { maxIterations: 20, maxTokens: 1_000, deadlineMs: 80_000 },
      perWorker: { maxIterations: 6, maxTokens: 100 },
      driverRetry: { enabled: false },
      retainedAtSettlement: 'release',
      teardownConfirmMs: 0,
      wake: { heartbeatMs: 60_000, deadlineWarningMs: 0, debounceMs: 20 },
      deliverable: { check: (out) => typeof (out as { answer?: string })?.answer === 'string' },
      continuation: testContinuation(),
      coordination: {
        authentication: {
          signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
        },
        publicUrl: (address) => `http://127.0.0.1:${address.port}/manager`,
      },
    },
  )

  expect(observed).toMatchObject({
    status: 'acquiring',
    waitingForMachine: {
      since: expect.any(String),
      reason: expect.stringContaining('customer_floor'),
      nextAttemptAt: expect.any(String),
    },
    waitNote: expect.stringContaining('has no machine'),
    progress: { steerable: false, stalled: false },
  })
  expect(steered).toMatchObject({ delivered: false, held: true })
  expect(observed.waitingForMachine).not.toHaveProperty('waitDeadlineAt')
  expect(turns.root?.some((turn) => turn.includes('spawn one with smaller `resources`'))).toBe(true)
  expect(refused).toBeGreaterThanOrEqual(2)
  const heard = (state: string) =>
    turns.root?.filter((turn) => turn.includes(`\\"state\\":\\"${state}\\"`)).length
  expect(heard('waiting-for-machine')).toBe(1)
  expect(heard('started')).toBe(1)
  expect(turns.root?.some((turn) => turn.includes('It received the message held for it'))).toBe(
    true,
  )
  expect(turns.worker?.filter((turn) => turn.includes(instruction))).toHaveLength(1)
  expect(result).toMatchObject({ kind: 'winner', out: { answer: 'ROOT' } })
})
