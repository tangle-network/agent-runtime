/**
 * A manager gives a finished worker its work back. The worker's computer stopped meanwhile with its
 * files, and a new worker goes on in it, in the same conversation. The computer ends with whoever
 * could still have called the worker back.
 */
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import type { SettledWorker } from '../../src/mcp/tools/coordination-contracts'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { REBUILT_COMPUTER_NOTICE } from '../../src/runtime/supervise/leaf-continuation'
import type { SupervisorOpts } from '../../src/runtime/supervise/types'
import { compileFixture } from '../helpers/compile-fixture'
import { perWorker, sleepingComputers, workerProfile } from '../helpers/sleeping-computers'

let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/returned-worker-child.ts')
}, 60_000)
afterAll(async () => {
  await fixture?.dispose()
})

type Reply = Record<string, unknown> & { workerId: string }
type Call = (name: string, args: object) => Promise<Reply>

const until = async (met: () => boolean): Promise<void> => {
  while (!met()) await new Promise((resolve) => setTimeout(resolve, 2))
}

async function freshDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'returned-worker-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function manager() {
  const { service, context, makeWorkerAgent, run } = sleepingComputers(await freshDirectory())
  return {
    service,
    manage: (
      act: (call: Call, next: () => Promise<SettledWorker>) => Promise<unknown>,
      options?: Partial<SupervisorOpts>,
    ) =>
      run(async (scope) => {
        const { tools, settled, awaitWake } = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent,
          perWorker,
        })
        const wait = { signal: scope.signal, heartbeatMs: 60_000, debounceMs: 0 }
        let read = 0
        return await act(
          async (name, args) =>
            (await tools.find((tool) => tool.name === name)!.handler(args)) as Reply,
          async () => {
            while (settled().length <= read)
              if ((await awaitWake(wait)) === undefined && settled().length <= read)
                throw new Error('no worker is left to wait for')
            return settled()[read++]!
          },
        )
      }, options),
  }
}

const states = (service: ReturnType<typeof sleepingComputers>['service']): string[] =>
  Object.values(service.computers()).map(({ name, state }) => `${name} ${state}`)

it('goes on in the same computer and conversation, which cost no place meanwhile', async () => {
  const { service, manage } = await manager()
  const stop = Promise.withResolvers<void>()
  service.beforeSleep = (name) => (name === 'writer' ? stop.promise : undefined)
  const replies: Record<string, Reply> = {}
  await manage(
    async (call, next) => {
      const profile = workerProfile('writer')
      const first = await call('spawn_worker', { profile, task: 'Write it.' })
      // The result is here before the computer stopped.
      expect(await next()).toMatchObject({ status: 'done', id: first.workerId })
      expect(states(service)).toEqual(['writer running'])

      // The only place comes free with the stop, so another worker runs while this one sleeps.
      const otherProfile = workerProfile('other')
      const other = await call('spawn_worker', { profile: otherProfile, task: 'Something else.' })
      stop.resolve()
      expect(await next()).toMatchObject({ status: 'done', id: other.workerId })

      const instruction = 'Shorten it.'
      replies.returned = await call('steer_agent', { workerId: first.workerId, instruction })
      const second = replies.returned.workerId
      expect(await next()).toMatchObject({ status: 'done', id: second })
      expect(replies.returned).toMatchObject({
        resumed: 'continued',
        priorWorkerId: first.workerId,
      })
      expect(second).not.toBe(first.workerId)

      replies.again = await call('steer_agent', { workerId: first.workerId, instruction })
      expect(replies.again).toMatchObject({ delivered: false, continuedBy: second })

      // The manager needs it no longer.
      expect(await call('cancel_worker', { workerId: second })).toMatchObject({ released: true })
      expect(states(service).filter((line) => line.startsWith('writer'))).toEqual([])
      return 'finished'
    },
    { environmentPlaces: 1, workerSlots: 1 },
  )
  expect(service.mostRunning).toBe(1)
  const [first, second, ...more] = service.turns().filter(({ name }) => name === 'writer')
  expect(more).toEqual([])
  expect(second).toMatchObject({
    prompt: 'Shorten it.',
    environmentId: first!.environmentId,
    sessionId: first!.sessionId,
    after: first!.executionId,
  })
  expect(second!.executionId).not.toBe(first!.executionId)
  // The end of the run deletes what was only kept to be called back.
  expect(states(service)).toEqual([])
})

it('takes the same path when a named node is spawned again to resume', async () => {
  const { service, manage } = await manager()
  let again: Reply | undefined
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    again = await call('spawn_worker', { profile, task: 'Shorten it.', continuity: 'resume' })
    expect((await next()).status).toBe('done')
    return 'finished'
  })
  expect(again).toMatchObject({ resumed: 'continued' })
  const turns = service.turns()
  expect(turns.map(({ prompt }) => prompt)).toEqual(['Write it.', 'Shorten it.'])
  expect(new Set(turns.map((turn) => `${turn.environmentId} ${turn.sessionId}`)).size).toBe(1)
})

it.each<{
  why: string
  asked: string[]
  pair?: false
  beforeSleep?: () => never
  budget?: SupervisorOpts['budget']
}>([
  { why: 'its provider cannot stop it', pair: false, asked: ['destroy writer'] },
  {
    why: 'its provider does not confirm the stop',
    beforeSleep: () => {
      throw new Error('502: Bad gateway')
    },
    asked: ['sleep writer', 'destroy writer'],
  },
  {
    why: 'the run cannot pay for another round',
    budget: { maxIterations: 9, maxTokens: 5 },
    asked: ['destroy writer'],
  },
])('deletes the computer of a finished worker when $why', async (row) => {
  const { service, manage } = await manager()
  service.pair = row.pair ?? true
  service.beforeSleep = row.beforeSleep ?? service.beforeSleep
  let reply: Reply | undefined
  await manage(
    async (call, next) => {
      const { workerId } = await call('spawn_worker', {
        profile: workerProfile('writer'),
        task: 'Write it.',
        ...(row.budget && { budget: row.budget }),
      })
      expect((await next()).status).toBe('done')
      await until(() => states(service).length === 0)
      reply = await call('steer_agent', { workerId, instruction: 'Shorten it.' })
      return 'finished'
    },
    row.budget && { budget: row.budget },
  )
  expect(service.asked).toEqual(row.asked)
  expect(reply).toMatchObject({ delivered: false, outcome: 'already-settled' })
  expect(reply!.reason).toContain('spawn a fresh worker')
  expect(service.turns()).toHaveLength(1)
})

it('keeps a computer for a worker that had reserved all of the budget', async () => {
  const { service, manage } = await manager()
  await manage(
    async (call, next) => {
      const { workerId } = await call('spawn_worker', {
        profile: workerProfile('writer'),
        task: 'Write it.',
      })
      await next()
      const instruction = 'Shorten it.'
      const back = await call('steer_agent', { workerId, instruction })
      expect(back).toMatchObject({ resumed: 'continued' })
      await next()
      return 'finished'
    },
    { budget: { maxIterations: 9, maxTokens: perWorker.maxTokens } },
  )
  expect(new Set(service.turns().map(({ environmentId }) => environmentId)).size).toBe(1)
})

it('waits for room when its computer cannot start at once', async () => {
  const { service, manage } = await manager()
  service.beforeWake = () => {
    if (service.asked.filter((what) => what === 'wake writer').length === 1)
      throw Object.assign(new Error('no room on its host'), { code: 'HOST_SLOT_UNAVAILABLE' })
  }
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    await until(() => states(service)[0] === 'writer asleep')
    await call('steer_agent', { workerId, instruction: 'Shorten it.' })
    expect((await next()).status).toBe('done')
    return 'finished'
  })
  expect(service.asked.slice(0, 3)).toEqual(['sleep writer', 'wake writer', 'wake writer'])
  expect(new Set(service.turns().map(({ environmentId }) => environmentId)).size).toBe(1)
})

it('tells a returned worker once that its computer was rebuilt from a backup', async () => {
  const { service, manage } = await manager()
  service.comesBack = () => (service.wanted.length === 1 ? 'backup' : undefined)
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    let { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    for (const instruction of ['Shorten it.', 'Once more.']) {
      await until(() => states(service)[0] === 'writer asleep')
      workerId = (await call('steer_agent', { workerId, instruction })).workerId
      expect(await next()).toMatchObject({ status: 'done', id: workerId })
    }
    return 'finished'
  })
  expect(service.turns().map(({ prompt }) => prompt)).toEqual([
    'Write it.',
    `${REBUILT_COMPUTER_NOTICE} Shorten it.`,
    'Once more.',
  ])
  expect(service.wanted).toEqual(['first files', 'backup'])
})

it.each([
  {
    why: 'does not start again',
    beforeWake: () => {
      throw new Error('its disk is broken')
    },
    reason: ['did not start again', 'its disk is broken'],
  },
  {
    why: 'has other files',
    comesBack: () => 'empty disk' as const,
    reason: ['did not come back with the files it had', 'it came back with an empty disk'],
  },
])('says so when its computer $why, and keeps the earlier result', async (row) => {
  const { service, manage } = await manager()
  service.beforeWake = row.beforeWake ?? service.beforeWake
  service.comesBack = row.comesBack ?? service.comesBack
  await manage(async (call, next) => {
    const profile = workerProfile('writer')
    const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
    await next()
    await until(() => states(service)[0] === 'writer asleep')
    await call('steer_agent', { workerId, instruction: 'Shorten it.' })
    const ended = await next()
    expect(ended.status).toBe('down')
    for (const part of row.reason) expect(ended.reason).toContain(part)
    expect(states(service)).toEqual([])
    const read = await call('observe_agent', { workerId })
    expect(JSON.stringify(read)).toContain('durable result')
    return 'finished'
  })
  expect(service.turns()).toHaveLength(1)
})

it('leaves no computer of a returned worker that is cancelled before it starts', async () => {
  const { service, manage } = await manager()
  const busy = Promise.withResolvers<void>()
  service.beforeTurn = (name) => (name === 'other' ? busy.promise : undefined)
  await manage(
    async (call, next) => {
      const profile = workerProfile('writer')
      const { workerId } = await call('spawn_worker', { profile, task: 'Write it.' })
      await next()
      await until(() => states(service)[0] === 'writer asleep')
      // The one slot is taken, so the returned worker only queues.
      await call('spawn_worker', { profile: workerProfile('other'), task: 'Something else.' })
      await until(() => service.turns().some(({ name }) => name === 'other'))
      const back = await call('steer_agent', { workerId, instruction: 'Shorten it.' })
      expect(await call('cancel_worker', { workerId: back.workerId })).toMatchObject({
        cancelled: true,
      })
      expect(await next()).toMatchObject({ status: 'down', id: back.workerId })
      expect(states(service)).toEqual(['other running'])
      busy.resolve()
      await next()
      return 'finished'
    },
    { workerSlots: 1 },
  )
  expect(service.asked).not.toContain('wake writer')
  expect(service.turns()).toHaveLength(2)
})

function runProcess(directory: string, phase: string) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [fixture.path, directory, phase], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        killSignal: 'SIGTERM',
      })
      let out = ''
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          out += chunk
        })
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal, out }))
    },
  )
}

it.each([
  { left: 'running', state: ['writer running'], turns: ['Write it.'] },
  { left: 'asleep', state: ['writer asleep'], turns: ['Write it.'] },
  // The later worker is in the journal, so the next process goes on with it in the same computer.
  { left: 'called-back', state: ['writer asleep'], turns: ['Write it.', 'Shorten it.'] },
  // Its turn was on the way, so the next process sends the same one, which tells of the rebuild.
  {
    left: 'rebuilt',
    state: ['writer running'],
    turns: [
      'Write it.',
      `${REBUILT_COMPUTER_NOTICE} Shorten it.`,
      `${REBUILT_COMPUTER_NOTICE} Shorten it.`,
    ],
  },
])(
  'a manager process that dies leaves no computer of its finished worker ($left)',
  { timeout: 90_000 },
  async ({ left, state, turns }) => {
    const directory = await freshDirectory()
    const died = await runProcess(directory, left)
    expect(died.signal, died.out).toBe('SIGKILL')
    const { service, context } = sleepingComputers(directory)
    // What the test is about: the journal says finished, and its computer still stands.
    const before = (await context.journal.loadTree('root')) ?? []
    expect(before.map(({ kind }) => kind)).toContain('settled')
    expect(states(service)).toEqual(state)

    const next = await runProcess(directory, 'resume')
    expect(next.code, next.out).toBe(0)
    expect(states(service), next.out).toEqual([])
    const sent = service.turns()
    expect(sent.map(({ prompt }) => prompt)).toEqual(turns)
    // The next process knows which files the computer has to come back with.
    const called = before.find((event) => event.kind === 'spawned' && event.continues)
    const files = called?.kind === 'spawned' ? called.continues?.files : undefined
    expect(files).toEqual(turns.length > 1 ? { filesystemId: 'first files' } : undefined)
    expect(new Set(sent.map(({ environmentId }) => environmentId)).size).toBe(1)
  },
)
