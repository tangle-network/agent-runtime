/**
 * #3321: what holds a place of `environmentPlaces`, and what those who wait for one are told. Each
 * run asks a provider whose state is on disk for one environment per worker, at a bound of one.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished, vi } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import {
  createEnvironmentPlaces,
  type EnvironmentPlaces,
} from '../../src/runtime/supervise/environment-places'
import { createInMemoryRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, SupervisorOpts } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

type Environment = NonNullable<Awaited<ReturnType<NonNullable<AgentEnvironmentProvider['get']>>>>
interface Faults {
  /** Before the provider creates. */
  readonly refuse?: (name: string) => void
  /** After it created. */
  readonly answer?: (name: string) => void
  /** Before a session answers its result. */
  readonly result?: (name: string) => void
  /** What one delete answers; a throw leaves the environment standing. */
  readonly destroy?: () => unknown
  readonly ignoresFilter?: boolean
}
const failure = (status: number, message: string) =>
  Object.assign(new Error(`${status}: ${message}`), { name: 'ServerError', status })

async function service(faults: Faults) {
  const directory = await mkdtemp(join(tmpdir(), 'environment-places-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const creates: string[] = []
  const names = new Map<string, string>()
  const wrap = (environment: Environment): Environment => ({
    ...environment,
    session: (...args) => {
      const session = environment.session!(...args)
      return {
        ...session,
        result: async () => {
          faults.result?.(names.get(environment.id)!)
          return { ...(await session.result()), usage: { inputTokens: 3, outputTokens: 2 } }
        },
      }
    },
    destroy: async () => {
      const answer = await faults.destroy?.()
      await environment.destroy!()
      return answer as undefined
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => {
      const name = typeof input.profile === 'string' ? input.profile : (input.profile.name ?? '')
      creates.push(name)
      faults.refuse?.(name)
      const environment = await base.create(input)
      names.set(environment.id, name)
      faults.answer?.(name)
      return wrap(environment)
    },
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && wrap(environment)
    },
    list: (query) => base.list!(faults.ignoresFilter ? undefined : query),
  }
  const standing = async () => (await base.list!()).map(({ id }) => id)
  return { base, provider, creates, standing }
}

const worker = (name: string, provider: AgentEnvironmentProvider): Agent<unknown, unknown> =>
  Object.assign(
    { name, act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile(name),
        harness: null,
        executorFactory: providerAsExecutor(provider, { capacityRetryWindowMs: 200 }),
      },
    },
  )

/** A root that stays in its turn until its run's deadline stops it, and what its check then says. */
interface Busy extends Required<Pick<Agent<unknown, unknown>, 'resultFromSettled'>> {
  readonly onStop?: () => void
}
const deadline = (): Partial<SupervisorOpts> => ({
  budget: { maxIterations: 9, maxTokens: 1_000, deadlineMs: 3_000 },
  signal: AbortSignal.timeout(50_000),
})

/** Run one worker per name, at most ten seconds. */
async function team(
  names: readonly string[],
  provider: AgentEnvironmentProvider,
  environmentPlaces: EnvironmentPlaces,
  options: Partial<SupervisorOpts> = {},
  busy?: Busy,
) {
  const ended: Record<string, string> = {}
  let openAtStart = 0
  const result = await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      ...(busy === undefined ? {} : { resultFromSettled: busy.resultFromSettled }),
      async act(_task, scope) {
        openAtStart = environmentPlaces.open
        for (const name of names)
          expect(
            scope.spawn(worker(name, provider), 'task', {
              key: name,
              label: name,
              budget: { maxIterations: 1, maxTokens: 10 },
            }).ok,
          ).toBe(true)
        for (let next = await scope.next(); next !== null; next = await scope.next())
          ended[next.handle.label] = next.kind === 'down' ? `down: ${next.reason}` : next.kind
        if (busy !== undefined)
          await new Promise((_, reject) =>
            scope.signal.addEventListener('abort', () => {
              busy.onStop?.()
              reject(scope.signal.reason)
            }),
          )
        return 'finished'
      },
    },
    'task',
    {
      ...createInMemoryRunContext(),
      runId: 'environment-places',
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('task'),
      },
      budget: { maxIterations: 9, maxTokens: 1_000 },
      teardownConfirmMs: 500,
      signal: AbortSignal.timeout(10_000),
      environmentPlaces,
      ...options,
    },
  )
  return {
    kind: result.kind,
    out: result.kind === 'winner' ? result.out : undefined,
    ended,
    openAtStart,
  }
}

it.each(['keep', 'release'] as const)(
  'under retainedAtSettlement %s a create refused for good frees its place for the next worker',
  async (retainedAtSettlement) => {
    const { provider, creates, standing } = await service({
      refuse: (name) => {
        if (name === 'bad') throw failure(400, 'no such image')
      },
    })
    const places = createEnvironmentPlaces(1)
    const { kind, ended } = await team(['bad', 'good'], provider, places, { retainedAtSettlement })
    expect([kind, ended.good], JSON.stringify(ended)).toEqual(['winner', 'done'])
    expect(ended.bad).toContain('down')
    // The second ask, under the same key, is what proves that nothing stands.
    expect(creates).toEqual(['bad', 'bad', 'good'])
    expect([places.open, await standing()]).toEqual([0, []])
  },
)

it.each(['keep', 'release'] as const)(
  'under retainedAtSettlement %s an execution in doubt keeps its environment only for a resume',
  async (retainedAtSettlement) => {
    const { provider, standing } = await service({
      result: (name) => {
        if (name === 'doubted') throw failure(502, 'bad gateway')
      },
    })
    const places = createEnvironmentPlaces(1)
    const context = createInMemoryRunContext()
    const { ended } = await team(['doubted', 'next'], provider, places, {
      ...context,
      retainedAtSettlement,
    })
    const story = JSON.stringify(ended)
    expect(ended.doubted, story).toContain('down')
    if (retainedAtSettlement === 'release') {
      expect(ended.next, story).toBe('done')
      expect([places.open, await standing()]).toEqual([0, []])
      return
    }
    expect(ended.next, story).toContain('a resume of this run recovers it')
    expect(await standing()).toHaveLength(1)
    // A resume in this process takes over the environment that its first run still counts.
    const resumed = await team([], provider, places, { ...context, resume: true })
    expect([resumed.openAtStart, places.open]).toEqual([1, 1])
    expect(await standing()).toHaveLength(1)
  },
)

it('the next run on a shared bound fails while an environment cannot be freed, and runs once it is gone', async () => {
  const { base, provider, standing } = await service({
    destroy: () => {
      throw failure(503, 'try again')
    },
  })
  const places = createEnvironmentPlaces(1)
  await team(['first'], provider, places)
  expect([places.open, places.waiting]).toEqual([1, 0])
  const next = (await service({})).provider
  const blocked = await team(['second'], next, places)
  expect(blocked.ended.second).toContain('its run ended before its provider confirmed it gone')
  expect(places.waiting).toBe(0)
  // A sweeper deletes it, which the next wait learns from the provider.
  for (const id of await standing()) await (await base.get!(id))!.destroy!()
  const freed = await team(['third'], next, places)
  expect(freed.ended.third, JSON.stringify(freed)).toBe('done')
  expect(places.open).toBe(0)
})

it("a run stopped by its deadline frees its place before its root's last check answers", async () => {
  const { base, provider, standing } = await service({
    destroy: () => {
      throw failure(503, 'try again')
    },
  })
  const next = (await service({})).provider
  const places = createEnvironmentPlaces(1)
  let second: Awaited<ReturnType<typeof team>> | undefined
  const first = await team(['first'], provider, places, deadline(), {
    async resultFromSettled(settled) {
      for (const id of await standing()) await (await base.get!(id))!.destroy!()
      second = await team(['second'], next, places)
      return settled.map(({ status }) => status).join()
    },
  })
  expect(second?.ended.second, JSON.stringify([first, second])).toBe('done')
  expect([first.kind, first.out, places.open]).toEqual(['winner', 'done', 0])
})

it('a worker of another run waits while a run that its deadline stopped still deletes', async () => {
  const places = createEnvironmentPlaces(1)
  const next = (await service({})).provider
  let second: ReturnType<typeof team> | undefined
  let answered = false
  const { provider, standing } = await service({
    destroy: async () => {
      if (second === undefined) throw failure(503, 'try again')
      await vi.waitUntil(() => answered || places.waiting > 0, { timeout: 5_000 })
    },
  })
  const first = await team(['first'], provider, places, deadline(), {
    onStop: () => {
      second = team(['second'], next, places).finally(() => {
        answered = true
      })
    },
    resultFromSettled: async () => 'answer',
  })
  const { ended } = await second!
  expect(ended.second, JSON.stringify([first, ended])).toBe('done')
  expect([first.kind, first.out, places.open]).toEqual(['winner', 'answer', 0])
  expect(await standing()).toEqual([])
})

it('after a restart only the environment of the lost create is deleted, whatever the provider lists', async () => {
  const { base, provider, standing } = await service({
    ignoresFilter: true,
    answer: (name) => {
      if (name === 'lost') throw failure(502, 'bad gateway')
    },
  })
  const foreign = await base.create({
    profile: testAgentProfile('foreign'),
    idempotencyKey: 'foreign',
    metadata: { retainedIdempotencyKey: 'foreign' },
  })
  const context = createInMemoryRunContext()
  await team(['lost'], provider, createEnvironmentPlaces(1), context)
  expect(await standing()).toHaveLength(2)
  // A new process: same journal, a bound that has counted nothing.
  const places = createEnvironmentPlaces(1)
  const resumed = await team(['next'], provider, places, {
    ...context,
    resume: true,
    retainedAtSettlement: 'release',
  })
  expect(resumed.openAtStart).toBe(1)
  expect(resumed.ended.next, JSON.stringify(resumed)).toBe('done')
  expect(await standing()).toEqual([foreign.id])
  expect(places.open).toBe(0)
})
