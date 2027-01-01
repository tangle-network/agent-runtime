/**
 * What a worker takes from the lead that starts it: the seat the lead runs on now, and who pays when
 * the worker runs on the lead's own provider. And what a key keeps: the worker it named first, also
 * when the lead has moved since, or an earlier Runtime recorded that worker without a payer. A
 * finished worker that is called back keeps its computer and its profile in the same way.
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
import type { SelectSeat } from '../../src/runtime/supervise/seat-chain'
import { supervise } from '../../src/runtime/supervise/supervise'
import { testContinuation } from '../helpers/continuation'
import { coordinationProxy } from '../helpers/coordination-proxy'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { sleepingComputers } from '../helpers/sleeping-computers'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

type Reply = Record<string, unknown>

/** What the lead does in one turn. */
interface LeadTools {
  readonly call: (tool: string, args: unknown) => Promise<Reply>
  /** Names the worker and its work, and nothing about execution. */
  readonly spawn: (worker: string) => Promise<Reply>
  /** The same spawn again, until its key answers with the worker's result. */
  readonly resultOf: (worker: string) => Promise<Reply>
  /** Refused while news of a worker still waits for the lead; its next turn asks again. */
  readonly submit: () => Promise<Reply>
}

const runId = 'children-take-seat'

const claudeSeat = {
  harness: 'claude-code' as const,
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  selector: { kind: 'all-eligible' as const },
}
const codexSeat = {
  harness: 'codex' as const,
  provider: 'openai',
  model: 'gpt-6-sol',
  selector: { kind: 'all-eligible' as const },
  credentialSource: 'managed' as const,
}

/** A lead on a Claude subscription that Runtime drives on a retained provider. */
async function subscriptionLead(seats?: AgentProfile['seats']) {
  const directory = await mkdtemp(join(tmpdir(), 'children-take-seat-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const proxy = await coordinationProxy()
  onTestFinished(() => proxy.close())
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrappers = new Map<string, (environment: AgentEnvironment) => AgentEnvironment>()
  /** The profile each environment was created for, by agent name. */
  const created: Record<string, AgentProfile[]> = {}
  /** The lead's turns, by execution, over every run of this fixture. */
  const leadTurns: Array<string | undefined> = []
  let leadTurn: (turn: number, tools: LeadTools) => Promise<unknown> = async () => undefined
  let limitedTurn: number | undefined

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
      const spawn = (worker: string) =>
        call('spawn_worker', {
          profile: { name: worker, prompt: { instructions: [`You are the ${worker} worker.`] } },
          task: `Do the ${worker} part.`,
          key: worker,
        })
      const tools: LeadTools = {
        call,
        spawn,
        resultOf: async (worker) => {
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
        },
        submit: () => call('submit_result', { result: { answer: 'ROOT' } }),
      }
      const unused = async () => {
        throw new Error('not used')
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
          lookupCheckpoint: unused,
          fork: unused,
          lookupFork: unused,
          destroyFork: unused,
        },
        async dispatch(turn) {
          const session = await environment.dispatch!(turn)
          if (name === 'lead' && !leadTurns.includes(turn.executionId)) {
            leadTurns.push(turn.executionId)
            await leadTurn(leadTurns.length, tools)
          }
          return session
        },
        session: (id, options) => {
          const session = environment.session!(id, options)
          const turn = leadTurns.indexOf(options?.controlRef?.executionId) + 1
          return {
            ...session,
            result: async () => ({
              ...(await session.result()),
              usage: { inputTokens: 3, outputTokens: 2 },
              ...(name === 'lead' && turn === limitedTurn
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
  const leadBackend = { backend: 'provider' as const, provider }

  const selectSeat: SelectSeat = async ({ stageIndex, excludedSeatIds }) =>
    excludedSeatIds.length > 0
      ? { resumeAt: new Date(Date.now() + 3_600_000).toISOString() }
      : { seat: stageIndex === 0 ? 'claude-seat' : 'codex-seat', backend: leadBackend }

  /** One process of the run. A second call resumes what the first one left in the run directory. */
  const run = (script: {
    readonly turn: (turn: number, tools: LeadTools) => Promise<unknown>
    /** The lead's turn that ends on its weekly limit, counted from 1. */
    readonly limitedTurn?: number
    /** Where the workers run. Default: the lead's own provider. */
    readonly workers?: AgentEnvironmentProvider
    /** The process dies before the lead's second turn. */
    readonly diesAfterFirstTurn?: boolean
  }) => {
    leadTurn = script.turn
    limitedTurn = script.limitedTurn
    const context = createFileRunContext(join(directory, 'run'))
    let inputs = 0
    return supervise(
      testAgentProfile('lead', {
        harness: 'claude-code',
        model: {
          provider: 'anthropic',
          default: 'claude-opus-5-5',
          metadata: { credentialSource: 'subscription' },
        },
        ...(seats === undefined ? {} : { seats }),
        tools: runtimeToolDeclarations('spawn_worker', 'submit_result'),
      }),
      'Hand out the parts, then submit.',
      {
        runId,
        runDir: join(directory, 'run'),
        journal: {
          beginTree: context.journal.beginTree.bind(context.journal),
          loadTree: context.journal.loadTree.bind(context.journal),
          async appendEvent(root, event) {
            if (
              script.diesAfterFirstTurn &&
              event.kind === 'execution-input' &&
              event.id === runId &&
              ++inputs === 2
            )
              throw new Error('supervisor process died')
            await context.journal.appendEvent(root, event)
          },
        },
        blobs: context.blobs,
        backend: { backend: 'provider', provider: script.workers ?? provider },
        driverBackend: leadBackend,
        ...(seats === undefined ? {} : { selectSeat }),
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
        // The workers only report; the run's own check reads the lead's submission.
        resolveDeliverable: () => null,
        continuation: testContinuation(),
        coordination: {
          authentication: {
            signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
          },
          publicUrl: (address) => {
            proxy.forwardTo(address.port)
            return `${proxy.url}/manager`
          },
        },
      },
    )
  }
  return { run, created, provider }
}

it('starts a worker on the seat its lead moved to, and keeps a key used before the move', {
  timeout: 90_000,
}, async () => {
  const lead = await subscriptionLead([claudeSeat, codexSeat])
  const replies: Record<string, Reply> = {}
  const result = await lead.run({
    limitedTurn: 1,
    turn: async (turn, { spawn, resultOf, submit }) => {
      if (turn === 1) {
        replies.early = await spawn('early')
        await resultOf('early')
      } else if (turn === 2) {
        replies.earlyAgain = await resultOf('early')
        replies.late = await spawn('late')
      } else await submit()
    },
  })

  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: { answer: 'ROOT' } })
  const { created } = lead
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
  expect(replies.early).not.toHaveProperty('payerNote')
  expect(created.early?.[0]?.model?.metadata).toEqual({ credentialSource: 'subscription' })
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

it('goes on in the computer of a worker that the lead started before it moved', {
  timeout: 90_000,
}, async () => {
  const lead = await subscriptionLead([claudeSeat, codexSeat])
  const directory = await mkdtemp(join(tmpdir(), 'children-take-seat-computers-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { service, provider } = sleepingComputers(directory)
  const writer = { name: 'writer', prompt: { instructions: ['You are the writer.'] } }
  let first: Reply = {}
  let back: Reply = {}
  const result = await lead.run({
    limitedTurn: 2,
    workers: provider,
    turn: async (turn, { call, submit }) => {
      if (turn === 1) {
        first = await call('spawn_worker', { profile: writer, task: 'Write it.' })
        await expect
          .poll(() => Object.values(service.computers()).map(({ state }) => state), {
            timeout: 20_000,
          })
          .toEqual(['asleep'])
      } else if (turn === 3) {
        const again = { profile: writer, task: 'Shorten it.', continuity: 'resume' }
        back = await call('spawn_worker', again)
      } else if (turn > 3) await submit()
    },
  })

  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: { answer: 'ROOT' } })
  // The lead itself had moved.
  expect([...new Set(lead.created.lead?.map(({ harness }) => harness))]).toEqual([
    'claude-code',
    'codex',
  ])
  expect(first.inherited).toMatchObject({ harness: 'claude-code' })
  expect(back).toMatchObject({ resumed: 'continued', priorWorkerId: first.workerId })
  expect(back.inherited).toEqual(first.inherited)
  expect(first).not.toHaveProperty('seatNote')
  expect(back.seatNote).toContain('which may name an earlier seat')
  const turns = service.turns()
  expect(turns.map(({ prompt }) => prompt)).toEqual([
    expect.stringContaining('Write it.'),
    expect.stringContaining('Shorten it.'),
  ])
  expect(new Set(turns.map(({ environmentId }) => environmentId)).size).toBe(1)
})

it('finds the result of a keyed worker that an earlier Runtime recorded without a payer', {
  timeout: 90_000,
}, async () => {
  const lead = await subscriptionLead()
  let first: Reply = {}
  let again: Reply = {}
  // Runtime 17.0.2 copied everything but the payer. Workers on another provider object get exactly
  // that profile today, so this run leaves the journal the earlier one left.
  await expect(
    lead.run({
      diesAfterFirstTurn: true,
      workers: { ...lead.provider },
      turn: async (_turn, { spawn, resultOf }) => {
        first = await spawn('early')
        await resultOf('early')
      },
    }),
  ).rejects.toThrow('supervisor process died')
  expect(lead.created.early).toHaveLength(1)
  expect(lead.created.early?.[0]).toMatchObject({
    harness: 'claude-code',
    model: { provider: 'anthropic', default: 'claude-opus-5-5' },
  })
  expect(lead.created.early?.[0]?.model).not.toHaveProperty('metadata')

  const result = await lead.run({
    turn: async (_turn, { resultOf, submit }) => {
      if (again.workerId === undefined) again = await resultOf('early')
      await submit()
    },
  })

  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: { answer: 'ROOT' } })
  expect(first.workerId).toEqual(expect.any(String))
  expect(again).toMatchObject({ workerId: first.workerId, resumed: 'completed' })
  // The paid work was not done again.
  expect(lead.created.early).toHaveLength(1)
})

it('runs a worker on a provider without the lead subscription, and says who pays', {
  timeout: 90_000,
}, async () => {
  const lead = await subscriptionLead([claudeSeat])
  let reply: Reply = {}
  const result = await lead.run({
    // agent-provider-tangle refuses a subscription profile at create when it holds no credentials.
    workers: {
      ...lead.provider,
      create: async (input) => {
        const profile = typeof input.profile === 'string' ? undefined : input.profile
        if (profile?.model?.metadata?.credentialSource === 'subscription')
          throw new Error(
            'Tangle subscription profile requires configured modelCredentials before creation',
          )
        return lead.provider.create(input)
      },
    },
    turn: async (turn, { spawn, resultOf, submit }) => {
      if (turn === 1) {
        reply = await spawn('elsewhere')
        await resultOf('elsewhere')
      } else await submit()
    },
  })

  expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: { answer: 'ROOT' } })
  expect(reply.inherited).toEqual({
    harness: 'claude-code',
    'model.provider': 'anthropic',
    'model.default': 'claude-opus-5-5',
  })
  expect(reply.payerNote).toContain('"subscription"')
  expect(lead.created.elsewhere).toHaveLength(1)
  expect(lead.created.elsewhere?.[0]?.model).not.toHaveProperty('metadata')
})
