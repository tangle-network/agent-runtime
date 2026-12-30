/**
 * `createExecutor({ backend: 'provider' })` — the composition an
 * `AgentEnvironmentProvider` is consumed through, and the per-turn channel that
 * makes it usable for a subscription seat.
 *
 * The provider fixtures here stand in for `createTangleProvider` from
 * `@tangle-network/agent-provider-tangle`. Runtime does not depend on that package, and must not:
 * the seam accepts the `AgentEnvironmentProvider` contract, so any provider that satisfies the
 * contract composes the same way.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentCapabilities,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
  AgentTurnInput,
  CreateAgentEnvironmentInput,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, describe, expect, it } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createExecutor } from '../../src/runtime/supervise/runtime'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type {
  Agent,
  AgentSpec,
  ExecutorContext,
  ExecutorResult,
  SpawnEvent,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import { testAgentProfile } from './test-agent-profile'

function ctx(): ExecutorContext {
  return { signal: new AbortController().signal, seams: {} }
}

/** A caller-owned session credential: the exact shape a subscription seat travels in. */
const seatBackend = {
  model: {
    authMode: 'oauth',
    authFiles: [{ path: '.codex/auth.json', content: '{"tokens":{"access_token":"seat"}}' }],
  },
} as const
const seatCredential = { backend: seatBackend }

function terminalEvents(text: string): AgentEnvironmentEvent[] {
  return [
    { type: 'text', data: { text } },
    { type: 'done', data: { outcome: { type: 'completed' } } },
  ] as AgentEnvironmentEvent[]
}

interface RecordingProvider {
  provider: AgentEnvironmentProvider
  creates: CreateAgentEnvironmentInput[]
  turns: AgentTurnInput[]
  /** Ordered log of what the environment did, so a test can prove score-before-destroy. */
  lifecycle: string[]
}

/** The smallest provider the non-steering executor path needs: create, stream, destroy. */
function recordingProvider(text = 'provider answer'): RecordingProvider {
  const creates: CreateAgentEnvironmentInput[] = []
  const turns: AgentTurnInput[] = []
  const lifecycle: string[] = []
  const provider: AgentEnvironmentProvider = {
    name: 'fixture-provider',
    capabilities: () => ({}) as AgentEnvironmentCapabilities,
    async create(input: CreateAgentEnvironmentInput): Promise<AgentEnvironment> {
      creates.push(input)
      return {
        id: 'env-1',
        provider: 'fixture-provider',
        status: async () => 'running',
        destroy: async () => {
          lifecycle.push('destroy')
        },
        exec: async (command: string) => {
          lifecycle.push(`exec:${command}`)
          return { exitCode: 0, stdout: text, stderr: '' }
        },
        async *stream(turn: AgentTurnInput): AsyncGenerator<AgentEnvironmentEvent> {
          turns.push(turn)
          for (const event of terminalEvents(text)) yield event
        },
      } as unknown as AgentEnvironment
    },
  }
  return { provider, creates, turns, lifecycle }
}

async function settle(
  spec: AgentSpec,
  factory: ReturnType<typeof createExecutor>,
): Promise<ExecutorResult<unknown>> {
  const executor = factory(spec, ctx())
  for await (const _event of executor.execute(
    'write the answer',
    new AbortController().signal,
  ) as AsyncIterable<UsageEvent>) {
    // Drain: the provider stream runs inside the iteration, and the artifact is
    // only readable once it has drained.
  }
  return executor.resultArtifact()
}

const providerProfile: AgentProfile = testAgentProfile('provider-worker', { harness: 'codex' })
const spec: AgentSpec = { profile: providerProfile, harness: null }

describe("createExecutor({ backend: 'provider' })", () => {
  it('refuses native capture on steering instead of silently dropping its exact binding', () => {
    const { provider, creates } = recordingProvider()
    // The configuration is refused before any factory exists, so no steering executor can drop it.
    expect(() =>
      createExecutor({
        backend: 'provider',
        provider,
        steering: {},
        harnessTranscript: async () => ({ status: 'unavailable', reason: 'capture-failed' }),
      }),
    ).toThrow(/^createExecutor\(provider\): native capture is not supported with steering$/)
    expect(creates).toHaveLength(0)
  })

  it('runs one AgentProfile through the provider contract and settles its artifact', async () => {
    const { provider, creates, turns } = recordingProvider('ANSWER=42')

    const artifact = await settle(spec, createExecutor({ backend: 'provider', provider }))

    expect(creates).toHaveLength(1)
    expect(creates[0]?.profile).toMatchObject({ name: 'provider-worker', harness: 'codex' })
    expect(turns).toHaveLength(1)
    expect(turns[0]?.prompt).toBe('write the answer')
    expect(artifact.out).toMatchObject({ content: 'ANSWER=42' })
    expect(artifact.spent.iterations).toBe(1)
    // No provider event carries a billing receipt, so the dollar channel stays unproven.
    expect(artifact.spent.usdKnown).toBe(false)
  })

  it('forwards the declared prompt options into every streamed turn', async () => {
    const { provider, turns } = recordingProvider()

    await settle(
      spec,
      createExecutor({
        backend: 'provider',
        provider,
        promptOptions: { backend: seatBackend, timeoutMs: 90_000 },
      }),
    )

    expect(turns[0]?.providerOptions).toEqual(seatCredential)
    expect(turns[0]?.timeoutMs).toBe(90_000)
    // The runtime still owns the turn's abort channel.
    expect(turns[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  it('keeps the declared credential when taskToTurn sets its own provider options', async () => {
    const { provider, turns } = recordingProvider()

    await settle(
      spec,
      createExecutor({
        backend: 'provider',
        provider,
        promptOptions: { backend: seatBackend },
        taskToTurn: (task) => ({
          prompt: String(task),
          providerOptions: { messages: [{ role: 'user', content: String(task) }] },
        }),
      }),
    )

    expect(turns[0]?.providerOptions?.backend).toEqual(seatCredential.backend)
    expect(turns[0]?.providerOptions?.messages).toHaveLength(1)
  })

  it('refuses a turn-level model rather than recording one the provider did not run', async () => {
    const { provider } = recordingProvider()

    await expect(
      settle(
        spec,
        createExecutor({
          backend: 'provider',
          provider,
          promptOptions: { model: 'some-other-model' } as never,
        }),
      ),
    ).rejects.toThrow(/promptOptions.model is refused/)
  })

  it('scores the worker against the LIVE environment, before it is destroyed', async () => {
    const { provider, lifecycle } = recordingProvider('ANSWER=42')
    const seen: string[] = []

    const artifact = await settle(
      spec,
      createExecutor({
        backend: 'provider',
        provider,
        validator: {
          async validate(out, validationCtx) {
            expect(validationCtx.node).toBeUndefined()
            // The environment is still alive here: the check runs a command inside the box it
            // is scoring, which no post-teardown hook can do.
            const proof = await validationCtx.box?.exec('cat answer.txt')
            seen.push(out.content)
            return { valid: proof?.stdout.includes('ANSWER=42') === true, score: 1 }
          },
        },
      }),
    )

    expect(seen).toEqual(['ANSWER=42'])
    expect(artifact.verdict).toEqual({ valid: true, score: 1 })
    // Ordering is the contract: the score reads the environment, then teardown releases it.
    expect(lifecycle).toEqual(['exec:cat answer.txt', 'destroy'])
  })

  it('detaches and freezes the validator node before execution begins', async () => {
    const { provider } = recordingProvider()
    const node = {
      rootId: 'root',
      parentId: 'root',
      nodeId: 'root:s0',
      depth: 1,
      attemptId: 'root:s0:attempt:1',
      identity: { correlation: { project: 'original' } },
    }
    const executor = createExecutor({
      backend: 'provider',
      provider,
      validator: {
        async validate(_out, validationCtx) {
          expect(validationCtx.node).not.toBe(node)
          expect(validationCtx.node?.depth).toBe(1)
          expect(validationCtx.node?.identity?.correlation?.project).toBe('original')
          expect(Object.isFrozen(validationCtx.node)).toBe(true)
          expect(Object.isFrozen(validationCtx.node?.identity?.correlation)).toBe(true)
          expect(() => Object.assign(validationCtx.node ?? {}, { depth: 0 })).toThrow()
          return { valid: true, score: 1 }
        },
      },
    })(spec, { ...ctx(), node })
    node.depth = 9
    node.identity.correlation.project = 'changed'

    for await (const _event of executor.execute('work', new AbortController().signal)) {
      // Drain before reading the checked artifact.
    }

    expect((await executor.resultArtifact()).verdict).toEqual({ valid: true, score: 1 })
    expect(node.depth).toBe(9)
  })

  it('carries the declared prompt options through the steerable session', async () => {
    const turns: AgentTurnInput[] = []
    const provider: AgentEnvironmentProvider = {
      name: 'steerable-fixture',
      capabilities: () =>
        ({
          streaming: { live: true },
          sessions: { continue: true },
        }) as AgentEnvironmentCapabilities,
      async create(): Promise<AgentEnvironment> {
        return {
          id: 'env-steer',
          provider: 'steerable-fixture',
          status: async () => 'running',
          destroy: async () => {},
          session: (id: string) => ({
            id,
            status: async () => 'running',
            events: async function* () {},
            result: async () => ({ text: '', success: true }),
            prompt: async () => ({ text: '', success: true }),
            cancel: async () => ({ cancelled: true }),
          }),
          async *stream(turn: AgentTurnInput): AsyncGenerator<AgentEnvironmentEvent> {
            turns.push(turn)
            for (const event of terminalEvents('steered answer')) yield event
          },
        } as unknown as AgentEnvironment
      },
    }

    const steerSpec: AgentSpec = {
      profile: testAgentProfile('steerable-provider-worker', { harness: 'codex' }),
      harness: null,
    }
    const factory = createExecutor({
      backend: 'provider',
      provider,
      steering: {},
      promptOptions: { backend: seatBackend },
    })
    const executor = factory(steerSpec, ctx())
    for await (const _event of executor.execute(
      'write the answer',
      new AbortController().signal,
    ) as AsyncIterable<UsageEvent>) {
      // Drain the steerable session's turn.
    }

    // The steerable session speaks the Sandbox prompt vocabulary; the adapter raises the
    // credential back onto the provider turn, so the box the provider owns still receives it.
    expect(turns).not.toHaveLength(0)
    expect(turns[0]?.providerOptions?.backend).toEqual(seatCredential.backend)
  })
})

/**
 * The provider evidence a metered turn journals. On Discovery run magnetar-rust-sandbox-20261031b
 * (Runtime 3.0.5) every codex worker's `metered` event read
 * `providerModel: { status: 'unknown', attempts: [{ observations: [] }], reason: 'provider-model-missing' }`
 * while the same stream's `execution.started` and `done` both carried
 * `effectiveBackend: { model: 'gpt-6.1-sol', source: 'profile' }`: the provider path read the
 * served identity for `servedBackend` and never recorded it as the attempt's observation.
 */
describe('provider evidence on the spawn journal', () => {
  const roots: string[] = []
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  const servedProfile = testAgentProfile('served-worker', {
    harness: 'codex',
    model: { provider: 'openai', default: 'gpt-6.1-sol' },
  })

  function servedEvents(
    effectiveBackend: Record<string, unknown> | undefined,
  ): AgentEnvironmentEvent[] {
    const served = effectiveBackend === undefined ? {} : { effectiveBackend }
    return [
      { type: 'execution.started', data: { executionId: 'exec-1', ...served } },
      { type: 'text', data: { text: 'served answer' } },
      {
        type: 'done',
        data: { outcome: { type: 'completed' }, ...served },
        usage: { inputTokens: 2939, outputTokens: 149 },
        usageMode: 'cumulative',
      },
    ] as AgentEnvironmentEvent[]
  }

  /** Run one provider worker under a supervisor and return its journaled settlement and receipt.
   * `observedResources` becomes the created environment's observation of its applied sizes. */
  async function settledLeaf(
    events: AgentEnvironmentEvent[],
    executorOptions: Parameters<typeof providerAsExecutor>[1] = {},
    observedResources?: unknown,
    leafProfile = servedProfile,
  ): Promise<{
    settled: Extract<SpawnEvent, { kind: 'settled' }>
    materialized: Extract<SpawnEvent, { kind: 'materialized' }> | undefined
  }> {
    const root = await mkdtemp(join(tmpdir(), 'provider-evidence-'))
    roots.push(root)
    const context = createFileRunContext(join(root, 'run'))
    const provider: AgentEnvironmentProvider = {
      name: 'served-fixture',
      capabilities: () => ({}) as AgentEnvironmentCapabilities,
      async create(): Promise<AgentEnvironment> {
        return {
          id: 'env-served',
          provider: 'served-fixture',
          status: async () => 'running',
          destroy: async () => {},
          ...(observedResources === undefined
            ? {}
            : { observe: async () => ({ resources: observedResources }) }),
          async *stream(): AsyncGenerator<AgentEnvironmentEvent> {
            for (const event of events) yield event
          },
        } as unknown as AgentEnvironment
      },
    }
    const worker: Agent<unknown, unknown> = Object.assign(
      { name: 'leaf', act: async () => 'unused' },
      {
        executorSpec: {
          profile: leafProfile,
          harness: leafProfile.harness,
          executorFactory: providerAsExecutor(provider, {
            destroyOnSettle: true,
            ...executorOptions,
          }),
        },
      },
    )
    const result = await createSupervisor<string, string>().run(
      {
        name: 'root',
        act: async (_task, scope) => {
          scope.spawn(worker, 'task', {
            key: 'work',
            budget: { maxIterations: 1, maxTokens: 100_000 },
          })
          expect((await scope.next())?.kind).toBe('done')
          return 'completed'
        },
      },
      'root-task',
      {
        ...context,
        runId: 'root',
        budget: { maxIterations: 10, maxTokens: 100_000 },
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'root-profile' }),
          taskDigest: canonicalCandidateDigest('root-task'),
        },
        journal: context.journal,
      },
    )
    expect(result.kind).toBe('winner')
    const events0 = (await context.journal.loadTree('root')) ?? []
    const settled = events0.find((event) => event.id === 'root:s0' && event.kind === 'settled')
    if (settled?.kind !== 'settled') throw new Error('the leaf never settled')
    const materialized = events0.find(
      (event) => event.id === 'root:s0' && event.kind === 'materialized',
    )
    return { settled, materialized }
  }

  it('journals the served model the platform reported beside the usage it settled', async () => {
    const { settled } = await settledLeaf(
      servedEvents({ provider: 'openai', model: 'gpt-6.1-sol', source: 'profile' }),
    )
    expect(settled.spent.tokens).toMatchObject({ input: 2939, output: 149 })
    expect(settled.spent.tokensKnown).not.toBe(false)
    expect(settled.providerModel).toMatchObject({ status: 'known', models: ['gpt-6.1-sol'] })
    expect(settled.providerModel?.attempts[0]?.providerReportedModels).toBeUndefined()
  })

  // Counts of the recorded Claude Code turn in agent-sdk's harness-sessions fixture
  // claude-stream/agent.jsonl: what its responses had opened with after the first and the third,
  // and the turn's result, which carries what they wrote, the subagent's included.
  const claudeProfile = testAgentProfile('claude-worker', {
    harness: 'claude-code',
    model: { provider: 'anthropic', default: 'claude-sonnet-5-5' },
  })
  const claudeUsage = (inputTokens: number, outputTokens: number): AgentEnvironmentEvent => ({
    type: 'usage',
    data: {
      usageMode: 'cumulative',
      tokenUsage: { inputTokens, outputTokens },
    },
    usage: { inputTokens, outputTokens },
  })
  const claudeTurn = [
    { type: 'execution.started', data: { executionId: 'exec-1' } },
    claudeUsage(23_456, 16),
    claudeUsage(66_965, 48),
    { type: 'text', data: { text: 'claude answer' } },
  ] as AgentEnvironmentEvent[]

  it('settles a Claude turn on what its responses wrote, not on what they opened with', async () => {
    const { settled } = await settledLeaf(
      [
        ...claudeTurn,
        {
          type: 'done',
          data: { outcome: { type: 'completed' } },
          usage: { inputTokens: 111_890, outputTokens: 1_081 },
          usageMode: 'cumulative',
        } as AgentEnvironmentEvent,
      ],
      {},
      undefined,
      claudeProfile,
    )
    expect(settled.spent.tokens).toMatchObject({ input: 111_890, output: 1_081 })
    expect(settled.spent.tokensKnown).not.toBe(false)
  })

  it('keeps the count of a Claude turn that was cut off as a floor', async () => {
    const { settled } = await settledLeaf(
      claudeTurn,
      { requireTerminalEvent: false },
      undefined,
      claudeProfile,
    )
    expect(settled.spent).toMatchObject({
      tokens: { input: 66_965, output: 48 },
      tokensKnown: false,
      usdKnown: false,
    })
  })

  it('keeps the bill of a Claude turn that ended without its count', async () => {
    const { settled } = await settledLeaf(
      [
        ...claudeTurn,
        {
          type: 'done',
          data: {
            outcome: { type: 'completed' },
            totalCostUsd: 0.5,
            costProvenance: 'provider-receipt',
          },
          usageMode: 'cumulative',
        } as AgentEnvironmentEvent,
      ],
      {},
      undefined,
      claudeProfile,
    )
    expect(settled.spent).toMatchObject({
      tokens: { input: 66_965, output: 48 },
      tokensKnown: false,
      usd: 0.5,
    })
    expect(settled.spent.usdKnown).not.toBe(false)
  })

  it('keeps a reported reroute even when the provider later reports the requested model', async () => {
    const model = 'gpt-6.1-sol'
    const reroute = 'claude-sonnet-4-6-20260309'
    const events = servedEvents({ provider: 'openai', model, source: 'profile' })
    events.splice(1, 0, { type: 'raw', data: { provider_models: [reroute, model] } })
    const { settled } = await settledLeaf(events)
    expect(settled.spent.tokens).toMatchObject({ input: 2939, output: 149 })
    expect(settled.providerModel).toMatchObject({
      status: 'unknown',
      reason: 'provider-model-conflict',
      models: [model, reroute],
      attempts: [
        {
          observations: [model, reroute, model],
          providerReportedModels: [reroute, model],
          identityConflict: true,
        },
      ],
    })
  })

  it('journals a conflict when the platform served a model other than the declared one', async () => {
    const { settled } = await settledLeaf(
      servedEvents({ provider: 'openai', model: 'gpt-5.4', source: 'environment' }),
    )
    expect(settled.providerModel).toMatchObject({
      status: 'unknown',
      reason: 'provider-model-conflict',
    })
  })

  it('keeps the model unknown when the platform reported none', async () => {
    const { settled } = await settledLeaf(servedEvents(undefined))
    expect(settled.providerModel).toMatchObject({
      status: 'unknown',
      reason: 'provider-model-missing',
    })
  })

  it('retains a Bridge model observation without qualifying an immutable revision', async () => {
    const model = 'openai/gpt-6.1-sol'
    const events = servedEvents(undefined)
    events.splice(1, 0, { type: 'raw', data: { provider_models: [model] } })
    const { settled } = await settledLeaf(events)
    expect(settled.spent.tokens).toMatchObject({ input: 2939, output: 149 })
    expect(settled.providerModel).toEqual({
      status: 'unknown',
      reason: 'provider-model-missing',
      attempts: [{ observations: [model], providerReportedModels: [model] }],
      models: [model],
    })
  })

  it('keeps authoritative platform identity when Bridge supplements it with a model name', async () => {
    const model = 'gpt-6.1-sol'
    const events = servedEvents({ provider: 'openai', model, source: 'profile' })
    events.splice(1, 0, { type: 'raw', data: { provider_models: [`openai/${model}`] } })
    const { settled } = await settledLeaf(events)
    expect(settled.providerModel).toMatchObject({
      status: 'known',
      models: [model, `openai/${model}`],
      attempts: [
        {
          observations: [model, `openai/${model}`, model],
          providerReportedModels: [`openai/${model}`],
        },
      ],
    })
  })

  it('records the applied sizes the environment reported, never the create request', async () => {
    const { materialized } = await settledLeaf(
      servedEvents(undefined),
      { defaults: { resources: { cpu: 4, memoryMb: 8192 } } },
      {
        effective: {
          state: 'known',
          value: { cpu: 2, memoryMb: 4096 },
          provenance: { origin: 'reported', observedAt: '2026-11-06T00:00:00.000Z' },
        },
      },
    )
    expect(materialized?.receipt).toMatchObject({
      status: 'known',
      resources: {
        status: 'known',
        cpu: 2,
        memoryMb: 4096,
        origin: 'reported',
        observedAt: '2026-11-06T00:00:00.000Z',
      },
    })
  })

  it('records an explicit unknown when the created environment offers no observation', async () => {
    const { materialized } = await settledLeaf(servedEvents(undefined), {
      defaults: { resources: { cpu: 2, memoryMb: 4096 } },
    })
    expect(materialized?.receipt).toMatchObject({
      resources: {
        status: 'unknown',
        reason: 'created environment offers no observation',
      },
    })
  })
})
