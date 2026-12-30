/**
 * #3322: a run without a deadline queues work for whenever a provider has room, but the first
 * create of a worker gave up after `capacityRetryWindowMs` of room refusals.
 * `firstPlacementWait: 'until-placed'` removes that bound from this one wait. The refusals and the
 * rate limit below are real HTTP answers; the clock runs 100 times faster than the wall.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { createInMemoryRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, Settled } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const SPEED = 100
const MINUTE = 60_000
/** The bound every wait but the first placement keeps in these runs. */
const WINDOW = 2 * MINUTE

function fastClock(): () => number {
  const RealDate = Date
  const start = RealDate.now()
  const now = () => Math.round(start + (RealDate.now() - start) * SPEED)
  const realTimeout = globalThis.setTimeout
  vi.stubGlobal(
    'Date',
    class extends RealDate {
      constructor(...args: [] | [number | string]) {
        if (args.length === 0) super(now())
        else super(args[0])
      }
      static override now = now
    },
  )
  vi.stubGlobal('setTimeout', (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    realTimeout(run, ms / SPEED, ...args),
  )
  return now
}
afterEach(() => vi.unstubAllGlobals())

/** A provider service that has no room for `queued` until `roomAfter`, and rate limits one read. */
async function service(roomAfter: number, now: () => number) {
  const directory = await mkdtemp(join(tmpdir(), 'first-placement-'))
  const asked: Array<{ at: number; key: string }> = []
  const opened = now()
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://service')
    const name = url.searchParams.get('name')
    const answer = (status: number, code: string) =>
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ code }))
    if (url.pathname === '/create' && name === 'queued') {
      asked.push({ at: now(), key: url.searchParams.get('key')! })
      if (now() - opened < roomAfter) return void answer(503, 'CAPACITY_EXHAUSTED')
    }
    if (url.pathname === '/result' && name === 'limited') return void answer(429, 'RATE_LIMITED')
    answer(200, 'OK')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('the service did not bind')
  const ask = async (path: string, query: Record<string, string>) => {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/${path}?${new URLSearchParams(query)}`,
    )
    const { code } = await response.json()
    if (!response.ok) throw Object.assign(new Error(code), { code, status: response.status })
  }
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrap = (
    name: string,
    environment: NonNullable<Awaited<ReturnType<NonNullable<typeof base.get>>>>,
  ) => ({
    ...environment,
    session: (...args: Parameters<NonNullable<typeof environment.session>>) => {
      const session = environment.session!(...args)
      return {
        ...session,
        result: async () => {
          await ask('result', { name })
          return { ...(await session.result()), usage: { inputTokens: 3, outputTokens: 2 } }
        },
      }
    },
  })
  const names = new Map<string, string>()
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => {
      const name = typeof input.profile === 'string' ? input.profile : (input.profile.name ?? '')
      await ask('create', { name, key: input.idempotencyKey ?? '' })
      const environment = await base.create(input)
      names.set(environment.id, name)
      return wrap(name, environment)
    },
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && wrap(names.get(id)!, environment)
    },
  }
  return { provider, asked, opened }
}

const worker = (
  name: string,
  provider: AgentEnvironmentProvider,
  firstPlacementWait: 'until-placed' | undefined,
): Agent<unknown, unknown> =>
  Object.assign(
    { name, act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile(name),
        harness: null,
        executorFactory: providerAsExecutor(provider, {
          capacityRetryWindowMs: WINDOW,
          ...(firstPlacementWait === undefined ? {} : { firstPlacementWait }),
        }),
      },
    },
  )

const budget = { maxIterations: 1, maxTokens: 10 }

it.each([
  { setting: 'until-placed' as const, queued: 'done' },
  { setting: undefined, queued: 'down' },
])(
  'with firstPlacementWait $setting a worker refused for room for eleven minutes ends $queued, and a rate-limited read keeps its bound',
  async ({ setting, queued }) => {
    const now = fastClock()
    const { provider, asked, opened } = await service(11 * MINUTE, now)
    const ended = new Map<string, { at: number; settled: Settled<unknown> }>()
    const result = await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          for (const name of ['queued', 'limited'])
            expect(
              scope.spawn(worker(name, provider, setting), 'task', {
                key: name,
                label: name,
                budget,
              }).ok,
            ).toBe(true)
          for (let next = await scope.next(); next !== null; next = await scope.next())
            ended.set(next.handle.label, { at: now() - opened, settled: next })
          return 'finished'
        },
      },
      'task',
      {
        ...createInMemoryRunContext(),
        runId: `first-placement-${setting ?? 'default'}`,
        budget: { maxIterations: 4, maxTokens: 100 },
      },
    )
    const story = JSON.stringify([...ended])
    expect(result.kind, story).toBe('winner')
    // One execution under one create key, asked for again after pauses that grow.
    expect(new Set(asked.map(({ key }) => key)).size).toBe(1)
    const pauses = asked.slice(1).map(({ at }, index) => at - asked[index]!.at)
    expect(pauses[3]!).toBeGreaterThan(pauses[0]!)
    expect(ended.get('queued')?.settled.kind, story).toBe(queued)
    if (setting === 'until-placed') {
      expect(ended.get('queued')!.at, story).toBeGreaterThan(11 * MINUTE)
      expect(Math.max(...pauses)).toBeGreaterThan(2 * MINUTE)
    } else expect(ended.get('queued')!.at, story).toBeLessThan(11 * MINUTE)
    // The 429 is not a refusal for room, and its read is not a placement.
    expect(ended.get('limited')?.settled.kind, story).toBe('down')
    expect(ended.get('limited')!.at, story).toBeGreaterThanOrEqual(WINDOW)
    expect(ended.get('limited')!.at, story).toBeLessThan(11 * MINUTE)
  },
  60_000,
)

it.each(['worker', 'run'] as const)(
  'cancelling the %s ends a first placement that waits without limit',
  async (cancelled) => {
    const now = fastClock()
    const { provider, asked } = await service(Number.POSITIVE_INFINITY, now)
    const controller = new AbortController()
    const running = createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const spawned = scope.spawn(worker('queued', provider, 'until-placed'), 'task', {
            key: 'queued',
            budget,
          })
          if (!spawned.ok) throw new Error(spawned.reason)
          // Well past the bounded window, so only the cancellation can end the wait.
          await vi.waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(9), {
            timeout: 30_000 * SPEED,
            interval: 20,
          })
          if (cancelled === 'worker') spawned.handle.abort('withdrawn')
          else controller.abort(new Error('cancelled'))
          return (await scope.next())?.kind
        },
      },
      'task',
      {
        ...createInMemoryRunContext(),
        runId: `first-placement-cancel-${cancelled}`,
        budget: { maxIterations: 4, maxTokens: 100 },
        signal: controller.signal,
      },
    )
    const result = await running
    if (cancelled === 'worker') expect(result).toMatchObject({ kind: 'winner', out: 'down' })
    else expect(result.kind).toBe('no-winner')
    const times = asked.length
    await new Promise((resolve) => setTimeout(resolve, 10 * MINUTE))
    expect(asked).toHaveLength(times)
  },
  60_000,
)
