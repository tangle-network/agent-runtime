/**
 * A lead with two seats runs out of the first and moves to the second. Its workers must start on
 * the seat it uses now, not on the one that just ran out, and a key it used before the move must
 * still find the worker it named.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import { testContinuation } from '../helpers/continuation'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

type Reply = Record<string, unknown>

it('starts a worker on the seat its lead moved to, and keeps a key used before the move', {
  timeout: 90_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'children-take-seat-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const context = createFileRunContext(join(directory, 'run'))
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrappers = new Map<string, (environment: AgentEnvironment) => AgentEnvironment>()
  /** The profile each environment was created for, by agent name. */
  const created: Record<string, AgentProfile[]> = {}
  /** The lead's turns, by execution. */
  const leadTurns: Array<string | undefined> = []
  const replies: Record<string, Reply> = {}

  const provider: AgentEnvironmentProvider = {
    ...base,
    capabilities: async () => ({
      ...(await base.capabilities()),
      create: { runtimeAttachments: { mcp: true }, workspaceCheckpoint: true },
    }),
    async create(input) {
      if (typeof input.profile === 'string') throw new Error('expected a whole profile')
      const name = input.profile.name ?? ''
      const profiles = created[name] ?? []
      created[name] = profiles
      profiles.push(input.profile)
      const call = async (tool: string, args: unknown): Promise<Reply> => {
        const attachment = input.runtimeAttachments?.mcp?.['agent-runtime-coordination']
        if (attachment?.transport !== 'http') throw new Error('missing coordination attachment')
        const response = await fetch(attachment.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${input.env?.AGENT_RUNTIME_COORDINATION_TOKEN}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: tool,
            method: 'tools/call',
            params: { name: tool, arguments: args },
          }),
        })
        const body = await response.json()
        if (!response.ok || body.error || body.result?.isError)
          throw new Error(JSON.stringify(body))
        return JSON.parse(body.result.content[0].text)
      }
      // Names its work and nothing about execution.
      const spawn = (worker: string) =>
        call('spawn_worker', {
          profile: { name: worker, prompt: { instructions: [`You are the ${worker} worker.`] } },
          task: `Do the ${worker} part.`,
          key: worker,
        })
      /** The same spawn again, until its key answers with the worker's result. */
      const resultOf = async (worker: string): Promise<Reply> => {
        let reply: Reply = {}
        await expect
          .poll(
            async () => {
              reply = await spawn(worker)
              return reply.resumed ?? reply.error
            },
            { timeout: 20_000 },
          )
          .toBe('completed')
        return reply
      }
      const leadTurn = async () => {
        if (leadTurns.length === 1) {
          replies.early = await spawn('early')
          await resultOf('early')
        } else if (leadTurns.length === 2) {
          replies.earlyAgain = await resultOf('early')
          replies.late = await spawn('late')
        } else {
          // Refused while news of a worker still waits for the lead; its next turn asks again.
          await call('submit_result', { result: { answer: 'ROOT' } })
        }
      }
      const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
        ...environment,
        workspaceBranching: {
          checkpoint: async (request) => ({
            status: 'created' as const,
            idempotencyKey: request.idempotencyKey,
            requestDigest: request.requestDigest,
            checkpoint: {
              checkpointId: `checkpoint-${environment.id}`,
              provider: environment.provider,
              source: request.source,
              idempotencyKey: request.idempotencyKey,
              requestDigest: request.requestDigest,
              createdAt: new Date().toISOString(),
            },
          }),
          deleteCheckpoint: async (request) => ({ ...request, status: 'deleted' as const }),
          lookupCheckpoint: async () => {
            throw new Error('not used')
          },
          fork: async () => {
            throw new Error('not used')
          },
          lookupFork: async () => {
            throw new Error('not used')
          },
          destroyFork: async () => {
            throw new Error('not used')
          },
        },
        async dispatch(turn) {
          const session = await environment.dispatch!(turn)
          if (name === 'lead' && !leadTurns.includes(turn.executionId)) {
            leadTurns.push(turn.executionId)
            await leadTurn()
          }
          return session
        },
        session: (id, options) => {
          const session = environment.session!(id, options)
          const executionId = options?.controlRef?.executionId
          return {
            ...session,
            result: async () => ({
              ...(await session.result()),
              usage: { inputTokens: 3, outputTokens: 2 },
              ...(name === 'lead' && executionId === leadTurns[0]
                ? { success: false, error: "You've hit your weekly limit" }
                : {}),
            }),
          }
        },
      })
      const environment = await base.create(input)
      wrappers.set(environment.id, wrap)
      return wrap(environment)
    },
    async get(id) {
      const environment = await base.get!(id)
      const wrap = wrappers.get(id)
      return environment && wrap ? wrap(environment) : environment
    },
  }
  const backend = { backend: 'provider' as const, provider }

  const result = await supervise(
    testAgentProfile('lead', {
      harness: 'claude-code',
      model: {
        provider: 'anthropic',
        default: 'claude-opus-5-5',
        metadata: { credentialSource: 'subscription' },
      },
      seats: [
        {
          harness: 'claude-code',
          provider: 'anthropic',
          model: 'claude-opus-5-5',
          selector: { kind: 'all-eligible' },
        },
        {
          harness: 'codex',
          provider: 'openai',
          model: 'gpt-6-sol',
          selector: { kind: 'all-eligible' },
          credentialSource: 'managed',
        },
      ],
      tools: runtimeToolDeclarations('spawn_worker', 'submit_result'),
    }),
    'Hand out two parts, then submit.',
    {
      runId: 'children-take-seat',
      runDir: join(directory, 'run'),
      journal: context.journal,
      blobs: context.blobs,
      backend,
      driverBackend: backend,
      selectSeat: async ({ stageIndex, excludedSeatIds }) =>
        excludedSeatIds.length > 0
          ? { resumeAt: new Date(Date.now() + 3_600_000).toISOString() }
          : { seat: stageIndex === 0 ? 'claude-seat' : 'codex-seat', backend },
      budget: { maxIterations: 40, maxTokens: 10_000, deadlineMs: 80_000 },
      perWorker: { maxIterations: 4, maxTokens: 100 },
      inheritSpawnRights: false,
      driverRetry: {
        transientOutageMs: 0,
        initialBackoffMs: 0,
        maxBackoffMs: 0,
        unavailablePauseMs: 1,
        maxUnavailablePauseMs: 1,
      },
      retainedAtSettlement: 'release',
      teardownConfirmMs: 0,
      wake: { deadlineWarningMs: 0 },
      deliverable: { check: (value) => (value as { answer?: unknown })?.answer === 'ROOT' },
      // The two workers only report; the run's own check reads the lead's submission.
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
  // The lead itself ran on both seats.
  expect([...new Set(created.lead?.map(({ harness }) => harness))]).toEqual([
    'claude-code',
    'codex',
  ])
  expect(replies.early?.inherited).toMatchObject({
    harness: 'claude-code',
    'model.provider': 'anthropic',
    'model.default': 'claude-opus-5-5',
    'model.metadata.credentialSource': 'subscription',
  })
  expect(replies.late?.inherited).toMatchObject({
    harness: 'codex',
    'model.provider': 'openai',
    'model.default': 'gpt-6-sol',
    'model.metadata.credentialSource': 'managed',
  })
  expect(created.late).toHaveLength(1)
  expect(created.late?.[0]).toMatchObject({
    harness: 'codex',
    model: {
      provider: 'openai',
      default: 'gpt-6-sol',
      metadata: { credentialSource: 'managed' },
    },
  })
  // The key keeps the stage of its first spawn: same worker, no second environment.
  expect(replies.earlyAgain).toMatchObject({
    workerId: replies.early?.workerId,
    resumed: 'completed',
  })
  expect(created.early).toHaveLength(1)
})
