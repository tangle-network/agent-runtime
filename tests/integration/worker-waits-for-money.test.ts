/**
 * #3332: a worker whose payer has no money for its turn waits a day at most, with its computer
 * asleep. The provider's state is on disk, its computers stop and start, and every wake is an hour
 * later on the run's clock.
 */
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, Scope, SpawnEvent, SupervisorOpts } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const HOUR = 3_600_000
const NO_MONEY =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 402) ' +
  "(upstream code balance_below_useful_answer): This key's remaining budget is below $2.4076"

async function service() {
  const directory = await mkdtemp(join(tmpdir(), 'worker-waits-for-money-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const names = new Map<string, string>()
  const refused = new Set<string>()
  const awake = new Set<string>()
  const seen = {
    /** Whether the payer has money for the worker of this name. */
    money: (_name: string): boolean => false,
    /** What the provider answers before it starts a computer. */
    beforeWake: (): unknown => undefined,
    now: Date.now(),
    mostAwake: 0,
    turns: [] as Array<{ name: string; environmentId: string; sessionId: string | undefined }>,
    switches: [] as string[],
  }
  const runs = (id: string) => {
    awake.add(id)
    seen.mostAwake = Math.max(seen.mostAwake, awake.size)
  }
  const wrap = (environment: AgentEnvironment) => ({
    ...environment,
    sleep: async () => {
      seen.switches.push('sleep')
      awake.delete(environment.id)
    },
    wake: async () => {
      seen.now += HOUR
      seen.switches.push('wake')
      await seen.beforeWake()
      runs(environment.id)
    },
    dispatch: async (turn: Parameters<NonNullable<AgentEnvironment['dispatch']>>[0]) => {
      if (!awake.has(environment.id)) throw new Error('a turn was sent to a sleeping computer')
      const name = names.get(environment.id)!
      seen.turns.push({ name, environmentId: environment.id, sessionId: turn.sessionId })
      const sent = await environment.dispatch!(turn)
      if (!seen.money(name)) refused.add(sent.controlRef!.executionId!)
      return sent
    },
    session: (...args: Parameters<NonNullable<AgentEnvironment['session']>>) => {
      const session = environment.session!(...args)
      return {
        ...session,
        result: async () => ({
          ...(await session.result()),
          ...(refused.has(args[1]?.controlRef?.executionId ?? '')
            ? { success: false, error: NO_MONEY, usage: { inputTokens: 0, outputTokens: 0 } }
            : { usage: { inputTokens: 3, outputTokens: 2 } }),
        }),
      }
    },
    destroy: async () => {
      seen.switches.push('destroy')
      awake.delete(environment.id)
      await environment.destroy!()
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => {
      const environment = await base.create(input)
      names.set(environment.id, typeof input.profile === 'string' ? '' : input.profile.name!)
      runs(environment.id)
      return wrap(environment)
    },
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && wrap(environment)
    },
  }
  const factory = providerAsExecutor(provider, {
    unavailablePause: { unavailablePauseMs: 5, maxUnavailablePauseMs: 20 },
  })
  const worker = (name: string): Agent<unknown, unknown> =>
    Object.assign(
      { name, act: async () => 'unused' },
      {
        executorSpec: { profile: testAgentProfile(name), harness: null, executorFactory: factory },
      },
    )
  const run = (
    act: (scope: Scope<unknown>) => Promise<unknown>,
    options: Partial<SupervisorOpts> = {},
    runDir = join(directory, 'run'),
  ) =>
    createSupervisor<unknown, unknown>().run(
      { name: 'root', act: (_task, scope) => act(scope) },
      'task',
      {
        ...createFileRunContext(runDir),
        runId: 'root',
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'root' }),
          taskDigest: canonicalCandidateDigest('task'),
        },
        budget: { maxIterations: 99, maxTokens: 1_000 },
        now: () => seen.now,
        signal: AbortSignal.timeout(20_000),
        ...options,
      },
    )
  const pauses = async (runDir = join(directory, 'run')) =>
    ((await createFileRunContext(runDir).journal.loadTree('root')) ?? []).filter(
      (event): event is Extract<SpawnEvent, { kind: 'paused' }> => event.kind === 'paused',
    )
  const standing = async () => (await base.list!()).map(({ id }) => id)
  const wakes = () => seen.switches.filter((change) => change === 'wake').length
  return { directory, seen, awake, factory, worker, run, pauses, standing, wakes }
}

const budget = { maxIterations: 1, maxTokens: 50 }
const until = async (met: () => boolean): Promise<void> => {
  while (!met()) await new Promise((resolve) => setTimeout(resolve, 2))
}

it('sleeps for hours, lets another worker use its place, and goes on where it stopped', async () => {
  const { seen, worker, run, pauses, wakes } = await service()
  let look!: () => void
  const looked = new Promise<void>((resolve) => {
    look = resolve
  })
  seen.money = (name) => name === 'other' || wakes() > 4
  seen.beforeWake = () => {
    if (wakes() === 1) return looked
    if (wakes() === 2)
      throw Object.assign(new Error('no room on its host'), { code: 'HOST_SLOT_UNAVAILABLE' })
    return undefined
  }
  const ended: string[] = []
  let waiting: ReturnType<Scope<unknown>['progress']>
  await run(
    async (scope) => {
      const first = scope.spawn(worker('poor'), 'task', { label: 'poor', budget })
      if (!first.ok) throw new Error(first.reason)
      await until(() => wakes() === 1)
      waiting = scope.progress(first.handle.id, { now: seen.now + HOUR })
      scope.spawn(worker('other'), 'task', { label: 'other', budget })
      look()
      for (let next = await scope.next(); next !== null; next = await scope.next())
        ended.push(`${next.handle.label} ${next.kind}`)
      return 'finished'
    },
    { environmentPlaces: 1, workerSlots: 1 },
  )
  // With one place and one slot, the other worker could only run while the first one slept.
  expect(ended).toEqual(['other done', 'poor done'])
  expect(seen.mostAwake).toBe(1)
  // Every turn of the waiting worker ran in the one environment and the one conversation.
  const turns = seen.turns.filter(({ name }) => name === 'poor')
  expect(turns.length).toBeGreaterThan(4)
  expect(new Set(turns.map((turn) => `${turn.environmentId} ${turn.sessionId}`)).size).toBe(1)
  expect(waiting?.note).toContain('Its computer sleeps with its files')
  expect(waiting?.stalled).toBe(false)
  const rows = await pauses()
  expect(rows[0]!.note).toContain("Waiting for the payer's money since")
  expect(new Set(rows.slice(0, -1).map((row) => row.moneySince)).size).toBe(1)
  expect(rows.map((row) => row.signal)).toContain('host_slot_unavailable')
  expect(rows.at(-1)!.note).toContain('The payer has money again')
})

it('ends after a day without money, with its files in a computer that sleeps', async () => {
  const { seen, awake, worker, run, pauses, standing } = await service()
  let reason = ''
  await run(async (scope) => {
    scope.spawn(worker('poor'), 'task', { budget })
    const settled = await scope.next()
    if (settled?.kind === 'down') reason = settled.reason
    return 'finished'
  })
  const [environment] = await standing()
  expect(environment).toBeDefined()
  expect(seen.switches).not.toContain('destroy')
  expect(awake.size).toBe(0)
  expect(reason).toContain(`Its files are kept in environment ${environment}`)
  expect(reason).toContain('balance_below_useful_answer')
  // Two short pauses awake, and then one try an hour for a day.
  expect(seen.turns).toHaveLength(27)
  expect((await pauses()).at(-1)!.note).toContain('the longest it waits')
})

it('a cancel ends the wait at once and deletes the sleeping computer', async () => {
  const { seen, worker, run, standing, wakes } = await service()
  // The provider never answers, so the cancel meets a computer that still sleeps.
  seen.beforeWake = () => new Promise(() => {})
  let kind: string | undefined
  await run(async (scope) => {
    const spawned = scope.spawn(worker('poor'), 'task', { budget })
    if (!spawned.ok) throw new Error(spawned.reason)
    await until(() => wakes() === 1)
    spawned.handle.abort('no longer needed')
    kind = (await scope.next())?.kind
    return 'finished'
  })
  expect(kind).toBe('down')
  expect(seen.switches.at(-1)).toBe('destroy')
  expect(await standing()).toEqual([])
})

it.each([
  { stop: 'killed', money: true },
  { stop: 'killed', money: false },
  { stop: 'stopped', money: true },
  { stop: 'stopped', money: false },
])('counts the day on over a restart: $stop, money $money', async ({ stop, money }) => {
  const { directory, seen, factory, worker, run, pauses, standing, wakes } = await service()
  const process = new AbortController()
  // The process stops while the computer sleeps for the second time.
  seen.beforeWake = () => (wakes() < 2 ? undefined : new Promise(() => {}))
  let runDir = join(directory, 'run')
  const first = run(
    async (scope) => {
      scope.spawn(worker('poor'), 'task', { budget })
      await scope.next()
      return 'finished'
    },
    { retainedAtSettlement: 'keep', signal: process.signal },
  )
  await until(() => wakes() === 2)
  if (stop === 'killed') {
    // What a process that dies here leaves: its folder as it is now.
    await cp(runDir, join(directory, 'killed'), { recursive: true })
    runDir = join(directory, 'killed')
  }
  process.abort(new Error('the process stops'))
  await first.catch(() => undefined)
  const [environment] = await standing()
  expect(environment).toBeDefined()
  const since = (await pauses(runDir))[0]!.moneySince
  const before = seen.turns.length
  seen.now += 20 * HOUR
  // The restarted Runtime has to wait for a machine before it can wake the computer.
  let noRoom = true
  seen.beforeWake = () => {
    if (!noRoom) return
    noRoom = false
    throw Object.assign(new Error('no room on its host'), { code: 'HOST_SLOT_UNAVAILABLE' })
  }
  seen.money = () => money
  let settled: { kind?: string; reason?: string } = {}
  await run(
    async (scope) => {
      const child = await scope.next()
      settled = { kind: child?.kind, ...(child?.kind === 'down' ? { reason: child.reason } : {}) }
      return 'finished'
    },
    { resume: true, recoverExecutor: factory },
    runDir,
  )
  const after = seen.turns.slice(before)
  expect(new Set(seen.turns.map((turn) => `${turn.environmentId} ${turn.sessionId}`)).size).toBe(1)
  expect(new Set((await pauses(runDir)).flatMap((row) => row.moneySince ?? []))).toEqual(
    new Set([since]),
  )
  expect(settled.kind).toBe(money ? 'done' : 'down')
  if (money) expect(after).toHaveLength(1)
  else {
    // The hours before the restart count, so only the rest of the day is left.
    expect(after.length).toBeLessThan(8)
    expect(settled.reason).toContain(`since ${since}, the longest it waits`)
    expect(await standing()).toEqual([environment])
  }
})
