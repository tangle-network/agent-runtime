import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { testContinuation } from '../helpers/continuation'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

/** The refusal elliptic-grh-open-20261126a's root received once its one native session had grown
 *  past the model's window (spawn journal rows 2259-2261, and again at 2272). */
const OVERFLOW_TEXT =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 400) (upstream code 1261): Prompt 超长'
/** The producer's code for the same refusal, as Sandbox's error catalog names it. */
const TYPED_FAILURE = { kind: 'work', code: 'context_length_exceeded' } as const
const TASK = 'Produce one checked native result.'

const coordination = {
  authentication: {
    signingKeys: {
      activeKeyId: 'integration',
      keys: { integration: 'integration-secret-'.repeat(4) },
    },
  },
  publicUrl: (address: { port: number }) => `http://127.0.0.1:${address.port}/manager`,
}

const profile = testAgentProfile('root', {
  harness: 'opencode',
  model: { provider: 'fixture', default: 'fixture/native' },
})

/** Whether the model refuses a turn as too long, from its native session's place among the
 *  sessions the provider has seen (0 is the first) and the turns that session already served. */
type Overflows = (session: number, served: number) => boolean

interface RunOptions {
  /** The refusal also carries the producer's code, beside the printed line. */
  readonly typed?: boolean
  /** Once a turn in it is refused, the provider answers that it no longer holds the environment. */
  readonly forget?: boolean
  /** Whether the check passes, from the turns each session served. */
  readonly done?: (servedIn: (session: number) => number) => boolean
}

interface Control {
  readonly environmentId: string
  readonly sessionId: string
  readonly executionId: string
}

interface ProviderState {
  readonly environments: Record<string, { readonly sessions: Record<string, StoredSession> }>
}

interface StoredSession {
  readonly dispatches: readonly unknown[]
}

/** The native seat provider, whose turns the model refuses as too long where `overflows` says.
 *  A refused turn spends nothing. */
function overflowingProvider(
  directory: string,
  overflows: Overflows,
  { typed = false, forget = false }: RunOptions,
) {
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const sessions: string[] = []
  const served = new Map<string, number>()
  const refused = new Map<string, boolean>()
  const forgotten = new Set<string>()
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session(id, options) {
      const session = environment.session!(id, options)
      return {
        ...session,
        async result() {
          const settled = await session.result()
          const sessionId = session.controlRef!.sessionId!
          const executionId = session.controlRef?.executionId ?? id
          if (!sessions.includes(sessionId)) sessions.push(sessionId)
          if (!refused.has(executionId)) {
            const refuse = overflows(sessions.indexOf(sessionId), served.get(sessionId) ?? 0)
            refused.set(executionId, refuse)
            if (refuse && forget) forgotten.add(environment.id)
            if (!refuse) served.set(sessionId, (served.get(sessionId) ?? 0) + 1)
          }
          if (!refused.get(executionId)) return settled
          return {
            ...settled,
            usage: { inputTokens: 0, outputTokens: 0 },
            success: false,
            error: OVERFLOW_TEXT,
            ...(typed ? { failure: TYPED_FAILURE } : {}),
          }
        },
      }
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...native,
    capabilities: async () => ({
      ...(await native.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    create: async (input) => wrap(await native.create(input)),
    get: async (id, options) => {
      if (forgotten.has(id)) return null
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }
  const servedIn = (session: number) => served.get(sessions[session] ?? '') ?? 0
  return { provider, servedIn }
}

const jsonLines = async (path: string): Promise<unknown[]> =>
  (await readFile(path, 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))

async function run(name: string, overflows: Overflows, options: RunOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), `${name}-`))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { provider, servedIn } = overflowingProvider(directory, overflows, options)
  const backend = { backend: 'provider' as const, provider }
  const attempts: DriverAttemptRecord[] = []
  const done = options.done ?? (() => false)
  const { result } = await supervisePursuit(profile, TASK, {
    pursuitId: name,
    runId: name,
    runDir: join(directory, 'run'),
    backend,
    driverBackend: backend,
    budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
    driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40 },
    continuation: testContinuation(),
    maxDepth: 0,
    coordination,
    finalizer: () => 'done',
    deliverable: { check: async (value: unknown) => value === 'done' && done(servedIn) },
    onDriverAttempt: (record) => {
      attempts.push(record)
    },
  })
  const dispatches = (await jsonLines(join(directory, 'dispatches.jsonl'))) as Control[]
  const providerFile = join(directory, 'provider.json')
  const state: ProviderState = JSON.parse(await readFile(providerFile, 'utf8'))
  const failed = attempts.filter((record) => record.error !== undefined)
  return { result, attempts, failed, dispatches, environments: state.environments }
}

/** The sessions `dispatches` ran in, numbered by first appearance. */
function sessionOrder(dispatches: readonly Control[]): number[] {
  const seen: string[] = []
  return dispatches.map(({ sessionId }) => {
    if (!seen.includes(sessionId)) seen.push(sessionId)
    return seen.indexOf(sessionId)
  })
}

/**
 * elliptic-grh-open-20261126a, spawn journal rows 2261 and 2272: the root's native session had run
 * 117 turns in one box when its next request was refused as too long; the retry sent the same
 * session again, was refused the same way, and the run ended `repeated-failure`. The refusal now
 * starts a new conversation in the same environment from a handoff the run retained and verified,
 * and the run goes on. The recorded refusal carried only its printed line; a producer's typed code
 * is read first when there is one.
 */
it.each([
  { form: 'the recorded printed refusal', typed: false },
  { form: 'a typed context_length_exceeded', typed: true },
])(
  'a conversation refused as too long continues in a new one in the same environment, from $form',
  async ({ typed }) => {
    const { result, attempts, failed, dispatches, environments } = await run(
      'context-transition',
      (session, served) => session === 0 && served >= 1,
      { typed, done: (servedIn) => servedIn(1) >= 1 },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    // Three executions: a served turn, the refused one, and the new conversation's first turn.
    expect(sessionOrder(dispatches)).toEqual([0, 0, 1])
    const [first, overflowed, fresh] = dispatches
    expect(new Set(dispatches.map((control) => control.environmentId)).size).toBe(1)
    expect(Object.keys(environments)).toEqual([first!.environmentId])
    expect(failed).toHaveLength(1)
    const transition = failed[0]!
    expect(transition.error).toContain('upstream code 1261')
    expect(transition.stop).toBeUndefined()
    expect(transition.replacesStop).toBeUndefined()
    expect(transition.retryInMs).toBe(0)
    expect(transition.contextTransition).toMatchObject({
      outcome: 'started',
      transition: 1,
      overflow: typed
        ? { code: 'context_length_exceeded', source: 'typed' }
        : { code: '1261', status: 400, reason: 'Prompt 超长', source: 'printed' },
      handoff: {
        environmentId: first!.environmentId,
        from: { sessionId: overflowed!.sessionId, executionId: overflowed!.executionId },
      },
    })
    const started = transition.contextTransition
    if (started?.outcome !== 'started') throw new Error('no transition started')
    expect(started.handoff.budget.tokensLeft).toBeGreaterThan(0)
    expect(started.handoff.budget.deadlineMs).toBeGreaterThan(0)
    const next = attempts[attempts.indexOf(transition) + 1]
    expect(next).toMatchObject({ reentry: 'driver-failure' })
    expect(next?.error).toBeUndefined()
    // The new conversation was given its task, the run's state, and where the last one left off.
    const sessions = environments[first!.environmentId]!.sessions
    const opening = JSON.stringify(sessions[fresh!.sessionId]!.dispatches[0])
    expect(opening).toContain(TASK)
    expect(opening).toContain('## Where your previous conversation left off')
    expect(opening).toContain(`Your last committed turn ended at ${started.handoff.lastTurn.at}`)
    expect(opening).toContain(started.handoff.lastTurn.resultRef)
    // A transition is neither a failure retry nor an environment replacement.
    expect(result.continuation).toMatchObject({
      contextTransitions: 1,
      failureRetries: 0,
      environmentReplacements: 0,
    })
  },
  120_000,
)

/**
 * The new conversation is refused as too long before it serves a turn: another would be refused
 * the same way, so the run stops `repeated-failure`, naming the transition that did not hold.
 */
it('a new conversation refused as too long before it serves a turn stops the run', async () => {
  const { result, failed, dispatches, environments } = await run(
    'context-repeated',
    (session, served) => session > 0 || served >= 1,
  )
  expect(result.kind, JSON.stringify(result)).toBe('no-winner')
  expect(sessionOrder(dispatches)).toEqual([0, 0, 1])
  expect(Object.keys(environments)).toHaveLength(1)
  expect(failed.map((record) => record.contextTransition?.outcome)).toEqual(['started', 'repeated'])
  expect(failed[1]).toMatchObject({
    stop: 'repeated-failure',
    contextTransition: { outcome: 'repeated', transition: 1, since: failed[0]!.attempt },
  })
  expect(failed[1]?.replacesStop).toBeUndefined()
  expect(result.continuation).toMatchObject({ contextTransitions: 1, failureRetries: 0 })
}, 120_000)

/**
 * The first turn is refused as too long: no turn of the node committed, so nothing records where a
 * new conversation would pick up, and the run stops with that reason rather than retrying.
 */
it('an overflow with no committed turn to hand off stops the run', async () => {
  const { result, failed, dispatches } = await run('context-absent', () => true)
  expect(result.kind, JSON.stringify(result)).toBe('no-winner')
  expect(dispatches).toHaveLength(1)
  expect(failed).toHaveLength(1)
  expect(failed[0]).toMatchObject({
    stop: 'terminal-error',
    contextTransition: {
      outcome: 'refused',
      transition: 0,
      overflow: { code: '1261', source: 'printed' },
      reason: expect.stringContaining('no turn of this node committed'),
    },
  })
}, 120_000)

/**
 * The provider no longer holds the environment the conversation overflowed in. A new conversation
 * runs only there, so the run stops with the environment named instead of creating another.
 */
it('an overflow whose environment is gone stops the run without creating another', async () => {
  const { result, failed, dispatches, environments } = await run(
    'context-unusable',
    (session, served) => session === 0 && served >= 1,
    { forget: true },
  )
  expect(result.kind, JSON.stringify(result)).toBe('no-winner')
  expect(sessionOrder(dispatches)).toEqual([0, 0])
  expect(Object.keys(environments)).toHaveLength(1)
  expect(failed).toHaveLength(1)
  expect(failed[0]).toMatchObject({
    stop: 'terminal-error',
    contextTransition: {
      outcome: 'refused',
      reason: expect.stringContaining(`environment ${dispatches[0]!.environmentId}: lost`),
    },
  })
  expect(result.continuation).toMatchObject({ contextTransitions: 0, environmentReplacements: 0 })
}, 120_000)
