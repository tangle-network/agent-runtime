/**
 * #3332: a worker whose payer has no money for its turn waits a day at most, with its computer
 * asleep. The provider's state is on disk, its computers stop and start, and every wake is an hour
 * later on the run's clock. The last rows are about the computer of a worker that had finished when
 * its process died: what keeps it, and that it does not hold up the parking of its run.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AgentExactRunControlRef,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import {
  type AgentEnvironment,
  type AgentEnvironmentEvent,
  type AgentEnvironmentProvider,
  EnvironmentProviderError,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import type { SleepingEnvironment } from '../../src/runtime/environment-provider/kept-computer'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { providerAsSandboxClient } from '../../src/runtime/environment-provider/provider-sandbox-adapter'
import { RunCancellationReason } from '../../src/runtime/supervise/abortable'
import { REBUILT_COMPUTER_NOTICE } from '../../src/runtime/supervise/leaf-continuation'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import {
  RunParkedError,
  sleepScopeWait,
  withRunParking,
} from '../../src/runtime/supervise/run-parking'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, Scope, SpawnEvent, SupervisorOpts } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const HOUR = 3_600_000
const NO_MONEY =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 402) ' +
  "(upstream code balance_below_useful_answer): This key's remaining budget is below $2.4076"

const USAGE = { inputTokens: 3, outputTokens: 2 }
const BILL = {
  id: 'bill',
  type: 'usage',
  data: { usageMode: 'delta', costProvenance: 'provider-receipt' },
  usage: { ...USAGE, cost: 0.01 },
} satisfies AgentEnvironmentEvent

/** Without it Runtime has to count on frames that it did not see, so no cost is known. */
const END = { id: 'end', type: 'done', data: {} } satisfies AgentEnvironmentEvent

const TOOL_CALL = {
  type: 'message.part.updated',
  data: {
    part: {
      id: 'part-1',
      type: 'tool',
      tool: 'bash',
      callID: 'call-1',
      state: { status: 'completed', input: {}, output: 'ok' },
    },
  },
} satisfies AgentEnvironmentEvent

async function service() {
  const directory = await mkdtemp(join(tmpdir(), 'worker-waits-for-money-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const declared = await base.capabilities()
  const names = new Map<string, string>()
  const refused = new Set<string>()
  const awake = new Set<string>()
  /** The files that a computer has instead of its first ones. */
  const replaced = new Map<string, 'backup' | 'empty disk'>()
  const seen = {
    /** Whether the payer has money for the worker of this name. */
    money: (_name: string): boolean => false,
    /** What the provider answers before it starts a computer. */
    beforeWake: (): unknown => undefined,
    /** What a start finds instead of the files that the computer had. */
    comesBack: (): 'backup' | 'empty disk' | undefined => undefined,
    /** What the provider does when it is asked to stop a computer. */
    beforeSleep: (_stop: () => void, _id: string): unknown => undefined,
    /** What the provider does when it is asked to delete a computer. */
    beforeDestroy: (): unknown => undefined,
    /** The harness session in every computer, where its files can be read. */
    transcript: undefined as { path: string; content: string } | undefined,
    /** What the provider answers to a lookup, which starts no computer here. */
    beforeGet: (_id: string): unknown => undefined,
    /** What happens before the provider takes a turn of the worker of this name. */
    beforeTurn: (_name: string): unknown => undefined,
    /** What happens while the worker of this name is at work in a turn that the provider took. */
    beforeAnswer: (_name: string): unknown => undefined,
    /** The model that the operator chose for the next turn, in the session of the last one. */
    chosen: undefined as string | undefined,
    /** What happens before the provider says which model was chosen. */
    beforeModel: (_signal?: AbortSignal): unknown => undefined,
    /** Whether a computer can sleep. */
    pair: true,
    /** Whether a refused turn calls a tool before its refusal. */
    worksFirst: false,
    /** Whether the calls before the refusal were paid, and billed. */
    paidFirst: (): boolean => false,
    now: Date.now(),
    mostAwake: 0,
    turns: [] as Array<{
      name: string
      environmentId: string
      sessionId: string | undefined
      executionId: string | undefined
      model: string | undefined
      after: string | undefined
      prompt: string
    }>,
    switches: [] as string[],
    /** The files that each start had to find. */
    wanted: [] as string[],
  }
  const runs = (id: string) => {
    awake.add(id)
    seen.mostAwake = Math.max(seen.mostAwake, awake.size)
  }
  const filesOf = (id: string): string => replaced.get(id) ?? `the first files of ${id}`
  const pair = ({ id }: AgentEnvironment): Pick<SleepingEnvironment, 'sleep' | 'wake'> => ({
    sleep: async () => {
      seen.switches.push('sleep')
      const stop = () => void awake.delete(id)
      await seen.beforeSleep(stop, id)
      stop()
      return { filesystemId: filesOf(id) }
    },
    wake: async ({ filesystemId }) => {
      seen.now += HOUR
      seen.switches.push('wake')
      seen.wanted.push(filesystemId)
      const other = seen.comesBack()
      if (other !== undefined) replaced.set(id, other)
      await seen.beforeWake()
      runs(id)
      const files = filesOf(id)
      if (files === filesystemId) return { files: 'same', filesystemId }
      if (files === 'backup') return { files: 'restored', filesystemId: files }
      throw new EnvironmentProviderError('conflict', `it came back with an ${files}`)
    },
  })
  /** The two calls that list and read a harness session. */
  const filesWith = ({ path, content }: { path: string; content: string }) => ({
    exec: async (command: string) =>
      command.includes('opencode export')
        ? { stdout: 'done\n', exitCode: 0 }
        : { stdout: `${content.length}\t${path}\n`, exitCode: 0 },
    read: async () => content,
  })
  /** A session in which the operator chose a model for its next turn. */
  const modelChange = (model: string) => ({
    async modelChangeCapability(run: AgentExactRunControlRef, options?: { signal?: AbortSignal }) {
      await seen.beforeModel(options?.signal)
      const boundary = 'next_turn' as const
      const request = { operationId: `choose ${model}`, run, modelChange: { model, boundary } }
      const requestDigest = canonicalCandidateDigest(request)
      const acknowledgement = { ...request, status: 'queued' as const, requestDigest }
      return { run, boundary, selection: { request, acknowledgement } }
    },
  })
  const wrap = (environment: AgentEnvironment) => ({
    ...environment,
    ...(seen.pair ? pair(environment) : {}),
    ...(seen.transcript && filesWith(seen.transcript)),
    ...(seen.chosen && {
      capabilities: {
        ...declared,
        retainedControl: { ...declared.retainedControl!, previousRun: true },
      },
    }),
    dispatch: async (turn: Parameters<NonNullable<AgentEnvironment['dispatch']>>[0]) => {
      if (!awake.has(environment.id)) throw new Error('a turn was sent to a sleeping computer')
      const name = names.get(environment.id)!
      const { sessionId, executionId, model, previousRun } = turn
      const after = previousRun?.executionId
      const prompt = String(turn.prompt)
      const environmentId = environment.id
      seen.turns.push({ name, environmentId, sessionId, executionId, model, after, prompt })
      await seen.beforeTurn(name)
      const sent = await environment.dispatch!(turn)
      if (!seen.money(name)) refused.add(sent.controlRef!.executionId!)
      return sent
    },
    session: (...args: Parameters<NonNullable<AgentEnvironment['session']>>) => {
      const session = environment.session!(...args)
      const noMoney = refused.has(args[1]?.controlRef?.executionId ?? '')
      const name = names.get(environment.id)!
      return {
        ...session,
        ...(seen.chosen && modelChange(seen.chosen)),
        // Only a turn that ran has a bill. A refused one reports no usage at all, and its model
        // says nothing unless calls before the refused one were paid.
        async *events(...options: Parameters<typeof session.events>) {
          await seen.beforeAnswer(name)
          for await (const event of session.events(...options))
            if (!noMoney || event.type === 'status') yield event
          if (!noMoney || seen.paidFirst()) yield BILL
          else if (seen.worksFirst) yield TOOL_CALL
          yield END
        },
        result: async () => {
          await seen.beforeAnswer(name)
          return {
            ...(await session.result()),
            ...(noMoney ? { success: false, error: NO_MONEY } : { usage: USAGE }),
          }
        },
      }
    },
    destroy: async () => {
      seen.switches.push('destroy')
      await seen.beforeDestroy()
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
      await seen.beforeGet(id)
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
  return { directory, seen, awake, provider, factory, worker, run, pauses, standing, wakes }
}

const isSettled = (row: string): boolean => row.includes('"kind":"settled"')
const budget = { maxIterations: 1, maxTokens: 50 }
const until = async (met: () => boolean): Promise<void> => {
  while (!met()) await new Promise((resolve) => setTimeout(resolve, 2))
}
/** An answer that does not come before the run stops. */
const unanswered = (signal?: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason))
  })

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
  expect(waiting?.note).toContain('Its computer starts for the next try')
  expect(waiting?.stalled).toBe(false)
  const rows = await pauses()
  expect(rows[0]!.note).toContain("Waiting for the payer's money since")
  // Two short pauses, the stop asked for, the stop confirmed, the start asked for.
  expect(rows.slice(0, 5).map((row) => row.keptEnvironment?.state)).toEqual([
    undefined,
    undefined,
    undefined,
    'stopped',
    undefined,
  ])
  expect(rows[3]!.note).toContain('Its computer sleeps with its files')
  // The confirmed stop names the files. Each later row keeps that name, and each start uses it.
  const [files] = seen.wanted
  expect(rows.map((row) => row.files)).toEqual(
    rows.map((_, index) => (index < 3 ? undefined : { filesystemId: files })),
  )
  expect(new Set(seen.wanted).size).toBe(1)
  expect(new Set(rows.map((row) => row.moneySince)).size).toBe(1)
  expect(rows.map((row) => row.cause)).toContainEqual(expect.stringContaining('no room'))
})

it.each([
  // No model ran before the refusal, so the missing bill is a known zero.
  { refusedTurn: 'says nothing', worksFirst: false, limit: 'open' },
  // Calls before the refused one were paid, and nobody said how much.
  { refusedTurn: 'calls a tool first', worksFirst: true, limit: 'closed' },
])('a refused turn that $refusedTurn leaves the dollar limit $limit', async (refusal) => {
  const { seen, worker, run, wakes } = await service()
  seen.worksFirst = refusal.worksFirst
  seen.money = () => wakes() > 0
  let stop: string | undefined
  const result = await run(
    async (scope) => {
      scope.spawn(worker('poor'), 'task', { budget: { ...budget, maxUsd: 0.4 } })
      expect((await scope.next())?.kind).toBe('done')
      stop = scope.budget.usdStop
      return 'finished'
    },
    { budget: { maxIterations: 99, maxTokens: 1_000, maxUsd: 1 } },
  )
  expect(stop === undefined ? 'open' : 'closed').toBe(refusal.limit)
  expect(result.spentTotal.usd).toBeCloseTo(0.01, 5)
})

it('asks for the stop again after a wake that started the computer and then failed', async () => {
  const { seen, awake, worker, run, wakes } = await service()
  const running: number[] = []
  let environment = ''
  seen.money = () => wakes() > 1
  seen.beforeWake = () => {
    environment ||= seen.turns[0]!.environmentId
    if (wakes() > 1) return
    awake.add(environment)
    throw new Error('it did not become ready in time')
  }
  seen.beforeSleep = () => void running.push(awake.size)
  let kind: string | undefined
  await run(async (scope) => {
    scope.spawn(worker('poor'), 'task', { budget })
    kind = (await scope.next())?.kind
    return 'finished'
  })
  expect(kind).toBe('done')
  expect(seen.switches).toEqual(['sleep', 'wake', 'sleep', 'wake', 'destroy'])
  // Both stops met a computer that ran.
  expect(running).toEqual([1, 1])
})

it('wakes a computer whose stop was not confirmed before it sends a turn', async () => {
  const { seen, worker, run, wakes } = await service()
  seen.money = () => wakes() > 0
  seen.beforeSleep = (stop) => {
    if (seen.switches.length > 1) return
    // It stops all the same, only its answer is lost, and with it the name of its files.
    stop()
    throw new Error('the connection was lost')
  }
  let kind: string | undefined
  await run(async (scope) => {
    scope.spawn(worker('poor'), 'task', { budget })
    kind = (await scope.next())?.kind
    return 'finished'
  })
  // A turn to a stopped computer throws here.
  expect(kind).toBe('done')
  expect(seen.switches).toEqual(['sleep', 'sleep', 'wake', 'destroy'])
})

it('ends after a day without money, with its files in a computer that sleeps', async () => {
  const { directory, seen, awake, worker, factory, run, pauses, standing } = await service()
  const stopped = join(directory, 'stopped')
  let reason = ''
  await run(async (scope) => {
    scope.spawn(worker('poor'), 'task', { budget })
    const settled = await scope.next()
    if (settled?.kind === 'down') reason = settled.reason
    await cp(join(directory, 'run'), stopped, { recursive: true })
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

  // A resume with one place starts another worker, and does not delete the environment for it.
  seen.money = () => true
  let next: string | undefined
  await run(
    async (scope) => {
      scope.spawn(worker('other'), 'task', { label: 'other', budget })
      // The settlement of the worker that ended may come once more.
      for (let one = await scope.next(); one !== null; one = await scope.next())
        if (one.handle.label === 'other') next = one.kind
      return 'finished'
    },
    { resume: true, recoverExecutor: factory, environmentPlaces: 1 },
    stopped,
  )
  expect(next).toBe('done')
  expect(await standing()).toEqual([environment])
  expect(seen.turns).toHaveLength(28)

  // Nor does a resume of a process that died before it recorded that this worker had ended.
  const file = join(directory, 'run', 'spawn-journal.jsonl')
  const rows = (await readFile(file, 'utf8')).split('\n')
  await writeFile(file, rows.slice(0, rows.findIndex(isSettled)).concat('').join('\n'))
  await run(async () => 'finished', { resume: true, recoverExecutor: factory })
  const settled = (await createFileRunContext(join(directory, 'run')).journal.loadTree('root'))!
  expect(settled).toContainEqual(expect.objectContaining({ kind: 'settled', status: 'down' }))
  expect(await standing()).toEqual([environment])
})

it('ends after an hour where its computer cannot sleep, and deletes it', async () => {
  const { seen, worker, run, standing } = await service()
  seen.pair = false
  let free!: () => void
  const freed = new Promise<void>((resolve) => {
    free = resolve
  })
  seen.money = (name) => name === 'other'
  let atWork = false
  seen.beforeAnswer = (name) => {
    if (name !== 'other') return undefined
    atWork = true
    return freed
  }
  seen.beforeTurn = (name) => {
    if (name === 'poor') seen.now += HOUR / 3
  }
  let reason = ''
  let left: string[] = []
  await run(async (scope) => {
    // While this one is at work, its money can still come back, so the refusals alone end nothing.
    scope.spawn(worker('other'), 'task', { budget })
    // Until the provider took its turn it still waits for a machine, and holds no money.
    await until(() => atWork)
    scope.spawn(worker('poor'), 'task', { budget })
    const settled = await scope.next()
    if (settled?.kind === 'down') reason = settled.reason
    left = await standing()
    free()
    await scope.next()
    return 'finished'
  })
  expect(reason).toContain('waiting there costs money. Its computer and its files are deleted')
  // The first refusal, and one at each third of the hour.
  expect(seen.turns.filter(({ name }) => name === 'poor')).toHaveLength(4)
  expect(left).toEqual([seen.turns[0]!.environmentId])
})

it('counts that hour on over a restart', async () => {
  const { directory, seen, factory, worker, run, standing } = await service()
  const process = new AbortController()
  let asking = false
  seen.pair = false
  seen.chosen = 'offline/chosen-model'
  seen.beforeModel = (signal) => {
    asking = true
    return unanswered(signal)
  }
  const before = run(
    async (scope) => {
      scope.spawn(worker('poor'), 'task', { budget })
      await scope.next()
      return 'finished'
    },
    { retainedAtSettlement: 'keep', signal: process.signal },
  )
  await until(() => asking)
  const runDir = join(directory, 'killed')
  await cp(join(directory, 'run'), runDir, { recursive: true })
  process.abort(new Error('the process stops'))
  await before.catch(() => undefined)
  seen.chosen = undefined
  seen.now += HOUR
  let reason = ''
  let left: string[] = []
  await run(
    async (scope) => {
      const settled = await scope.next()
      if (settled?.kind === 'down') reason = settled.reason
      left = await standing()
      return 'finished'
    },
    { resume: true, recoverExecutor: factory },
    runDir,
  )
  expect(reason).toContain('waiting there costs money. Its computer and its files are deleted')
  // The restart tries once more, and its hour is over.
  expect(seen.turns).toHaveLength(2)
  expect(left).toEqual([])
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

it('offers the pair of its provider through the Sandbox client port', async () => {
  const { awake, provider } = await service()
  const client = providerAsSandboxClient(provider, {
    defaults: { profile: testAgentProfile('boxed') },
  })
  const box = await client.create({ idempotencyKey: 'boxed' })
  await box.stop()
  expect([box.status, awake.size]).toEqual(['stopped', 0])
  await box.resume()
  expect([box.status, awake.size]).toEqual(['running', 1])
})

it.each([
  { lookup: 'answers', status: undefined, code: '' },
  { lookup: 'is down once', status: 503, code: 'UNAVAILABLE' },
  // A provider that starts the computer to answer a lookup has the payer pay for it.
  { lookup: 'is refused for money', status: 402, code: 'INSUFFICIENT_BALANCE' },
])('starts no computer beyond its places after a restart: a lookup $lookup', async (refusal) => {
  const { directory, seen, awake, factory, worker, run, wakes } = await service()
  const names = ['one', 'two', 'three']
  const process = new AbortController()
  // One hangs in its start, and the others sleep.
  seen.beforeWake = () => new Promise(() => {})
  const before = run(
    async (scope) => {
      for (const name of names) scope.spawn(worker(name), 'task', { label: name, budget })
      await scope.next()
      return 'finished'
    },
    { retainedAtSettlement: 'keep', signal: process.signal, environmentPlaces: 1 },
  )
  await until(() => wakes() === 1)
  expect(seen.switches).toEqual(['sleep', 'sleep', 'sleep', 'wake'])
  expect(awake.size).toBe(0)
  const runDir = join(directory, 'killed')
  await cp(join(directory, 'run'), runDir, { recursive: true })
  process.abort(new Error('the process stops'))
  await before.catch(() => undefined)
  seen.mostAwake = 0
  seen.money = () => true
  seen.beforeWake = () => undefined
  const ended: Array<string | undefined> = []
  let first: string | undefined
  let refused = 0
  seen.beforeGet = (id) => {
    first ??= id
    // Without money for the first worker, both others have to end before it goes on.
    const refuses = refusal.status === 402 ? ended.length < 2 : refusal.status && refused === 0
    if (id !== first || !refuses) return
    refused += 1
    throw Object.assign(new Error('refused'), { status: refusal.status, code: refusal.code })
  }
  await run(
    async (scope) => {
      for (let next = await scope.next(); next !== null; next = await scope.next())
        ended.push(next.kind)
      return 'finished'
    },
    { resume: true, recoverExecutor: factory, environmentPlaces: 1, workerSlots: 1 },
    runDir,
  )
  expect(ended).toEqual(['done', 'done', 'done'])
  expect(refused > 0).toBe(refusal.status !== undefined)
  expect(seen.mostAwake).toBe(1)
})

it.each([
  { stop: 'was not due yet', due: false, error: undefined },
  { stop: 'was not asked for yet', due: true, error: undefined },
  { stop: 'had failed', due: true, error: new Error('the provider could not stop it') },
  {
    stop: 'was refused for money',
    due: true,
    error: Object.assign(new Error('refused'), { status: 402, code: 'INSUFFICIENT_BALANCE' }),
  },
])('frees no place of a computer that still runs after a restart: its stop $stop', async (row) => {
  const { directory, seen, awake, factory, worker, run, pauses } = await service()
  const process = new AbortController()
  const never = () => new Promise(() => {})
  const reached = new Set<string>()
  // The first short pause is over, and the process dies before the next turn's input is written.
  if (!row.due) seen.chosen = 'offline/chosen-model'
  seen.beforeModel = (signal) => {
    reached.add(`model ${reached.size}`)
    return unanswered(signal)
  }
  seen.beforeSleep = (_stop, id) => {
    reached.add(id)
    // The row is written, and the process dies before the provider stops the computer.
    if (row.error === undefined) return never()
    throw row.error
  }
  seen.beforeWake = never
  const before = run(
    async (scope) => {
      for (const label of ['one', 'two']) scope.spawn(worker(label), 'task', { label, budget })
      await scope.next()
      return 'finished'
    },
    { retainedAtSettlement: 'keep', signal: process.signal },
  )
  // Past a stop that failed, each worker has gone on to its next try.
  await until(() => reached.size === 2 && (!row.error || seen.switches.length > 3))
  const runDir = join(directory, 'killed')
  await cp(join(directory, 'run'), runDir, { recursive: true })
  process.abort(new Error('the process stops'))
  await before.catch(() => undefined)
  expect(awake.size).toBe(2)
  // So no row says that a computer sleeps.
  expect((await pauses(runDir)).filter((pause) => pause.keptEnvironment)).toEqual([])
  const environments = new Set(seen.turns.map((turn) => turn.environmentId))
  const asked = seen.switches.length
  seen.mostAwake = 0
  seen.money = () => true
  seen.chosen = undefined
  seen.beforeSleep = () => undefined
  seen.beforeWake = () => undefined
  const ended: string[] = []
  await run(
    async (scope) => {
      scope.spawn(worker('three'), 'task', { label: 'three', budget })
      for (let next = await scope.next(); next !== null; next = await scope.next())
        ended.push(`${next.handle.label} ${next.kind}`)
      return 'finished'
    },
    { resume: true, recoverExecutor: factory, environmentPlaces: 1, workerSlots: 1 },
    runDir,
  )
  // Both are stopped before the one place is free, and no start meets another computer that runs.
  expect(seen.switches.slice(asked, asked + 2)).toEqual(['sleep', 'sleep'])
  expect(seen.mostAwake).toBe(1)
  expect(ended.sort()).toEqual(['one done', 'three done', 'two done'])
  // Each went on in its own environment, so the resume had deleted neither.
  const after = seen.turns.slice(-3).filter(({ name }) => name !== 'three')
  expect(new Set(after.map((turn) => turn.environmentId))).toEqual(environments)
})

it.each([
  { stop: 'dies while the computer sleeps', asks: false },
  { stop: 'stops while it asks for the model', asks: true },
])('runs on the model that was chosen during the wait: the process $stop', async ({ asks }) => {
  const { directory, seen, factory, worker, run, wakes } = await service()
  const process = new AbortController()
  let asking = false
  seen.beforeWake = () => {
    if (!asks) return new Promise(() => {})
    seen.chosen = 'offline/chosen-model'
    return undefined
  }
  seen.beforeModel = (signal) => {
    asking = true
    return unanswered(signal)
  }
  let runDir = join(directory, 'run')
  const before = run(
    async (scope) => {
      scope.spawn(worker('poor'), 'task', { budget })
      await scope.next()
      return 'finished'
    },
    { retainedAtSettlement: 'keep', signal: process.signal },
  )
  await until(() => (asks ? asking : wakes() === 1))
  if (!asks) {
    await cp(runDir, join(directory, 'killed'), { recursive: true })
    runDir = join(directory, 'killed')
  }
  process.abort(new Error('the process stops'))
  await before.catch(() => undefined)
  const refused = seen.turns.at(-1)!
  seen.chosen = 'offline/chosen-model'
  seen.money = () => true
  seen.beforeWake = () => undefined
  seen.beforeModel = () => undefined
  let kind: string | undefined
  await run(
    async (scope) => {
      kind = (await scope.next())?.kind
      return 'finished'
    },
    { resume: true, recoverExecutor: factory },
    runDir,
  )
  expect(kind).toBe('done')
  // The same conversation, on the chosen model, and the provider can check which run chose it.
  expect(seen.turns.at(-1)).toMatchObject({
    environmentId: refused.environmentId,
    sessionId: refused.sessionId,
    model: 'offline/chosen-model',
    after: refused.executionId,
  })
})

/** Run one worker until `reached`, copy what a process that dies there leaves, and stop it. */
async function killed(
  { directory, worker, run }: Awaited<ReturnType<typeof service>>,
  reached: () => boolean,
): Promise<string> {
  const process = new AbortController()
  const before = run(
    async (scope) => {
      scope.spawn(worker('poor'), 'task', { budget })
      await scope.next()
      return 'finished'
    },
    { retainedAtSettlement: 'keep', signal: process.signal },
  )
  await until(reached)
  const runDir = join(directory, 'killed')
  await cp(join(directory, 'run'), runDir, { recursive: true })
  process.abort(new Error('the process stops'))
  await before.catch(() => undefined)
  return runDir
}

it.each([
  { process: 'goes on', wanted: ['first', 'backup'] },
  // Nothing says yet that it was rebuilt, and the next stop names the files of the backup.
  { process: 'dies during the start', wanted: ['first', 'first'] },
  { process: 'dies before the next input', wanted: ['first', 'backup'] },
])('tells the worker once that its computer was rebuilt: the process $process', async (row) => {
  const waiting = await service()
  const { seen, factory, worker, run, pauses, wakes } = waiting
  let restarted = false
  let asking = false
  seen.money = () => wakes() > 1
  seen.comesBack = () => (wakes() === 1 ? 'backup' : undefined)
  seen.beforeWake = () => {
    if (row.process === 'dies during the start' && !restarted) return unanswered()
    if (row.process === 'dies before the next input') seen.chosen = 'offline/chosen-model'
    return undefined
  }
  seen.beforeModel = (signal) => {
    asking = true
    return restarted ? undefined : unanswered(signal)
  }
  let options: Partial<SupervisorOpts> = {}
  let runDir: string | undefined
  if (row.process !== 'goes on') {
    const starts = row.process === 'dies during the start'
    runDir = await killed(waiting, () => (starts ? wakes() === 1 : asking))
    restarted = true
    options = { resume: true, recoverExecutor: factory }
  }
  let kind: string | undefined
  await run(
    async (scope) => {
      if (!restarted) scope.spawn(worker('poor'), 'task', { budget })
      kind = (await scope.next())?.kind
      return 'finished'
    },
    options,
    runDir,
  )
  expect(kind).toBe('done')
  const first = `the first files of ${seen.turns[0]!.environmentId}`
  expect(seen.wanted).toEqual(row.wanted.map((files) => (files === 'first' ? first : files)))
  // The first turn after the rebuild begins with it, and no other.
  const told = seen.turns.map(({ prompt }) => prompt.startsWith(`${REBUILT_COMPUTER_NOTICE} Your`))
  expect(told).toEqual([false, false, false, true, ...(restarted ? [] : [false])])
  const rows = await pauses(runDir)
  expect(rows.find((pause) => pause.note?.includes('was rebuilt from a backup'))?.files).toEqual({
    filesystemId: 'backup',
    restored: true,
  })
})

it.each([
  { process: 'goes on', restarts: false },
  { process: 'dies during the start', restarts: true },
])('ends at once when the computer has other files: the process $process', async ({ restarts }) => {
  const waiting = await service()
  const { seen, awake, factory, worker, run, pauses, standing, wakes } = waiting
  seen.comesBack = () => 'empty disk'
  let runDir: string | undefined
  if (restarts) {
    seen.beforeWake = () => unanswered()
    runDir = await killed(waiting, () => wakes() === 1)
    seen.beforeWake = () => undefined
  }
  // There is money now, so only the files keep the next turn back.
  seen.money = () => wakes() > 0
  const asked = seen.switches.length
  let reason = ''
  await run(
    async (scope) => {
      if (!restarts) scope.spawn(worker('poor'), 'task', { budget })
      const settled = await scope.next()
      if (settled?.kind === 'down') reason = settled.reason
      return 'finished'
    },
    restarts ? { resume: true, recoverExecutor: factory } : {},
    runDir,
  )
  const { environmentId } = seen.turns[0]!
  expect(reason).toContain('did not come back with the files it had when it stopped')
  expect(reason).toContain('it came back with an empty disk')
  // Three refused turns and no other. The computer is stopped again, and stays with its owner.
  expect(seen.turns).toHaveLength(3)
  expect(seen.switches.slice(asked)).toEqual(['sleep', 'wake', 'sleep'])
  expect(awake.size).toBe(0)
  expect(await standing()).toEqual([environmentId])
  const last = (await pauses(runDir)).at(-1)!
  expect(last.note).toContain(`kept in environment ${environmentId}`)
  expect(last.keptEnvironment?.state).toBe('left')
})

it('ends for good when its computer was deleted while no process ran', async () => {
  const waiting = await service()
  const { seen, provider, factory, worker, run, standing, wakes } = waiting
  // Its first turn was paid in part, and the process dies as the computer is asked to start.
  seen.paidFirst = () => seen.turns.length === 1
  seen.beforeWake = () => unanswered()
  const runDir = await killed(waiting, () => wakes() === 1)
  for (const id of await standing()) await (await provider.get!(id))!.destroy!()
  seen.money = () => true
  const ended: unknown[] = []
  await run(
    async (scope) => {
      const settled = await scope.next()
      ended.push(settled?.kind, settled?.kind === 'down' && settled.retainedExecution)
      // Its place is free again.
      scope.spawn(worker('other'), 'task', { label: 'other', budget })
      ended.push((await scope.next())?.kind)
      return 'finished'
    },
    { resume: true, recoverExecutor: factory, environmentPlaces: 1 },
    runDir,
  )
  // Nothing of it is left open for a later resume.
  expect(ended).toEqual(['down', undefined, 'done'])
  expect(seen.turns.map(({ name }) => name)).toEqual(['poor', 'poor', 'poor', 'other'])
  const events = (await createFileRunContext(runDir).journal.loadTree('root'))!
  const end = events.find((event) => event.kind === 'settled' && event.status === 'down')
  if (end?.kind !== 'settled') throw new Error('the end of the worker was not recorded')
  expect(end.reason).toContain('is gone at its provider')
  // What it had paid is known in full, and is no lower bound.
  expect(end.spent).toMatchObject({ iterations: 1, usd: 0.01, tokens: { input: 3, output: 2 } })
  expect([end.spent.usdKnown, end.spent.tokensKnown]).not.toContain(false)
})

/** What a process leaves that dies as it deletes the computer of a worker with a saved result. */
async function diedInRelease({
  directory,
  seen,
  worker,
  run,
  standing,
}: Awaited<ReturnType<typeof service>>) {
  const runDir = join(directory, 'killed')
  const refuse = (): never => {
    throw Object.assign(new Error('503: try again'), { name: 'ServerError', status: 503 })
  }
  seen.money = () => true
  seen.beforeDestroy = async () => {
    seen.beforeDestroy = refuse
    await cp(join(directory, 'run'), runDir, { recursive: true })
    refuse()
  }
  await run(
    async (scope) => {
      scope.spawn(worker('finished'), 'task', { budget })
      await scope.next()
      return 'finished'
    },
    { teardownConfirmMs: 0 },
  )
  const [environmentId] = await standing()
  if (environmentId === undefined) throw new Error('the computer is gone')
  const events = (await createFileRunContext(runDir).journal.loadTree('root')) ?? []
  const spawned = events.find(({ id }) => id !== 'root')
  if (spawned?.kind !== 'spawned') throw new Error('the worker was not recorded')
  expect(events).toContainEqual(
    expect.objectContaining({ kind: 'execution-result', id: spawned.id }),
  )
  expect(events).not.toContainEqual(expect.objectContaining({ kind: 'teardown-confirmed' }))
  return { runDir, environmentId, spawned, refuse }
}

const keepers = [
  { keeper: 'nothing', kept: false },
  { keeper: 'a record that it is the only copy of a workspace', kept: true },
  { keeper: 'a close that left its agent in doubt', kept: true },
  { keeper: 'a workspace without a verified copy', kept: true },
  { keeper: 'a later worker that continues in it', kept: true },
  { keeper: 'a worker that left it with its files', kept: true },
  { keeper: 'a wait for money in a cancelled run', kept: true },
] as const

it.each(keepers)('after a restart, $keeper keeps a computer', async ({ keeper, kept }) => {
  const host = await service()
  const { runDir, environmentId, spawned } = await diedInRelease(host)
  const { seen, run, factory, standing } = host
  const { id, label, runtime } = spawned
  const { journal } = createFileRunContext(runDir)
  const provider = (await journal.loadTree('root'))!.flatMap((event) =>
    event.kind === 'execution-admitted' && event.admission.phase === 'environment'
      ? [event.admission.provider]
      : [],
  )[0]!
  const at = new Date(seen.now).toISOString()
  const pause = {
    kind: 'paused' as const,
    id,
    attempt: 1,
    signal: '402',
    cause: NO_MONEY,
    attemptMs: 0,
    pauseMs: 0,
    madeProgress: false,
    seq: 0,
    at,
  }
  const rows: Partial<Record<(typeof keepers)[number]['keeper'], SpawnEvent>> = {
    'a record that it is the only copy of a workspace': {
      kind: 'teardown-unconfirmed',
      id,
      label,
      runtime,
      status: 'done',
      kept: [{ provider, environmentId, keptFor: 'evidence' }],
      seq: 0,
      at,
    },
    'a close that left its agent in doubt': {
      kind: 'environment-teardown',
      id,
      provider,
      environmentId,
      destroyed: false,
      stopUnproven: true,
      seq: 0,
      at,
    },
    'a later worker that continues in it': {
      ...spawned,
      id: 'root:s1',
      attemptId: 'root:s1:attempt',
      continues: { ofWorker: id, environmentId },
      seq: spawned.seq + 1,
    },
    'a worker that left it with its files': {
      ...pause,
      keptEnvironment: { provider, environmentId, state: 'left' },
    },
    'a wait for money in a cancelled run': { ...pause, moneySince: at },
  }
  const row = rows[keeper]
  if (row !== undefined) await journal.appendEvent('root', row)
  if (keeper === 'a workspace without a verified copy') {
    const file = join(runDir, 'spawn-journal.jsonl')
    const input = '"kind":"execution-input",'
    const text = await readFile(file, 'utf8')
    expect(text.split(input)).toHaveLength(2)
    await writeFile(file, text.replace(input, `${input}"workspaceRetention":true,`))
  }
  seen.beforeDestroy = () => undefined
  const cancelled = new RunCancellationReason('signal', 'the run is cancelled')
  await run(
    async () => 'finished',
    {
      resume: true,
      recoverExecutor: factory,
      ...(keeper === 'a wait for money in a cancelled run'
        ? { signal: AbortSignal.abort(cancelled) }
        : {}),
    },
    runDir,
  )
  expect(await standing()).toEqual(kept ? [environmentId] : [])
})

it.each([
  { provider: 'deletes a left computer at the next try', refuses: false },
  { provider: 'still does not delete a left computer', refuses: true },
])('a run parks when the provider $provider', async ({ refuses }) => {
  const host = await service()
  const { runDir, environmentId, spawned, refuse } = await diedInRelease(host)
  const { seen, run, factory, standing } = host
  const context = createFileRunContext(runDir)
  const released = async () =>
    (await context.journal.loadTree('root'))!.some(
      ({ kind, id }) => kind === 'teardown-confirmed' && id === spawned.id,
    )
  seen.beforeDestroy = refuse
  let tries = 0
  const ended = await withRunParking(
    { afterMs: 20 },
    undefined,
    'root',
    context.journal,
    Date.now,
    undefined,
    () =>
      run(
        async (scope) => {
          const left = () => scope.workerCapacity.unconfirmed.find(({ id }) => id === spawned.id)
          await until(() => left()?.attempts === 1)
          tries = seen.switches.length
          if (!refuses) seen.beforeDestroy = () => undefined
          await sleepScopeWait(scope, HOUR, scope.signal, 'paused-root')
          return 'did not park'
        },
        {
          ...context,
          now: Date.now,
          signal: AbortSignal.timeout(5_000),
          resume: true,
          recoverExecutor: factory,
        },
        runDir,
      ),
  ).catch((error: unknown) => error)
  expect(ended).toBeInstanceOf(RunParkedError)
  // It was asked for once more before the run parked, and the journal says what came of it.
  expect(seen.switches.length).toBeGreaterThan(tries)
  expect(await standing()).toEqual(refuses ? [environmentId] : [])
  expect(await released()).toBe(!refuses)
  // The process that wakes the run asks again.
  seen.beforeDestroy = () => undefined
  await run(async () => 'finished', { resume: true, recoverExecutor: factory }, runDir)
  expect(await standing()).toEqual([])
  expect(await released()).toBe(true)
})

it('a wait ends at its own time while the provider still owes an answer', async () => {
  const host = await service()
  const { runDir, spawned, refuse } = await diedInRelease(host)
  const { seen, run, factory } = host
  const context = createFileRunContext(runDir)
  seen.beforeDestroy = refuse
  let answer!: () => void
  const silence = new Promise<void>((resolve) => {
    answer = resolve
  })
  const steps: string[] = []
  let asks = 0
  await withRunParking(
    { afterMs: 20 },
    undefined,
    'root',
    context.journal,
    Date.now,
    undefined,
    () =>
      run(
        async (scope) => {
          const left = () => scope.workerCapacity.unconfirmed.find(({ id }) => id === spawned.id)
          await until(() => left()?.attempts === 1)
          const tries = seen.switches.length
          seen.beforeDestroy = () => silence.then(refuse)
          const cancelled = new AbortController()
          const wait = sleepScopeWait(scope, HOUR, cancelled.signal, 'paused-root')
          await until(() => seen.switches.length > tries)
          cancelled.abort()
          await wait
          steps.push('cancelled')
          await sleepScopeWait(scope, 200, scope.signal, 'paused-root')
          if (!scope.signal.aborted) steps.push('its own time')
          answer()
          await until(() => left()?.attempts === 2)
          // Both waits shared one ask, so its answer leaves none behind.
          await new Promise((resolve) => setTimeout(resolve, 100))
          asks = seen.switches.length - tries
          seen.beforeDestroy = () => undefined
          return 'finished'
        },
        {
          ...context,
          now: Date.now,
          signal: AbortSignal.timeout(5_000),
          resume: true,
          recoverExecutor: factory,
        },
        runDir,
      ),
  )
  expect(steps).toEqual(['cancelled', 'its own time'])
  expect(asks).toBe(1)
})

it.each([
  { before: 'could not be read', readable: false, statuses: ['unavailable', 'available'] },
  { before: 'was saved', readable: true, statuses: ['available'] },
])('a release saves a transcript that is missing: it $before', async ({ readable, statuses }) => {
  const transcript = {
    path: '/home/agent/.local/share/opencode/storage/session/ses_worker.json',
    content: '{"id":"ses_worker","parts":["the work of the finished worker"]}',
  }
  const host = await service()
  const { seen, run, factory, standing } = host
  if (readable) seen.transcript = transcript
  const { runDir, spawned } = await diedInRelease(host)
  const recorded = async () => {
    const { journal, blobs } = createFileRunContext(runDir)
    const rows = ((await journal.loadTree('root')) ?? []).filter(({ id }) => id === spawned.id)
    const evidence = rows.flatMap((row) => (row.kind === 'execution-evidence' ? [row.outRef] : []))
    const records = (await Promise.all(evidence.map((ref) => blobs.get(ref)))) as Array<{
      harnessTranscript: { status: string; transcriptRef?: string }
    }>
    return records.map(({ harnessTranscript }) => harnessTranscript)
  }
  expect((await recorded()).map(({ status }) => status)).toEqual(statuses.slice(0, 1))
  seen.transcript = transcript
  seen.beforeDestroy = () => undefined
  await run(async () => 'finished', { resume: true, recoverExecutor: factory }, runDir)
  // The environment is gone, so what this row names is all that is left of the session.
  expect(await standing()).toEqual([])
  const after = await recorded()
  expect(after.map(({ status }) => status)).toEqual(statuses)
  const saved = await createFileRunContext(runDir).blobs.get(after.at(-1)!.transcriptRef!)
  expect(JSON.stringify(saved)).toContain('ses_worker')
})
