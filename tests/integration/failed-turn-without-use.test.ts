import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished, vi } from 'vitest'
import { FileObserverJournal } from '../../src/durable/observer-journal'
import { projectPursuit } from '../../src/durable/observer-projection'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { SpawnEvent, Spend } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { grantedSecrets } from '../helpers/granted-secrets'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { runtimeToolDeclarations } from '../kernel/test-agent-profile'

const DROPPED = 'API Error: Connection error: socket hang up'
const stopped = (signal?: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
const signingKeys = {
  activeKeyId: 'integration',
  keys: { integration: 'integration-secret-'.repeat(4) },
}
/** An agent on a Claude plan. Each of its measured turns below lists at $0.00002. */
const onPlan = (name: string, ...tools: string[]): AgentProfile => ({
  name,
  harness: 'claude-code',
  model: {
    provider: 'anthropic',
    default: 'claude-opus-5-5',
    metadata: { credentialSource: 'subscription' },
  },
  prompt: { systemPrompt: 'Finish one checked turn.' },
  tools: runtimeToolDeclarations(...tools),
})
/** `dropped` fails and reports no use, `partial` fails and reports a part of it, `silent` finishes
 *  and reports none, `stuck` never ends. The answer to `lost` is lost on its way three times; asked
 *  again, the same turn has finished and reports its use. */
type Turn = 'served' | 'dropped' | 'partial' | 'silent' | 'stuck' | 'lost'

function planProvider(
  directory: string,
  turn: (environment: AgentEnvironment, executionId: string) => Promise<Turn>,
): AgentEnvironmentProvider {
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const turns = new Map<string, Promise<Turn>>()
  const lost = new Map<string, number>()
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session(id, options) {
      const session = environment.session!(id, options)
      const executionId = session.controlRef?.executionId ?? id
      const taken = () => {
        const current = turns.get(executionId) ?? turn(environment, executionId)
        turns.set(executionId, current)
        return current
      }
      return {
        ...session,
        async *events(eventOptions) {
          if ((await taken()) === 'stuck') await stopped(eventOptions?.signal)
          yield* session.events!(eventOptions)
        },
        async result(resultOptions) {
          const how = await taken()
          if (how === 'stuck') await stopped(resultOptions?.signal)
          if (how === 'lost' && (lost.get(executionId) ?? 0) < 3) {
            lost.set(executionId, (lost.get(executionId) ?? 0) + 1)
            throw new Error(DROPPED)
          }
          const { usage: _usage, ...rest } = await session.result(resultOptions)
          if (how === 'silent') return rest
          if (how === 'dropped')
            return { ...rest, success: false, error: DROPPED, failure: undefined }
          return {
            ...rest,
            ...(how === 'partial' ? { success: false, error: DROPPED, failure: undefined } : {}),
            usage: {
              inputTokens: 5,
              outputTokens: 0,
              ...(how === 'partial'
                ? {}
                : { cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }),
            },
          }
        },
      }
    },
  })
  return {
    ...native,
    capabilities: async () => ({
      ...(await native.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    create: async (input) => wrap(await native.create(input)),
    get: async (id, options) => {
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }
}

/** The use each turn was recorded with: its list price, or what is said when there is none. */
const recordedUse = (events: readonly SpawnEvent[]) =>
  events
    .flatMap((event) =>
      event.kind === 'metered'
        ? (event.spend.subscriptionTurns ?? [])
        : event.kind === 'settled'
          ? (event.spent?.subscriptionTurns ?? [])
          : [],
    )
    .map(({ usd, tokens, failed }) => usd ?? { tokensKnown: tokens.tokensKnown, failed })
const UNKNOWN = { tokensKnown: false, failed: true }

/** One root under its own dollar limit. Each opening of the run says what its nth turn does. */
async function rootOnPlan(
  name: string,
  maxUsd: number,
  openings: Array<(count: number) => Turn>,
  { met = () => true, deadlinesMs = [] }: { met?: () => boolean; deadlinesMs?: number[] } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'failed-turn-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runDir = join(directory, 'run')
  const kinds: string[] = []
  let total: Spend | undefined
  for (const [opening, turn] of openings.entries()) {
    let count = 0
    const provider = planProvider(directory, async () => {
      count += 1
      return turn(count)
    })
    const backend = { backend: 'provider' as const, provider }
    const deadlineMs = deadlinesMs[opening] ?? 30_000
    const budget = { maxTokens: 1000, maxIterations: 40, deadlineMs, maxUsd }
    const { result } = await supervisePursuit(onPlan('root'), 'Produce one checked result.', {
      pursuitId: name,
      runId: name,
      runDir,
      backend,
      driverBackend: backend,
      budget,
      driverRetry: { initialBackoffMs: 1, maxBackoffMs: 5 },
      continuation: testContinuation(),
      maxDepth: 0,
      coordination: {
        authentication: { signingKeys },
        publicUrl: ({ port }) => `http://127.0.0.1:${port}/manager`,
      },
      finalizer: () => 'done',
      deliverable: { check: async (value: unknown) => value === 'done' && met() },
      ...(opening === 0
        ? {}
        : {
            reopen: {
              operator: 'integration',
              reason: name,
              operationId: `${name}-${opening}`,
              ...(deadlinesMs.length > 0 ? { budget } : {}),
            },
          }),
    })
    kinds.push(result.kind)
    total = result.spentTotal
  }
  const events = (await createFileRunContext(runDir).journal.loadTree(name)) ?? []
  const records = await new FileObserverJournal(join(runDir, 'observer.jsonl'), name).read()
  const { spendGaps } = projectPursuit(records).runs[0]!
  return { kinds, use: recordedUse(events), total, spendGaps }
}

it('retries a root whose turn failed without reporting its use, and keeps that use unknown', async () => {
  const { kinds, use, total } = await rootOnPlan('root-dropped', 5, [
    (count) => (count === 1 ? 'dropped' : 'served'),
  ])
  expect(kinds).toEqual(['winner'])
  expect(use[0]).toEqual(UNKNOWN)
  expect(use.slice(1)).toEqual([expect.closeTo(0.00002, 8)])
  // Whoever reads the result sees that its limit is not shown to be kept.
  expect(total).toMatchObject({ tokensKnown: false, usdKnown: false })
  expect(total?.subscriptionTurns?.map(({ usd, failed }) => usd === undefined && failed)).toContain(
    true,
  )
}, 60_000)

it('retries a root whose failed turn reported a part of its use', async () => {
  const { kinds, use, total } = await rootOnPlan('root-partial', 5, [
    (count) => (count === 1 ? 'partial' : 'served'),
  ])
  expect(kinds).toEqual(['winner'])
  // The part has no exact price: the limit counts it at its highest one, the report leaves it open.
  expect(use.filter((turn) => typeof turn === 'number')).toEqual([expect.closeTo(0.00002, 8)])
  expect(total?.tokens.input).toBe(10)
}, 60_000)

it('counts the use of a turn once its lost answer arrives', async () => {
  const { kinds, use } = await rootOnPlan('root-lost', 5, [() => 'lost'])
  expect(kinds).toEqual(['winner'])
  expect(use).toEqual([UNKNOWN, expect.closeTo(0.00002, 8)])
}, 60_000)

it('goes on when it is reopened after turns that reported no use', async () => {
  let reopened = false
  const { kinds, use } = await rootOnPlan(
    'root-reopened',
    5,
    [
      () => 'dropped',
      () => {
        reopened = true
        return 'served'
      },
    ],
    { met: () => reopened },
  )
  expect(kinds).toEqual(['no-winner', 'winner'])
  expect(use.filter((turn) => typeof turn === 'number')).toHaveLength(1)
}, 60_000)

it('still stops at the dollar limit on the use that is reported', async () => {
  const { kinds, use } = await rootOnPlan(
    'root-limit',
    0.00005,
    [(count) => (count === 2 ? 'dropped' : 'served')],
    { met: () => false },
  )
  expect(kinds).toEqual(['no-winner'])
  expect(use.filter((turn) => typeof turn === 'number')).toHaveLength(3)
}, 60_000)

it.each([
  { met: true, kind: 'winner' },
  { met: false, kind: 'no-winner' },
])(
  'closes a dollar limit on a finished turn that reports no use, and keeps its answer (met: $met)',
  async ({ met, kind }) => {
    const { kinds, use, spendGaps } = await rootOnPlan('root-silent', 5, [() => 'silent'], {
      met: () => met,
    })
    expect(kinds).toEqual([kind])
    // One turn: an unmet result buys no second one.
    expect(use).toEqual([{ tokensKnown: false, failed: undefined }])
    expect(spendGaps).toEqual([
      { id: 'root-silent', kind: 'unreported', channels: ['tokens', 'usd'] },
    ])
  },
  60_000,
)

it('goes on when it is given more time after a turn that was cut off', async () => {
  const { kinds, use } = await rootOnPlan('root-stuck', 5, [() => 'stuck', () => 'served'], {
    deadlinesMs: [3_000, 30_000],
  })
  expect(kinds).toEqual(['no-winner', 'winner'])
  expect(use.filter((turn) => typeof turn === 'number')).toHaveLength(1)
  expect(use).toContainEqual(UNKNOWN)
}, 60_000)

it.each(['lead', 'hand'])(
  'fails only that turn, not the run, when the %s of a root reports no use',
  async (dropped) => {
    const directory = await mkdtemp(join(tmpdir(), 'failed-turn-team-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const publicOrigin = 'https://coordination.example.test'
    const { secrets, pin, presented } = grantedSecrets()
    const realFetch = globalThis.fetch
    const ports = new Map<string, number>()
    const local = (url: string) => {
      const path = url.slice(publicOrigin.length)
      return `http://127.0.0.1:${ports.get(path.split('/')[1]!)}${path}`
    }
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return realFetch(url.startsWith(publicOrigin) ? local(url) : input, init)
    })
    onTestFinished(() => vi.unstubAllGlobals())
    const hire = async (environmentId: string, name: string, ...tools: string[]) => {
      const response = await realFetch(local(`${publicOrigin}/${[...ports.keys()][0]}`), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${presented(environmentId)}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: name,
          method: 'tools/call',
          params: {
            name: 'spawn_worker',
            arguments: {
              key: name,
              label: name,
              profile: onPlan(name, ...tools),
              task: `Do part ${name}.`,
              budget: { maxIterations: 5, maxTokens: 500, maxUsd: 1 },
            },
          },
        }),
      })
      const body = await response.text()
      expect(body, body).not.toMatch(/"isError":true|budget-exhausted|"error"/)
    }

    const names = new Map<string, string>()
    const counts = new Map<string, number>()
    const ended = new Map<string, Extract<SpawnEvent, { kind: 'settled' }>>()
    const labels = new Map<string, string>()
    const provider = planProvider(directory, async (environment) => {
      const name = names.get(environment.id)!
      const count = (counts.get(name) ?? 0) + 1
      counts.set(name, count)
      if (name === 'root' && count === 1)
        await hire(environment.id, dropped, ...(dropped === 'lead' ? ['spawn_worker'] : []))
      // The root's money is still open after the first agent failed: it can hire the next.
      if (name === 'root' && ended.has(dropped) && !counts.has('next') && !names.has('next'))
        await hire(environment.id, 'next')
      return name === dropped && count === 1 ? 'dropped' : 'served'
    })
    const context = createFileRunContext(join(directory, 'run'), { withDriver: true })
    const events: SpawnEvent[] = []
    const result = await supervise(onPlan('root', 'spawn_worker'), 'Delegate.', {
      runId: `team-${dropped}`,
      runDir: join(directory, 'run'),
      journal: {
        beginTree: context.journal.beginTree.bind(context.journal),
        loadTree: context.journal.loadTree.bind(context.journal),
        appendEvent: async (rootId, event) => {
          events.push(event)
          if (event.kind === 'spawned') labels.set(event.id, event.label)
          if (event.kind === 'settled') ended.set(labels.get(event.id) ?? 'root', event)
          await context.journal.appendEvent(rootId, event)
        },
      },
      blobs: context.blobs,
      budget: { maxIterations: 100, maxTokens: 10_000, maxUsd: 5, deadlineMs: 40_000 },
      perWorker: { maxIterations: 5, maxTokens: 500, maxUsd: 1 },
      maxDepth: dropped === 'lead' ? 3 : 1,
      // The hand is a manager here too: its failed turn is asked again, like the lead's.
      inheritSpawnRights: true,
      backend: {
        backend: 'provider',
        provider: {
          ...provider,
          secrets,
          create: async (input) => {
            const environment = await provider.create(input)
            pin(environment.id, input)
            const text = JSON.stringify(input)
            names.set(
              environment.id,
              names.size === 0
                ? 'root'
                : text.includes('Do part next.') || names.size > 1
                  ? 'next'
                  : dropped,
            )
            return environment
          },
        },
      },
      driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40 },
      teardownConfirmMs: 0,
      finalizer: () => 'done',
      deliverable: { check: async () => ended.has('next') },
      continuation: testContinuation(),
      coordination: {
        authentication: { signingKeys },
        publicUrl: ({ port, actorId }) => {
          const actor = encodeURIComponent(actorId)
          ports.set(actor, port)
          return `${publicOrigin}/${actor}`
        },
      },
    })
    const first = ended.get(dropped)
    expect(result.kind, JSON.stringify({ first, counts: [...counts] })).toBe('winner')
    expect(first?.status).toBe('done')
    expect(ended.get('next')?.status).toBe('done')
    expect(recordedUse(events)).toContainEqual(UNKNOWN)
  },
  90_000,
)
