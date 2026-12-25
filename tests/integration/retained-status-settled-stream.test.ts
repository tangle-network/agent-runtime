import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
  AgentSession,
  AgentTurnResult,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, expect, it } from 'vitest'
import { appendCommittedJsonLine } from '../../src/durable/jsonl-file'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { RetainedObservation } from '../../src/runtime/environment-provider/provider-retained-observation'
import { exactSession } from '../../src/runtime/retained-run-binding'
import { startRetainedRun } from '../../src/runtime/retained-run-start'
import { createInMemoryRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, Settled } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

// What sandbox 1.0.855 and later yield when an exact event stream drops or its replay is refused
// after the session ended: a `done` read from session status, with no id and none of the skipped
// frames. Runtime holds it until the exact result confirms it and reads the stream again meanwhile.
const statusSettled: AgentEnvironmentEvent = {
  type: 'done',
  data: { status: 'completed', outcome: { type: 'completed' }, endedWithoutTerminalEvent: true },
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function observe(
  id: string,
  events: (subscription: number) => AsyncIterable<AgentEnvironmentEvent>,
  result: (read: () => Promise<AgentTurnResult>) => Promise<AgentTurnResult>,
) {
  const directory = await mkdtemp(join(tmpdir(), `${id}-`))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  let subscriptions = 0
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session(sessionId, options) {
      const session = environment.session!(sessionId, options)
      return {
        ...session,
        events: () => events(++subscriptions),
        result: () => result(() => session.result()),
      } satisfies AgentSession
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => wrap(await base.create(input)),
    get: async (environmentId) => {
      const environment = await base.get!(environmentId)
      return environment && wrap(environment)
    },
  }
  const handle = await startRetainedRun({
    provider,
    environment: {
      idempotencyKey: id,
      profile: {
        name: 'native',
        harness: 'opencode',
        model: { provider: 'fixture', default: 'fixture/native' },
      },
    },
    turn: { turnId: `${id}-turn`, prompt: 'offline native work' },
    journalRoot: join(directory, 'admissions'),
    async onAdmission(admission) {
      await appendCommittedJsonLine(join(directory, 'admissions.jsonl'), admission)
    },
  })
  const environment = (await provider.get!(handle.controlRef.environmentId))!
  const session = exactSession(environment, handle.controlRef).session
  const stop = new AbortController()
  cleanups.push(async () => stop.abort())
  const rows: unknown[] = []
  try {
    for await (const row of new RetainedObservation(handle, stop.signal).observe(session))
      rows.push(row)
    return { rows, subscriptions, error: undefined }
  } catch (error) {
    return { rows, subscriptions, error }
  }
}

it('reads the stream again when the provider ends it from session status', async () => {
  let resubscribed!: () => void
  const replayed = new Promise<void>((resolve) => {
    resubscribed = resolve
  })
  const { rows, subscriptions, error } = await observe(
    'status-settled-replay',
    async function* (subscription) {
      if (subscription === 1) {
        yield statusSettled
        return
      }
      resubscribed()
      yield { id: 'frame-0', type: 'message', data: { content: 'native progress' } }
      yield {
        id: 'frame-1',
        type: 'result',
        data: { finalText: 'durable result', finishReason: 'stop', status: 'completed' },
      }
    },
    // Without a second read the result still settles, so a stream ended on status alone fails
    // the frame assertions below instead of timing out.
    async (read) => {
      await Promise.race([replayed, delay(5_000)])
      return read()
    },
  )
  expect(error).toBeUndefined()
  expect(subscriptions).toBe(2)
  expect(rows).not.toContainEqual(statusSettled)
  expect(rows).toContainEqual(expect.objectContaining({ id: 'frame-1', type: 'result' }))
  const settled = rows.at(-1) as { type: string; data: Record<string, unknown> }
  expect(settled.type).toBe('result')
  expect(settled.data.eventStreamError).toBeUndefined()
  expect(settled.data, JSON.stringify(settled.data)).toMatchObject({ success: true })
})

it('takes the held end once the exact result confirms it, without reading again', async () => {
  const { rows, subscriptions, error } = await observe(
    'status-settled-confirmed',
    async function* () {
      yield statusSettled
    },
    (read) => read(),
  )
  expect(error).toBeUndefined()
  expect(subscriptions).toBe(1)
  expect(rows).toContainEqual(statusSettled)
  const settled = rows.at(-1) as { type: string; data: Record<string, unknown> }
  expect(settled.type).toBe('result')
  expect(settled.data.eventStreamError).toBeUndefined()
  expect(settled.data, JSON.stringify(settled.data)).toMatchObject({ success: true })
})

it('reports a failed exact read after the provider ends the stream from status', async () => {
  const { rows, error } = await observe(
    'status-settled-failed-read',
    async function* () {
      yield statusSettled
    },
    async () => {
      throw new Error('exact observation temporarily unavailable')
    },
  )
  expect(rows).not.toContainEqual(statusSettled)
  expect(error).toBeInstanceOf(Error)
  const message = (error as Error).message
  expect(message).toContain('retained provider exact-result read failed')
  expect(message).toContain('exact observation temporarily unavailable')
})

// The sandbox finished the run and its event log is gone, so the end of the answer cannot be read.
// Settled as a failure, its lead would hire the same work again: two pushes, two e-mails, two bills.
it('settles a finished run whose answer was cut as done', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'answer-incomplete-'))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const message = 'The run finished, but the end of its answer did not arrive'
  const code = 'ANSWER_INCOMPLETE'
  const base = durableRetainedProvider(join(directory, 'provider.json'))
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session(id, options) {
      const session = environment.session!(id, options)
      return {
        ...session,
        async *events(): AsyncIterable<AgentEnvironmentEvent> {
          yield { id: 'text-0', type: 'message', data: { content: 'Pushed the' } }
          yield {
            type: 'done',
            data: {
              ...statusSettled.data,
              replayUnavailable: true,
              success: false,
              answerIncomplete: true,
              code,
              message,
            },
          }
        },
        result: async () => ({
          ...(await session.result()),
          text: 'Pushed the',
          success: false,
          error: message,
          failure: { kind: 'infra' as const, code },
        }),
      }
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => wrap(await base.create(input)),
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && wrap(environment)
    },
  }
  const worker: Agent<unknown, unknown> = Object.assign(
    { name: 'native-worker', act: async () => 'unused' },
    {
      executorSpec: {
        profile: testAgentProfile('native-worker', { harness: 'codex' }),
        harness: null,
        executorFactory: providerAsExecutor(provider),
      },
    },
  )
  let settled: Settled<unknown> | undefined
  await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        scope.spawn(worker, 'push the release', {
          key: 'child',
          budget: { maxIterations: 1, maxTokens: 10 },
        })
        settled = await scope.next()
        return 'finished'
      },
    },
    'task',
    {
      ...createInMemoryRunContext(),
      runId: 'answer-incomplete',
      budget: { maxIterations: 2, maxTokens: 20 },
    },
  )
  expect(settled?.kind, JSON.stringify(settled)).toBe('done')
  expect(JSON.stringify(settled)).toContain('Pushed the')
})

it('names what changed when the provider replays an event id with different content', async () => {
  // frontier-schur-puncture2-native-20261211a died on "provider replay changed retained event
  // 16208" after 3.8 h, and nothing in its record said which part of the frame had changed.
  let resubscribed!: () => void
  const replayed = new Promise<void>((resolve) => {
    resubscribed = resolve
  })
  const { error } = await observe(
    'replay-changed-event',
    async function* (subscription) {
      if (subscription === 1) {
        yield { id: 'frame-0', type: 'message', data: { content: 'first text' } }
        yield statusSettled
        return
      }
      resubscribed()
      yield { id: 'frame-0', type: 'message', data: { content: 'other text' } }
    },
    async (read) => {
      await Promise.race([replayed, delay(5_000)])
      await delay(1_000)
      return read()
    },
  )
  const chain = (value: unknown): string =>
    value instanceof Error ? `${value.message} | ${chain(value.cause)}` : ''
  expect(error).toBeInstanceOf(Error)
  expect(chain(error)).toContain(
    'provider replay changed retained event frame-0 (message): data changed; type, usage, normalized unchanged',
  )
})
