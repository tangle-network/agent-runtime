import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import { testContinuation } from '../helpers/continuation'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

/**
 * real-work-benchmark-20261201a, spawn journal rows 560-619: the root's execution was dispatched
 * once (rows 560-563), then driver attempts 66-81 (rows 567-613) each reattached that execution at
 * one cursor and failed on a read of it. Its exact-result read timed out twice (row 567), the read
 * of its environment timed out with HTTP 504 (rows 570-604) or could not connect, HTTP 503 (rows
 * 607-613), and attempt 82 (row 619) read its typed `provider_quota_exhausted` result. Inside the
 * run's deadline those reads are now repeated within one attempt, on the same execution.
 */

/** The Sandbox SDK's request timeout, as rows 570-604 recorded it. */
const timedOut = (retryAfterMs?: number) =>
  Object.assign(new Error('Request timed out after 30000ms'), {
    name: 'TimeoutError',
    status: 504,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  })
/** The Sandbox SDK's refused connection, as rows 607-613 recorded it. */
const unreachable = () =>
  Object.assign(new Error('Failed to connect to Sandbox API: fetch failed'), {
    name: 'NetworkError',
    status: 503,
  })
/** The provider's typed subscription refusal of the exact result, as row 619 recorded it. */
const quotaExhausted = () =>
  Object.assign(new Error('Subscription account capacity is unavailable'), {
    name: 'TangleCredentialCapacityError',
    code: 'provider_quota_exhausted',
    resetAt: new Date(Date.now() + 60 * 60_000).toISOString(),
  })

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

type Fault = () => Error

interface Faults {
  /** What the first dispatches throw before they reach the provider, in order. */
  readonly dispatch?: readonly Fault[]
  /** What the first reads of the dispatched environment throw, in order. */
  readonly get?: readonly Fault[]
  /** After the `get` faults, the next read answers with another environment's id once. */
  readonly replaced?: boolean
  /** What the first exact-result reads throw, in order; `endless` repeats the last. */
  readonly result?: readonly Fault[]
  readonly endless?: boolean
  /** The first event subscription times out after its first frame. */
  readonly stream?: boolean
}

interface Read {
  readonly kind: 'get' | 'result'
  readonly at: number
  readonly failed: boolean
}

interface Subscription {
  readonly executionId: string | undefined
  readonly since: string | undefined
}

interface Control {
  readonly environmentId: string
  readonly executionId: string
}

/** The native seat provider, whose reads of a dispatched execution fail where `faults` says. */
function faultyProvider(directory: string, faults: Faults) {
  const native = nativeSeatProvider(directory, { emitOutput: true })
  const dispatchFaults = [...(faults.dispatch ?? [])]
  const getFaults = [...(faults.get ?? [])]
  const resultFaults = [...(faults.result ?? [])]
  let replaced = faults.replaced === true
  const reads: Read[] = []
  const subscriptions: Subscription[] = []
  const sessions: string[] = []
  const environments: string[] = []
  let dispatched: string | undefined
  const nextResultFault = () =>
    faults.endless && resultFaults.length === 1 ? resultFaults[0] : resultFaults.shift()
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const fault = dispatchFaults.shift()
      if (fault) throw fault()
      const admitted = await environment.dispatch!(turn)
      dispatched = environment.id
      return admitted
    },
    session(id, options) {
      const session = environment.session!(id, options)
      const executionId = session.controlRef?.executionId
      if (executionId !== undefined) sessions.push(executionId)
      return {
        ...session,
        async *events(eventOptions) {
          subscriptions.push({ executionId, since: eventOptions?.since })
          const first = subscriptions.length === 1
          let frames = 0
          for await (const event of session.events!(eventOptions)) {
            yield event
            frames += 1
            if (faults.stream && first && frames === 1) throw timedOut()
          }
        },
        async result() {
          const fault = nextResultFault()
          reads.push({ kind: 'result', at: Date.now(), failed: fault !== undefined })
          if (fault) throw fault()
          return session.result()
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
      if (id === dispatched) {
        const fault = getFaults.shift()
        reads.push({ kind: 'get', at: Date.now(), failed: fault !== undefined })
        if (fault) throw fault()
      }
      const environment = await native.get!(id, options)
      if (environment && id === dispatched && replaced) {
        replaced = false
        return { ...wrap(environment), id: `${environment.id}-replacement` }
      }
      return environment && wrap(environment)
    },
  }
  return { provider, reads, subscriptions, sessions, environments }
}

const jsonLines = async (path: string): Promise<unknown[]> =>
  (await readFile(path, 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))

async function run(name: string, faults: Faults, deadlineMs?: number) {
  const directory = await mkdtemp(join(tmpdir(), `${name}-`))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { provider, reads, subscriptions, sessions, environments } = faultyProvider(
    directory,
    faults,
  )
  const backend = { backend: 'provider' as const, provider }
  const attempts: DriverAttemptRecord[] = []
  const { result } = await supervisePursuit(profile, TASK, {
    pursuitId: name,
    runId: name,
    runDir: join(directory, 'run'),
    backend,
    driverBackend: backend,
    budget: {
      maxTokens: 1000,
      maxIterations: 40,
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    },
    driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40 },
    continuation: testContinuation(),
    maxDepth: 0,
    coordination,
    finalizer: () => 'done',
    deliverable: { check: async (value: unknown) => value === 'done' },
    onDriverAttempt: (record) => {
      attempts.push(record)
    },
  })
  const dispatches = (await jsonLines(join(directory, 'dispatches.jsonl'))) as Control[]
  const failed = attempts.filter((record) => record.error !== undefined)
  const context = createFileRunContext(join(directory, 'run'))
  const journal = (await context.journal.loadTree(name)) ?? []
  const evidence = await Promise.all(
    journal.flatMap((event) =>
      event.kind === 'execution-evidence' ? [context.blobs.get(event.outRef)] : [],
    ),
  )
  return {
    result,
    attempts,
    failed,
    dispatches,
    environments,
    reads,
    subscriptions,
    sessions,
    evidence,
  }
}

/** The driver attempts the records name. */
function attemptNumbers(attempts: readonly DriverAttemptRecord[]): number[] {
  return [...new Set(attempts.map((record) => record.attempt))]
}

const readsRepeatInOneAttempt = (deadlineMs?: number) => async () => {
  const outcome = await run(
    'admitted-read-transport',
    {
      get: [() => timedOut(2_500), () => timedOut(), unreachable],
      result: [() => timedOut(), () => timedOut()],
      stream: true,
    },
    deadlineMs,
  )
  const { result, attempts, failed, dispatches, environments, reads, subscriptions } = outcome
  expect(result.kind, JSON.stringify(failed)).toBe('winner')
  // No driver attempt failed: each read was repeated inside the first one.
  expect(failed).toEqual([])
  expect(attemptNumbers(attempts)).toEqual([1])
  // One dispatch, one environment, and every session opened named that one execution.
  expect(dispatches).toHaveLength(1)
  const [{ environmentId, executionId }] = dispatches as [Control]
  expect(environments).toEqual([environmentId])
  expect(new Set(outcome.sessions)).toEqual(new Set([executionId]))
  // Three environment reads failed before one answered; two result reads before the exact result.
  const outcomes = (kind: Read['kind']) =>
    reads.filter((read) => read.kind === kind).map((read) => read.failed)
  expect(outcomes('get').slice(0, 4)).toEqual([true, true, true, false])
  expect(outcomes('result')).toEqual([true, true, false])
  // The first timeout's Retry-After, not the 1 s first doubling, set the first wait.
  const gets = reads.filter((read) => read.kind === 'get')
  expect(gets[1]!.at - gets[0]!.at).toBeGreaterThanOrEqual(2_450)
  expect(outcome.evidence).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'retained-read',
        operation: 'environment-get',
        state: 'recovered',
        failures: 3,
        lastStatus: 503,
        retryAfterMs: 2500,
        executionId,
      }),
      expect.objectContaining({
        kind: 'retained-read',
        operation: 'exact-result',
        state: 'recovered',
        failures: 2,
        lastStatus: 504,
        executionId,
      }),
    ]),
  )
  // The timed-out subscription resumed after the last frame it delivered, on the same execution.
  expect(subscriptions).toEqual([
    { executionId, since: undefined },
    { executionId, since: 'native-output' },
  ])
}

it(
  'timed-out and unconnected reads of an admitted execution repeat in one attempt',
  readsRepeatInOneAttempt(90_000),
  120_000,
)

// A play with no time limit has no deadline, and its reads fail the same way.
it('those reads repeat in one attempt without a deadline', readsRepeatInOneAttempt(), 120_000)

it('waits through the execution deadline when the provider forbids an earlier read', async () => {
  const { result, reads, dispatches, evidence } = await run(
    'admitted-read-long-advice',
    { result: [() => timedOut(90_000)] },
    36_000,
  )
  expect(result.kind).not.toBe('winner')
  expect(dispatches).toHaveLength(1)
  expect(reads.filter((r) => r.kind === 'result')).toHaveLength(1)
  expect(evidence).toContainEqual(
    expect.objectContaining({
      kind: 'retained-read',
      operation: 'exact-result',
      state: 'waiting',
      failures: 1,
      retryAfterMs: 90_000,
    }),
  )
}, 90_000)

it("the run's deadline ends the wait for an exact result that keeps timing out", async () => {
  const startedAt = Date.now()
  const { result, attempts, failed, dispatches, environments } = await run(
    'admitted-read-deadline',
    { result: [() => timedOut()], endless: true },
    12_000,
  )
  expect(result.kind).not.toBe('winner')
  // One attempt waited until the deadline; no attempt was spent per timed-out read.
  expect(attemptNumbers(attempts)).toEqual([1])
  expect(failed).toHaveLength(1)
  expect(attempts.map((record) => record.stop).filter(Boolean)).toEqual(['deadline'])
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(12_000)
  expect(dispatches).toHaveLength(1)
  expect(environments).toEqual([dispatches[0]!.environmentId])
}, 120_000)

it('a typed quota refusal read after timed-out reads keeps its typed record', async () => {
  const { attempts, failed, dispatches } = await run(
    'admitted-read-quota',
    { result: [() => timedOut(), () => timedOut(), quotaExhausted] },
    30_000,
  )
  // The refusal is the first failed record, on the first attempt, as the provider typed it.
  expect(failed[0]).toMatchObject({ attempt: 1, classification: 'unavailable' })
  expect(JSON.stringify(failed[0])).toContain('provider_quota_exhausted')
  expect(attempts[0]!.attempt).toBe(1)
  expect(dispatches).toHaveLength(1)
}, 120_000)

it("another environment's answer to the reattachment is not waited on", async () => {
  const { failed, dispatches } = await run(
    'admitted-read-replaced',
    { get: [() => timedOut()], replaced: true },
    30_000,
  )
  // The timeout before it was waited out; the identity mismatch failed the attempt at once.
  expect(failed[0]).toMatchObject({ attempt: 1 })
  expect(failed[0]!.error).toContain('provider reconstructed a different retained environment')
  expect(dispatches.length).toBeGreaterThanOrEqual(1)
}, 120_000)

it('a dispatch the provider never admitted fails its attempt, as before', async () => {
  const { result, failed, dispatches } = await run(
    'admitted-read-never-admitted',
    { dispatch: [() => timedOut()] },
    60_000,
  )
  expect(result.kind, JSON.stringify(failed)).toBe('winner')
  expect(failed).toHaveLength(1)
  expect(failed[0]).toMatchObject({ attempt: 1 })
  expect(failed[0]!.error).toContain('Request timed out after 30000ms')
  expect(dispatches).toHaveLength(1)
}, 120_000)

it('a worker without a deadline still delivers after its reads fail', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'admitted-leaf-open-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { provider, reads } = faultyProvider(directory, {
    get: [unreachable, () => timedOut()],
    result: [() => timedOut(), unreachable, () => timedOut()],
  })
  const runId = 'admitted-leaf-open'
  let delivered: string | undefined
  await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        const child = scope.spawn(
          {
            name: 'reader',
            async act() {
              throw new Error('provider owns execution')
            },
            executorSpec: { profile, harness: null, executorFactory: providerAsExecutor(provider) },
          },
          TASK,
          { budget: { maxIterations: 2, maxTokens: 100 } },
        )
        if (!child.ok) throw new Error('leaf admission refused')
        delivered = (await scope.next())?.kind
        return 'observed'
      },
    },
    null,
    {
      ...createFileRunContext(join(directory, 'run')),
      runId,
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest(null),
      },
      workerSlots: 1,
      budget: { maxIterations: 4, maxTokens: 200 },
    },
  )
  expect(delivered).toBe('done')
  expect(await jsonLines(join(directory, 'dispatches.jsonl'))).toHaveLength(1)
  expect(reads.filter((r) => r.kind === 'result').map((r) => r.failed)).toEqual([
    true,
    true,
    true,
    false,
  ])
}, 120_000)

it('a retained leaf respects provider advice through its granted deadline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'admitted-leaf-read-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { provider, reads } = faultyProvider(directory, { result: [() => timedOut(90_000)] })
  const runId = 'admitted-leaf-read'
  const context = createFileRunContext(join(directory, 'run'))
  let delivered: string | undefined
  const root = await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        const child = scope.spawn(
          {
            name: 'reader',
            async act() {
              throw new Error('provider owns execution')
            },
            executorSpec: { profile, harness: null, executorFactory: providerAsExecutor(provider) },
          },
          TASK,
          { budget: { maxIterations: 2, maxTokens: 100, deadlineMs: 10_000 } },
        )
        if (!child.ok) throw new Error('leaf admission refused')
        delivered = (await scope.next())?.kind
        return 'observed'
      },
    },
    null,
    {
      ...context,
      runId,
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest(null),
      },
      workerSlots: 1,
      budget: { maxIterations: 4, maxTokens: 200, deadlineMs: 90_000 },
    },
  )
  expect(root.kind).toBe('winner')
  const dispatches = (await jsonLines(join(directory, 'dispatches.jsonl'))) as Control[]
  expect(dispatches).toHaveLength(1)
  expect(reads.filter((r) => r.kind === 'result')).toHaveLength(1)
  expect(delivered).toBe('down')
  const journal = (await context.journal.loadTree(runId)) ?? []
  const grant = journal.find((event) => event.kind === 'admission-granted')
  if (grant?.kind !== 'admission-granted' || !grant.deadlineAt)
    throw new Error('missing leaf deadline')
  expect(Date.parse(grant.deadlineAt) - Date.parse(grant.deadlineArmedAt)).toBe(10_000)
  const evidence = await Promise.all(
    journal.flatMap((event) =>
      event.kind === 'execution-evidence' && event.id === grant.id
        ? [context.blobs.get(event.outRef)]
        : [],
    ),
  )
  expect(evidence).toContainEqual(
    expect.objectContaining({
      kind: 'retained-read',
      operation: 'exact-result',
      state: 'waiting',
      retryAfterMs: 90_000,
      executionId: dispatches[0]!.executionId,
    }),
  )
}, 120_000)
