import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentCapabilities,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { sandboxFramesFromEnvironmentEvent } from '../../src/runtime/environment-provider/provider-event-projection'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { inlineSandboxClient } from '../../src/runtime/inline-sandbox-client'
import { createSandboxUsageLedger, sumSandboxUsage } from '../../src/runtime/sandbox-events'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, Executor, ExecutorResult } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const count = (inputTokens: number, outputTokens: number, cacheReadInputTokens: number) => ({
  inputTokens,
  outputTokens,
  cacheReadInputTokens,
})
const firstRequest = count(1_000, 50, 0)
const secondRequest = count(1_200, 40, 900)
const wholeTurn = count(2_200, 90, 900)

type Shape = 'live' | 'replayed'

/** A Codex app-server usage frame as the Sandbox provider's adapter hands it over. The stream of a
 *  turn carries the frame itself, so the adapter copies its `usage` to the event and names no scope.
 *  A retained run is read from its replay, which carries the frame inside an envelope, where the
 *  adapter does not look. */
function usageFrame(
  shape: Shape,
  id: string,
  usage: ReturnType<typeof count>,
  last: ReturnType<typeof count>,
): AgentEnvironmentEvent {
  const frame = { type: 'thread/tokenUsage/updated', turnId: 'turn-1', usage, last }
  return shape === 'live'
    ? { id, type: 'raw', data: frame, usage }
    : { id, type: 'raw', data: { type: 'raw', backend: 'codex', event: frame } }
}

const requests = (shape: Shape): AgentEnvironmentEvent[] => [
  usageFrame(shape, 'usage-1', firstRequest, firstRequest),
  usageFrame(shape, 'usage-2', wholeTurn, secondRequest),
]

const turn = (shape: Shape): AgentEnvironmentEvent[] => [
  ...requests(shape),
  {
    type: 'result',
    data: { finalText: 'durable result', success: true },
    usage: wholeTurn,
    usageMode: 'cumulative',
  },
]

/** A provider whose turn is only a stream, which Runtime reads as it runs. */
function streamingProvider(): AgentEnvironmentProvider {
  return {
    name: 'streaming-test',
    capabilities: () => ({}) as AgentEnvironmentCapabilities,
    create: async () =>
      ({
        id: 'streaming-environment',
        provider: 'streaming-test',
        status: async () => 'running',
        destroy: async () => {},
        async *stream() {
          yield* turn('live')
          yield { type: 'done', data: { outcome: { type: 'completed' } } }
        },
      }) as unknown as AgentEnvironment,
  }
}

/** A provider with retained control, whose run Runtime dispatches and then reads by replay. */
function retainedProvider(stateFile: string): AgentEnvironmentProvider {
  const base = durableRetainedProvider(stateFile)
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session: (...args) => {
      const session = environment.session!(...args)
      return {
        ...session,
        async *events(options) {
          yield* session.events(options)
          yield* turn('replayed')
        },
        result: async () => ({ ...(await session.result()), usage: wholeTurn }),
      }
    },
  })
  return {
    ...base,
    create: async (input) => wrap(await base.create(input)),
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && wrap(environment)
    },
  }
}

it.each<Shape>(['live', 'replayed'])(
  "journals a Codex worker's tokens as a whole count (%s frames)",
  async (shape) => {
    const directory = await mkdtemp(join(tmpdir(), 'codex-turn-tokens-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const worker: Agent<unknown, unknown> = Object.assign(
      { name: 'codex-worker', act: async () => 'unused' },
      {
        executorSpec: {
          profile: testAgentProfile('codex-worker', { harness: 'codex' }),
          harness: null,
          executorFactory: providerAsExecutor(
            shape === 'live'
              ? streamingProvider()
              : retainedProvider(join(directory, 'provider.json')),
          ),
        },
      },
    )
    const context = createFileRunContext(join(directory, 'run'))
    let workerId: string | undefined
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const spawned = scope.spawn(worker, 'do the work', {
            key: 'worker',
            budget: { maxIterations: 1, maxTokens: 10_000 },
          })
          expect(spawned.ok).toBe(true)
          const settled = await scope.next()
          expect(settled?.kind, JSON.stringify(settled)).toBe('done')
          workerId = settled?.handle.id
          return 'finished'
        },
      },
      'task',
      {
        ...context,
        resume: false,
        runId: 'codex-turn-tokens',
        budget: { maxIterations: 2, maxTokens: 20_000 },
        signal: AbortSignal.timeout(20_000),
      },
    )

    const tokens = { input: 2_200, output: 90, cacheRead: 900 }
    const events = (await context.journal.loadTree('codex-turn-tokens')) ?? []
    const settled = events.find((event) => event.kind === 'settled' && event.id === workerId)
    expect(settled).toMatchObject({ spent: { tokens } })
    // `tokensKnown: false` would tell every reader of this journal that the count is only a floor.
    expect(settled).not.toHaveProperty('spent.tokensKnown', false)
    expect(settled).not.toHaveProperty('spent.tokens.tokensKnown', false)
    expect(result.spentTotal).toMatchObject({ tokens: { input: 2_200, output: 90 } })
    expect(result.spentTotal).not.toHaveProperty('tokensKnown', false)
  },
)

it.each<Shape>(['live', 'replayed'])(
  'keeps what a stopped Codex turn had used, as a floor (%s frames)',
  (shape) => {
    const ledger = createSandboxUsageLedger('codex')
    for (const event of requests(shape))
      for (const frame of sandboxFramesFromEnvironmentEvent(event))
        expect(ledger.observe(frame, 'codex-worker')?.tokensKnown).not.toBe(false)
    expect(ledger.settleTurn('codex-worker')).toMatchObject({ tokensKnown: false })
    expect(ledger.tokenUsage()).toMatchObject({
      input: 2_200,
      output: 90,
      cacheRead: 900,
      tokensKnown: false,
    })
  },
)

it('keeps an incomplete count when an executor runs as a Sandbox client', async () => {
  const profile = testAgentProfile('codex-worker', { harness: 'codex' })
  const artifact: ExecutorResult<unknown> = {
    outRef: 'partial',
    out: { content: 'answer' },
    spent: {
      iterations: 2,
      tokens: { input: 2_200, output: 90 },
      tokensKnown: false,
      usd: 0,
      usdKnown: false,
      ms: 1,
    },
  }
  const executor = {
    runtime: 'bridge',
    execute: async () => artifact,
    resultArtifact: () => artifact,
    teardown: async () => ({ destroyed: true }),
  } as unknown as Executor<unknown>
  const box = await inlineSandboxClient(() => executor, { profile }).create()
  const events: SandboxEvent[] = []
  for await (const event of box.streamPrompt('work')) events.push(event)
  expect(sumSandboxUsage(events, 'codex-worker')).toMatchObject({
    input: 2_200,
    output: 90,
    tokensKnown: false,
  })
})
