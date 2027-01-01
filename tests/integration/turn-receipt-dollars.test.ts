import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { createSandboxUsageLedger, sumSandboxUsage } from '../../src/runtime/sandbox-events'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { sandboxSeamKey } from '../../src/runtime/supervise/runtime-seams'
import { sandboxExecutor } from '../../src/runtime/supervise/sandbox-leaf-executor'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, AgentSpec, ExecutorFactory } from '../../src/runtime/supervise/types'
import type { SandboxClient } from '../../src/runtime/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

type Runner = 'claude-code' | 'opencode'
type Money = Record<string, unknown>

/** How each runner reports one model call: its tokens, and no price. OpenCode's `cost` is always 0. */
const modelCall = (runner: Runner, id: string, input: number, output: number) =>
  runner === 'claude-code'
    ? {
        type: 'assistant.usage',
        message_id: `msg_${id}`,
        model: 'offline-test-model',
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      }
    : {
        type: 'step_finish',
        sessionID: 'ses_1',
        part: {
          id: `prt_${id}`,
          type: 'step-finish',
          reason: 'stop',
          messageID: `msg_${id}`,
          sessionID: 'ses_1',
          tokens: {
            total: input + output,
            input,
            output,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          cost: 0,
        },
      }

/** One turn of two model calls as the Sandbox streams it. A replay keeps the sidecar's envelope
 *  around a runner's own frame; the live stream writes only the frame. */
function turn(
  runner: Runner,
  result: Money,
  done: Money = result,
  shape: 'live' | 'replayed' = 'live',
): SandboxEvent[] {
  const tokenUsage = {
    inputTokens: 300,
    outputTokens: 30,
    totalTokens: 330,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  }
  const outcome = { type: 'completed' }
  const raw = (id: string, event: Record<string, unknown>): SandboxEvent => ({
    id,
    type: 'raw',
    data: shape === 'live' ? event : { type: 'raw', backend: runner, event },
  })
  return [
    raw('1', modelCall(runner, '1', 100, 10)),
    raw('2', modelCall(runner, '2', 200, 20)),
    { id: '3', type: 'result', data: { outcome, finalText: 'work', tokenUsage, ...result } },
    { id: '4', type: 'done', data: { outcome, tokenUsage, ...done } },
  ]
}

const receipt = { totalCostUsd: 0.03, costProvenance: 'billing-receipt' }

/** A machine whose every turn is this stream. */
const machine = (events: readonly SandboxEvent[]) =>
  ({
    create: async () => ({
      id: 'machine-1',
      status: 'running',
      refresh: async () => {},
      delete: async () => {},
      async *streamPrompt() {
        yield* structuredClone([...events])
      },
    }),
  }) as unknown as SandboxClient

const tangle = (events: readonly SandboxEvent[]): AgentEnvironmentProvider =>
  createTangleProvider({ client: machine(events) as never })

/** A provider with retained control: Runtime dispatches the turn, reads it by replay, and then
 *  reads the exact result, which restates the total without a mark. */
function retained(stateFile: string, replay: readonly SandboxEvent[], cost: unknown) {
  const base = durableRetainedProvider(stateFile)
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session: (...args) => {
      const session = environment.session!(...args)
      return {
        ...session,
        async *events(options): AsyncIterable<AgentEnvironmentEvent> {
          for await (const event of session.events(options))
            if (event.type !== 'result' && event.type !== 'done') yield event
          const box = await tangle(replay).create({ profile: { name: 'worker' } })
          yield* box.stream({ prompt: 'replay' })
        },
        result: async () => ({
          ...(await session.result()),
          usage: {
            inputTokens: 300,
            outputTokens: 30,
            ...(typeof cost === 'number' ? { cost } : {}),
          },
        }),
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
  } satisfies AgentEnvironmentProvider
}

const overClient =
  (client: SandboxClient): ExecutorFactory<unknown> =>
  (spec, ctx) =>
    sandboxExecutor(
      { ...spec, harness: spec.profile.harness as AgentSpec['harness'] },
      { ...ctx, seams: { ...ctx.seams, [sandboxSeamKey]: { sandboxClient: client } } },
    )

const paths = {
  replay: (directory: string, runner: Runner, result: Money, done?: Money) =>
    providerAsExecutor(
      retained(
        join(directory, 'provider.json'),
        turn(runner, result, done, 'replayed'),
        result.totalCostUsd,
      ),
    ),
  'live stream': (_directory: string, runner: Runner, result: Money, done?: Money) =>
    providerAsExecutor(tangle(turn(runner, result, done))),
  'Sandbox client': (_directory: string, runner: Runner, result: Money, done?: Money) =>
    overClient(machine(turn(runner, result, done))),
}

/** A team with a dollar limit runs one worker, then asks for the next. */
async function team(
  path: keyof typeof paths,
  runner: Runner,
  result: Money,
  done?: Money,
): Promise<Record<string, unknown>> {
  const directory = await mkdtemp(join(tmpdir(), 'turn-receipt-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const worker: Agent<unknown, unknown> = Object.assign(
    { name: 'worker', act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile('worker', { harness: runner }),
        harness: null,
        executorFactory: paths[path](directory, runner, result, done),
      },
    },
  )
  let seen: Record<string, unknown> = {}
  const run = await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        const budget = { maxIterations: 1, maxTokens: 10_000 }
        expect(scope.spawn(worker, 'first', { label: 'first', key: 'first', budget }).ok).toBe(true)
        const settled = await scope.next()
        if (settled?.kind !== 'done') throw new Error(JSON.stringify(settled))
        const { usdLeft, usdStop } = scope.budget
        const next = scope.spawn(worker, 'second', { label: 'second', key: 'second', budget })
        if (next.ok) await scope.next()
        seen = {
          usdLeft: Number(usdLeft.toFixed(6)),
          stop: usdStop,
          next: next.ok || next.reason,
          tokens: settled.spent.tokens,
        }
        return 'finished'
      },
    },
    'task',
    {
      ...createFileRunContext(join(directory, 'run')),
      resume: false,
      runId: 'turn-receipt',
      budget: { maxIterations: 4, maxTokens: 40_000, maxUsd: 1 },
      signal: AbortSignal.timeout(20_000),
    },
  )
  return { ...seen, usd: Number(run.spentTotal.usd.toFixed(6)), known: run.spentTotal.usdKnown }
}

it.each(
  (Object.keys(paths) as (keyof typeof paths)[]).flatMap((path) =>
    (['claude-code', 'opencode'] as const).map((runner) => [path, runner] as const),
  ),
)('takes a marked turn total off a dollar limit once (%s, %s)', async (path, runner) => {
  const tokens = { input: 300, output: 30 }
  const paid = await team(path, runner, receipt)
  expect(paid).toMatchObject({ usdLeft: 0.97, next: true, usd: 0.06, tokens })
  expect(paid.stop).toBeUndefined()
  expect(paid.known).not.toBe(false)

  // The same figure without the mark is the runner's own, so the limit closes.
  const unmarked = await team(path, runner, { totalCostUsd: 0.03 })
  expect(unmarked).toMatchObject({ next: 'budget-exhausted', known: false, tokens })
  expect(unmarked.stop).toContain('no known dollar cost')
})

// Each row is a turn whose receipt is missing, denied or contradicted. Its tokens still count.
it.each<[string, SandboxEvent[]]>([
  ['a turn cut short before its receipt', turn('claude-code', receipt).slice(0, 2)],
  ['a receipt that denies its own cost', turn('claude-code', { ...receipt, costKnown: false })],
  [
    'a later record that denies the cost',
    turn('opencode', receipt, { costKnown: false, ...receipt }),
  ],
  ['a catalog price', turn('opencode', { ...receipt, costProvenance: 'catalog-estimate' })],
  [
    'a higher total without the mark',
    turn('claude-code', receipt, { totalCostUsd: 0.05, costProvenance: 'uncaptured' }),
  ],
  [
    'a model call after the receipt',
    [
      ...turn('opencode', receipt),
      ...turn('opencode', {})
        .slice(1, 2)
        .map((event) => ({ ...event, id: '9', data: modelCall('opencode', '9', 5, 1) })),
    ],
  ],
])('keeps the cost of a turn unknown after %s', (_name, events) => {
  const usage = sumSandboxUsage(events)
  expect(usage.usdKnown).toBe(false)
  expect([300, 305]).toContain(usage.input)
})

it('lets a receipt settle only its own turn', () => {
  const known = (...turns: Money[]) => {
    const ledger = createSandboxUsageLedger('claude-code')
    return turns.map((money) => {
      for (const event of turn('claude-code', money)) ledger.observe(event, 'worker')
      ledger.settleTurn('worker')
      return ledger.usdKnown()
    })
  }
  expect(known(receipt, receipt)).toEqual([true, true])
  expect(known({}, receipt)).toEqual([false, false])
  expect(known(receipt, {})).toEqual([true, false])
})
