import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
  AgentTurnFailure,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { cancelRun } from '../../src/runtime/supervise/run-cancellation'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { ResultBlobStore, SpawnJournal } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { coordinationProxy } from '../helpers/coordination-proxy'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

/** The refusal elliptic-grh-open-20261126a's root received once its one native session had grown
 *  past the model's window (spawn journal rows 2259-2261, and again at 2272). */
const OVERFLOW_TEXT =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 400) (upstream code 1261): Prompt 超长'
/** The producer's code for the same refusal, as Sandbox's error catalog names it. */
const TYPED_FAILURE = { kind: 'work', code: 'context_length_exceeded' } as const
/** What agent-runtime#3372's lead reported once its saved Codex thread no longer opened in time. */
const REOPEN_TEXT =
  'codex execution failed: RpcBridge request "thread/resume" timed out after 60000ms'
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
  /** The producer's typed failure, beside the printed line. */
  readonly failure?: AgentTurnFailure
  /** What a refused turn reports. Default `OVERFLOW_TEXT`. */
  readonly error?: string
  /** Once a turn in it is refused, the provider answers that it no longer holds the environment. */
  readonly forget?: boolean
  /** Whether the check passes, from the turns each session served. */
  readonly done?: (servedIn: (session: number) => number) => boolean
  /** The answer text of every served turn. */
  readonly answer?: string
  /** The authored `driverRetry.maxCauseFailures`. */
  readonly maxCauseFailures?: number
}

/** One coordinator process of a run. */
interface Segment {
  /** Reopen the settled run under this operation id. */
  readonly reopen?: string
  /** Called after each attempt record, with every record this process emitted so far. */
  readonly onAttempt?: (attempts: readonly DriverAttemptRecord[]) => void
  /** Where this process keeps its records. Default: the run directory's own stores. */
  readonly stores?: { readonly journal: SpawnJournal; readonly blobs: ResultBlobStore }
  /** The coordinator address, kept across processes where a turn is replayed. */
  readonly publicUrl?: (address: { port: number }) => string
}

interface Control {
  readonly environmentId: string
  readonly sessionId: string
  readonly executionId: string
}

/** The native seat provider, whose turns the model refuses as too long where `overflows` says.
 *  A refused turn spends nothing. */
function overflowingProvider(
  directory: string,
  overflows: Overflows,
  { failure, error = OVERFLOW_TEXT, forget = false, answer }: RunOptions,
) {
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const sessions: string[] = []
  const environments: string[] = []
  const dispatchInputs = new Map<string, unknown>()
  const served = new Map<string, number>()
  const refused = new Map<string, boolean>()
  const forgotten = new Set<string>()
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const admitted = await environment.dispatch!(turn)
      dispatchInputs.set(admitted.controlRef!.executionId!, turn)
      return admitted
    },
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
          if (!refused.get(executionId))
            return answer === undefined ? settled : { ...settled, text: answer }
          return {
            ...settled,
            usage: { inputTokens: 0, outputTokens: 0 },
            success: false,
            error,
            ...(failure === undefined ? {} : { failure }),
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
    async create(input) {
      const environment = await native.create(input)
      environments.push(environment.id)
      return wrap(environment)
    },
    get: async (id, options) => {
      if (forgotten.has(id)) return null
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }
  const servedIn = (session: number) => served.get(sessions[session] ?? '') ?? 0
  return { provider, servedIn, environments, dispatchInputs }
}

const jsonLines = async (path: string): Promise<unknown[]> =>
  (await readFile(path, 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))

/** A run directory, removed after the case. */
async function runDirectory(name: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `${name}-`))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** One coordinator process driving the run in `directory` until it settles. */
async function pursue(
  directory: string,
  name: string,
  { provider, servedIn }: ReturnType<typeof overflowingProvider>,
  options: RunOptions,
  { reopen, onAttempt, stores, publicUrl }: Segment = {},
) {
  const backend = { backend: 'provider' as const, provider }
  const attempts: DriverAttemptRecord[] = []
  const done = options.done ?? (() => false)
  const { maxCauseFailures } = options
  const { result } = await supervisePursuit(profile, TASK, {
    pursuitId: name,
    runId: name,
    runDir: join(directory, 'run'),
    backend,
    driverBackend: backend,
    budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
    driverRetry: {
      initialBackoffMs: 20,
      maxBackoffMs: 40,
      ...(maxCauseFailures === undefined ? {} : { maxCauseFailures }),
    },
    // Room for every continuation a case drives: a barren streak at the bound pauses 5 minutes.
    continuation: testContinuation({ maxBarren: 10 }),
    maxDepth: 0,
    coordination: publicUrl === undefined ? coordination : { ...coordination, publicUrl },
    ...(stores === undefined ? {} : stores),
    finalizer: () => 'done',
    deliverable: { check: async (value: unknown) => value === 'done' && done(servedIn) },
    onDriverAttempt: (record) => {
      attempts.push(record)
      onAttempt?.(attempts)
    },
    ...(reopen === undefined
      ? {}
      : { reopen: { operator: 'integration', reason: reopen, operationId: reopen } }),
  })
  const failed = attempts.filter((record) => record.error !== undefined)
  return { result, attempts, failed }
}

async function run(name: string, overflows: Overflows, options: RunOptions = {}) {
  const directory = await runDirectory(name)
  const overflowing = overflowingProvider(directory, overflows, options)
  const settled = await pursue(directory, name, overflowing, options)
  const dispatches = (await jsonLines(join(directory, 'dispatches.jsonl'))) as Control[]
  return {
    ...settled,
    dispatches,
    environments: overflowing.environments,
    dispatchInputs: overflowing.dispatchInputs,
  }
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
    const { result, attempts, failed, dispatches, environments, dispatchInputs } = await run(
      'context-transition',
      (session, served) => session === 0 && served >= 1,
      { ...(typed ? { failure: TYPED_FAILURE } : {}), done: (servedIn) => servedIn(1) >= 1 },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    // Three executions: a served turn, the refused one, and the new conversation's first turn.
    expect(sessionOrder(dispatches)).toEqual([0, 0, 1])
    const [first, overflowed, fresh] = dispatches
    expect(new Set(dispatches.map((control) => control.environmentId)).size).toBe(1)
    expect(environments).toEqual([first!.environmentId])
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
    const opening = JSON.stringify(dispatchInputs.get(fresh!.executionId))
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
 * agent-runtime#3372: a lead's environment, files and finished workers were there, and its saved
 * conversation did not reopen within 60 s, on any retry, so the run lost its lead. The same
 * conversation is now tried once more, and then replaced as an overflowed one is. A typed failure
 * gets that retry too when its producer calls it final: a slow host is enough to cause it.
 */
it.each([
  {
    form: 'the recorded text',
    refusal: { error: REOPEN_TEXT },
    overflow: {
      reason: 'request "thread/resume" timed out after 60000ms',
      source: 'printed',
    },
  },
  {
    form: 'a typed code its producer calls final',
    refusal: {
      error: 'the saved conversation did not open',
      failure: { kind: 'caller', code: 'session_rehydration_failed' },
    },
    overflow: { source: 'typed' },
  },
] as const)(
  'a conversation that will not reopen is retried once, then continues in a new one, from $form',
  async ({ refusal, overflow }) => {
    const { result, failed, dispatches, environments, dispatchInputs } = await run(
      'context-not-reopened',
      (session, served) => session === 0 && served >= 1,
      { ...refusal, done: (servedIn) => servedIn(1) >= 1 },
    )
    // A served turn, the failed reopen, its one retry, and the new conversation's first turn.
    expect(sessionOrder(dispatches), JSON.stringify(result)).toEqual([0, 0, 0, 1])
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(environments).toEqual([dispatches[0]!.environmentId])
    expect(failed).toHaveLength(2)
    expect(failed[0]?.contextTransition).toBeUndefined()
    expect(failed[1]?.contextTransition).toMatchObject({
      outcome: 'started',
      transition: 1,
      overflow: { kind: 'not-reopened', code: 'session_rehydration_failed', ...overflow },
      handoff: { from: { executionId: dispatches[2]!.executionId } },
    })
    const opening = JSON.stringify(dispatchInputs.get(dispatches[3]!.executionId))
    expect(opening).toContain(TASK)
    expect(opening).toContain('Your previous conversation could not be reopened')
    expect(opening).not.toContain('longer than the model accepts')
    expect(opening).toContain('Your last committed turn ended at')
    expect(result.continuation).toMatchObject({
      contextTransitions: 1,
      failureRetries: 1,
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
  expect(environments).toHaveLength(1)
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
  expect(environments).toHaveLength(1)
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

/** Every session's turns are refused as too long once it has served one. */
const overflowsAfterOne: Overflows = (_session, served) => served >= 1

/**
 * Under an authored `maxCauseFailures`, each overflow counts under its cause, the ones that
 * started a new conversation included, though each new conversation served a turn in between.
 * The overflow that reaches the bound starts no new conversation and stops the run as the bound
 * stops any cause.
 */
it('an authored maxCauseFailures counts overflows across transitions and stops at its bound', async () => {
  const { result, failed, dispatches, environments } = await run(
    'context-cause-bound',
    overflowsAfterOne,
    { maxCauseFailures: 3 },
  )
  expect(result.kind, JSON.stringify(result)).toBe('no-winner')
  expect(sessionOrder(dispatches)).toEqual([0, 0, 1, 1, 2, 2])
  expect(environments).toHaveLength(1)
  expect(failed.map((record) => record.contextTransition?.outcome)).toEqual([
    'started',
    'started',
    undefined,
  ])
  expect(failed[0]?.cause).toBeDefined()
  expect(new Set(failed.map((record) => record.cause)).size).toBe(1)
  expect(failed.slice(0, 2).map((record) => record.stop)).toEqual([undefined, undefined])
  expect(failed[2]).toMatchObject({ stop: 'repeated-failure', causeFailures: 3 })
  expect(failed[2]?.error).toContain('upstream code 1261')
  expect(result.continuation).toMatchObject({ contextTransitions: 2, failureRetries: 0 })
}, 120_000)

/**
 * The bound spans the run, not one process. A run cancelled once its first new conversation has
 * served a turn, and then reopened, counts the overflow the earlier process journaled: the
 * reopened run starts one more conversation and stops at its next overflow, the cause's third.
 */
it('an authored maxCauseFailures counts the overflows an earlier process journaled', async () => {
  const name = 'context-cause-reopen'
  const directory = await runDirectory(name)
  const runDir = join(directory, 'run')
  const overflowing = overflowingProvider(directory, overflowsAfterOne, {})
  const options = { maxCauseFailures: 3 }
  const restart = { operator: 'integration', reason: 'restart' }
  // Cancelled after a served turn, so the reopened run has no failed turn to replay.
  const first = await pursue(directory, name, overflowing, options, {
    onAttempt: (attempts) => {
      const transitioned = attempts.some((record) => record.contextTransition !== undefined)
      if (transitioned && attempts.at(-1)?.error === undefined)
        cancelRun(runDir, 'restart', restart)
    },
  })
  expect(first.result, JSON.stringify(first.result)).toMatchObject({
    kind: 'no-winner',
    reason: 'cancelled',
  })
  const journaled = first.failed.filter((record) => record.contextTransition !== undefined)
  expect(journaled.map((record) => record.contextTransition?.outcome)).toEqual(['started'])
  const cause = journaled[0]?.cause
  expect(cause).toBeDefined()
  const reopened = await pursue(directory, name, overflowing, options, { reopen: 'restart' })
  expect(reopened.attempts[0]?.reentry).toBe('run-reentered')
  expect(reopened.result.kind, JSON.stringify(reopened.result)).toBe('no-winner')
  expect(reopened.failed.map((record) => record.contextTransition?.outcome)).toEqual([
    'started',
    undefined,
  ])
  expect(reopened.failed[0]?.cause).toBe(cause)
  expect(reopened.failed[1]).toMatchObject({ stop: 'repeated-failure', causeFailures: 3, cause })
}, 180_000)

/**
 * The process is lost while the new conversation's first turn runs. The next process must read that
 * turn back from the conversation it was sent to. It looked in the conversation that had ended,
 * which conflicts with the recorded request, so an answer already paid for could be bought again.
 */
it('a restart during the first turn of a new conversation reads that turn back', async () => {
  const name = 'context-restart'
  const directory = await runDirectory(name)
  const proxy = await coordinationProxy()
  onTestFinished(() => proxy.close())
  const publicUrl = ({ port }: { port: number }) => {
    proxy.forwardTo(port)
    return `${proxy.url}/manager`
  }
  const overflowing = overflowingProvider(
    directory,
    (session, served) => session === 0 && served >= 1,
    {},
  )
  const options: RunOptions = { done: (servedIn) => servedIn(1) >= 1 }
  const { journal, blobs } = createFileRunContext(join(directory, 'run'))
  let inputs = 0
  let lost = false
  const losing: SpawnJournal = {
    beginTree: journal.beginTree.bind(journal),
    loadTree: journal.loadTree.bind(journal),
    appendEvent: async (root, event) => {
      await journal.appendEvent(root, event)
      if (event.kind === 'execution-input') inputs += 1
      // The served turn, the refused one, and the new conversation's first, now at the provider.
      if (inputs < 3 || event.kind !== 'execution-admitted') return
      if (event.admission.phase !== 'dispatched') return
      lost = true
      throw new Error('test process lost')
    },
  }
  await expect(
    pursue(directory, name, overflowing, options, {
      stores: { journal: losing, blobs },
      publicUrl,
    }),
  ).rejects.toThrow('test process lost')
  expect(lost).toBe(true)

  const { result, attempts } = await pursue(directory, name, overflowing, options, { publicUrl })
  const errors = attempts.map((record) => record.error)
  const dispatches = (await jsonLines(join(directory, 'dispatches.jsonl'))) as Control[]
  const events = (await journal.loadTree(name)) ?? []
  expect(
    {
      kind: result.kind,
      sessions: sessionOrder(dispatches),
      inputs: events.filter((event) => event.kind === 'execution-input').length,
      results: events.flatMap((event) =>
        event.kind === 'execution-result' ? [event.outcome?.success ?? true] : [],
      ),
    },
    JSON.stringify(errors),
  ).toEqual({ kind: 'winner', sessions: [0, 0, 1], inputs: 3, results: [true, false, true] })
}, 120_000)

/** agent-runtime#3339: the request digest refuses half a character. A prompt that quoted one, here from the last
 *  answer, ended its manager between two turns with the work unread. */
it('a prompt that quotes half a character still reaches the next turn', async () => {
  const { result, failed, prompt } = await lastPrompt('half-character', 'cut \uD83D here')
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  expect(failed.map((record) => record.error)).toEqual([expect.stringContaining('1261')])
  expect(prompt).toContain('cut \uFFFD here')
})

/** The excerpt keeps an answer's last 4,000 units, and here the first of them is half an emoji. */
it('an answer cut to its last 4,000 units loses the split character and nothing else', async () => {
  const { prompt } = await lastPrompt('split-character', `\u{1F600}${'x'.repeat(3_999)}`)
  expect(prompt).toContain(`\n\n${'x'.repeat(3_999)}`)
  expect(prompt).not.toContain('\uFFFD')
})

/** The prompt of the turn that follows `answer` in a new conversation. */
async function lastPrompt(name: string, answer: string) {
  const settled = await run(name, (session, served) => session === 0 && served >= 1, {
    answer,
    done: (servedIn) => servedIn(1) >= 1,
  })
  const { executionId } = settled.dispatches.at(-1)!
  return { ...settled, ...(settled.dispatchInputs.get(executionId) as { prompt: string }) }
}
