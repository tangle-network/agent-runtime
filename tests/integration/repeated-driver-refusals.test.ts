import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { createSelectSeat, parseErrorResponse } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

/** The Z.ai plan refusal elliptic-grh-open-20261126a's root received (spawn journal row 128). */
const QUOTA_TEXT =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 429) (upstream code 1308): 已达到 5 小时的使用上限。您的限额将在 2026-11-26 15:08:43 重置。'
/** The part of that refusal that names the 5-hour window. */
const QUOTA_MARK = '已达到 5 小时的使用上限'
/** The selector's refusal at rows 133 and 145 of the same journal. */
const SWITCH_REFUSAL = 'The retained environment cannot grant this native seat'
/** The orchestrator's answer behind real-work-benchmark-20261201b rows 212-591 (agent-container
 *  apps/orchestrator/src/routes/sidecars/proxy/responses.ts). */
const BUSY_TEXT = 'Sidecar is busy and missed its health probe; retry shortly.'
/** The GLM plan's rate limit, upstream code 1302, behind the bridge-capacity rows of
 *  witness-encryption-open-20261126a's s1 (spawn journal rows 379-970). */
const RATE_LIMIT_TEXT =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 429) (upstream code 1302): 您的账户已达到速率限制，请您控制请求频率'

type Refusal = {
  readonly error: string
  readonly failure: { readonly kind: 'capacity'; readonly code: string; readonly resetAt?: string }
}

const quotaRefusal = (resetAt: string | undefined): Refusal => ({
  error: QUOTA_TEXT,
  failure: {
    kind: 'capacity',
    code: 'provider_quota_exhausted',
    ...(resetAt === undefined ? {} : { resetAt }),
  },
})

function ofKind<K extends SpawnEvent['kind']>(
  events: readonly SpawnEvent[],
  kind: K,
): Array<Extract<SpawnEvent, { kind: K }>> {
  return events.filter((event): event is Extract<SpawnEvent, { kind: K }> => event.kind === kind)
}

const coordination = {
  authentication: {
    signingKeys: {
      activeKeyId: 'integration',
      keys: { integration: 'integration-secret-'.repeat(4) },
    },
  },
  publicUrl: (address: { port: number }) => `http://127.0.0.1:${address.port}/manager`,
}

/**
 * The native seat provider, whose turns end with `refusal` while `refusing()` reads true when the
 * turn is first observed. A served turn streams its usage, as a real harness turn does, so it is
 * progress; `served()` counts those turns.
 */
function refusingProvider(
  directory: string,
  refusing: () => boolean,
  refusal: Refusal,
): AgentEnvironmentProvider & { readonly served: () => number } {
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const refused = new Map<string, boolean>()
  const isRefused = (executionId: string): boolean => {
    if (!refused.has(executionId)) refused.set(executionId, refusing())
    return refused.get(executionId) === true
  }
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session(id, options) {
      const session = environment.session!(id, options)
      const executionId = () => session.controlRef?.executionId ?? id
      return {
        ...session,
        async *events(eventOptions) {
          if (!isRefused(executionId()) && eventOptions?.since === undefined)
            yield {
              id: `${executionId()}:usage`,
              type: 'usage',
              data: { inputTokens: 5, outputTokens: 1 },
            }
          yield* session.events!(eventOptions)
        },
        async result() {
          const settled = await session.result()
          if (!isRefused(executionId())) return settled
          return {
            ...settled,
            // A refused turn spends nothing, as the recorded refusals made no progress.
            usage: { inputTokens: 0, outputTokens: 0 },
            success: false,
            error: refusal.error,
            failure: refusal.failure,
          }
        },
      }
    },
  })
  return {
    ...native,
    served: () => [...refused.values()].filter((wasRefused) => !wasRefused).length,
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

/** Sandbox's selector with an account owner that grants `seat-a` and a retained box whose
 *  capabilities cannot grant a native continuation, as elliptic-grh-open-20261126a's could not. */
function refusingSelector(
  runId: string,
  backend: { backend: 'provider'; provider: AgentEnvironmentProvider },
) {
  const asked = { boxReads: 0, grants: 0 }
  const selectSeat = createSelectSeat({
    client: {
      get: async (id: string) => {
        asked.boxReads += 1
        return { id, status: 'running', capabilities: async () => ({}) }
      },
      fetch: async () => {
        throw new Error('seat selection reaches the account owner through its transport')
      },
    } as unknown as Parameters<typeof createSelectSeat>[0]['client'],
    transport: async () => {
      asked.grants += 1
      return {
        ok: true,
        status: 200,
        body: {
          seatId: 'seat-a',
          credentials: { apiKeyEnv: 'FIXTURE_MODEL_KEY', baseUrl: 'https://fixture.invalid' },
        },
      }
    },
    runId,
    minimumValidUntil: new Date(Date.now() + 600_000).toISOString(),
    createBackend: () => backend,
  })
  return { selectSeat, asked }
}

const seatProfile = testAgentProfile('root', {
  harness: 'opencode',
  model: { provider: 'fixture', default: 'fixture/native' },
  seats: [
    {
      harness: 'opencode',
      provider: 'fixture',
      model: 'fixture/native',
      selector: { kind: 'all-eligible' },
    },
  ],
})

const receiptsIn = async (directory: string): Promise<unknown[]> =>
  (await readFile(join(directory, 'native-receipts.jsonl'), 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line))

/**
 * elliptic-grh-open-20261126a, spawn journal rows 130-145: the root's turn is refused for its
 * 5-hour quota with a declared reset (row 128), the seat chain is asked to rotate at once, and the
 * selector refuses the switch because the retained box cannot grant a native seat. The node kept
 * the exhausted seat and drove it again at once, so the two refusals alternated for attempts 1-26
 * until the reset passed. The refused switch now holds until that reset and resumes the same seat.
 */
it('a refused seat switch after a usage limit waits for the declared reset instead of alternating', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'refused-seat-switch-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'refused-seat-switch'
  const runDir = join(directory, 'run')
  const resetAtMs = Date.now() + 15_000
  const resetAt = new Date(resetAtMs).toISOString()
  const provider = refusingProvider(directory, () => Date.now() < resetAtMs, quotaRefusal(resetAt))
  const backend = { backend: 'provider' as const, provider }
  const { selectSeat, asked } = refusingSelector(runId, backend)
  const attempts: DriverAttemptRecord[] = []
  const { result } = await supervisePursuit(seatProfile, 'Produce one checked native result.', {
    pursuitId: runId,
    runId,
    runDir,
    backend,
    driverBackend: backend,
    budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
    driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40 },
    continuation: testContinuation(),
    maxDepth: 0,
    coordination,
    finalizer: () => 'done',
    deliverable: { check: async (value: unknown) => value === 'done' && Date.now() >= resetAtMs },
    selectSeat,
    onDriverAttempt: (record) => {
      attempts.push(record)
    },
  })
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  const failed = attempts.filter((record) => record.error !== undefined)
  // One quota refusal and one refused switch: the reset was waited out, never probed.
  expect(failed.map((record) => record.error)).toEqual([
    expect.stringContaining(QUOTA_MARK),
    expect.stringContaining(SWITCH_REFUSAL),
  ])
  expect(failed[0]).toMatchObject({
    classification: 'unavailable',
    unavailableSignal: 'subscription-usage-limit',
    failure: { code: 'provider_quota_exhausted', resetAt },
  })
  // The capability refusal is recorded as thrown, and the hold it took is the declared reset.
  expect(failed[1]).toMatchObject({ seatSwitch: 'refused', resumeAt: resetAt })
  expect(failed[1]?.classification).not.toBe('unavailable')
  expect(asked).toEqual({ boxReads: 1, grants: 1 })
  // The refused turn and the one after the reset ran; no turn was spent before the reset.
  expect(await receiptsIn(directory)).toHaveLength(2)
  const events = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
  const rows = ofKind(events, 'driver-attempt').filter((event) => event.id === runId)
  const resumed = rows.find((event) => event.record.error === undefined)
  expect(resumed).toBeDefined()
  expect(Date.parse(resumed!.at) - resumed!.record.durationMs).toBeGreaterThanOrEqual(resetAtMs)
}, 120_000)

/**
 * The same alternation when the quota refusal declares no reset: nothing says when the seat can
 * serve, so the node stops on the third refusal of that cause, with the other cause between them,
 * and its record names how often that cause failed.
 */
it('alternating refusals stop on the third failure of one cause with a typed record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'alternating-refusals-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'alternating-refusals'
  const runDir = join(directory, 'run')
  const provider = refusingProvider(directory, () => true, quotaRefusal(undefined))
  const backend = { backend: 'provider' as const, provider }
  const { selectSeat } = refusingSelector(runId, backend)
  const attempts: DriverAttemptRecord[] = []
  const { result } = await supervisePursuit(seatProfile, 'Produce one checked native result.', {
    pursuitId: runId,
    runId,
    runDir,
    backend,
    driverBackend: backend,
    budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 20_000 },
    driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40 },
    continuation: testContinuation(),
    maxDepth: 0,
    coordination,
    finalizer: () => 'done',
    deliverable: { check: async () => false },
    selectSeat,
    onDriverAttempt: (record) => {
      attempts.push(record)
    },
  })
  expect(result.kind, JSON.stringify(result)).toBe('no-winner')
  const failed = attempts.filter((record) => record.error !== undefined)
  const quota = failed.filter((record) => record.error?.includes(QUOTA_MARK))
  const switches = failed.filter((record) => record.error?.includes(SWITCH_REFUSAL))
  expect(quota).toHaveLength(3)
  expect(switches).toHaveLength(2)
  expect(failed).toHaveLength(5)
  expect(failed.at(-1)).toMatchObject({
    stop: 'repeated-failure',
    causeFailures: 3,
    failure: { code: 'provider_quota_exhausted' },
  })
  expect(await receiptsIn(directory)).toHaveLength(3)
}, 120_000)

/**
 * real-work-benchmark-20261201b, spawn journal rows 212-591: the root's admitted execution held
 * its box while every reconnect read answered 503 SIDECAR_BUSY, and each answer was a failed
 * driver attempt, 126 of them. The busy answers are now waited out under their Retry-After inside
 * the one attempt, and the same execution is reattached and completes.
 */
it('a busy sidecar holding admitted work is waited out inside the attempt that admitted it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'busy-sidecar-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'busy-sidecar'
  const runDir = join(directory, 'run')
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const BUSY_ANSWERS = 4
  let dispatched: string | undefined
  let busyAnswers = 0
  const busy = () =>
    parseErrorResponse(
      503,
      JSON.stringify({ status: 'error', message: BUSY_TEXT, code: 'SIDECAR_BUSY' }),
      { method: 'GET', path: '/capabilities' },
      new Headers({ 'retry-after': '1' }),
    )
  const watch = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const admitted = await environment.dispatch!(turn)
      dispatched ??= environment.id
      return admitted
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...native,
    capabilities: async () => ({
      ...(await native.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    create: async (input) => watch(await native.create(input)),
    get: async (id, options) => {
      if (id === dispatched && busyAnswers < BUSY_ANSWERS) {
        busyAnswers += 1
        throw busy()
      }
      const environment = await native.get!(id, options)
      return environment && watch(environment)
    },
  }
  const backend = { backend: 'provider' as const, provider }
  const attempts: DriverAttemptRecord[] = []
  const startedAt = Date.now()
  const { result } = await supervisePursuit(
    testAgentProfile('root', {
      harness: 'opencode',
      model: { provider: 'fixture', default: 'fixture/native' },
    }),
    'Produce one checked native result.',
    {
      pursuitId: runId,
      runId,
      runDir,
      backend,
      driverBackend: backend,
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
      driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40 },
      continuation: testContinuation(),
      maxDepth: 0,
      coordination,
      finalizer: () => 'done',
      deliverable: { check: async (value: unknown) => value === 'done' },
      onDriverAttempt: (record) => {
        attempts.push(record)
      },
    },
  )
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  expect(busyAnswers).toBe(BUSY_ANSWERS)
  // No busy answer became a failed attempt; the one attempt waited at least each Retry-After.
  expect(attempts.filter((record) => record.error !== undefined)).toEqual([])
  expect(attempts).toHaveLength(1)
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(BUSY_ANSWERS * 1_000)
  // The admitted execution was reattached, never dispatched again.
  expect(await receiptsIn(directory)).toHaveLength(1)
  const events = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
  expect(
    ofKind(events, 'execution-admitted').filter((event) => event.admission.phase === 'dispatched'),
  ).toHaveLength(1)
}, 120_000)

/**
 * witness-encryption-open-20261126a's s1 met the GLM plan's rate limit 11 times. A rate limit
 * waits within a deadline, and progress clears a cause's count, so only a run-wide count bounds
 * two clusters of the same typed refusal with progress between them. `maxCauseFailures` is that
 * count: the third refusal stops the run though a turn progressed after the second, and every
 * refusal keeps its record. Without it the run waits through both clusters, as callers rely on.
 */
it.each([
  { policy: 'maxCauseFailures: 3', maxCauseFailures: 3 },
  { policy: 'the default', maxCauseFailures: undefined },
])(
  'two clusters of one typed refusal with progress between them, under $policy',
  async ({ maxCauseFailures }) => {
    const directory = await mkdtemp(join(tmpdir(), 'refusal-clusters-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'refusal-clusters'
    const runDir = join(directory, 'run')
    // Refused, refused, a turn that spends and progresses, then three more refusals and a turn.
    const schedule = [true, true, false, true, true, true]
    let turns = 0
    const provider = refusingProvider(directory, () => schedule[turns++] ?? false, {
      error: RATE_LIMIT_TEXT,
      failure: { kind: 'capacity', code: 'rate_limit_error' },
    })
    const backend = { backend: 'provider' as const, provider }
    const attempts: DriverAttemptRecord[] = []
    const { result } = await supervisePursuit(
      testAgentProfile('root', {
        harness: 'opencode',
        model: { provider: 'fixture', default: 'fixture/native' },
      }),
      'Produce one checked native result.',
      {
        pursuitId: runId,
        runId,
        runDir,
        backend,
        driverBackend: backend,
        budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
        driverRetry: {
          initialBackoffMs: 20,
          maxBackoffMs: 40,
          unavailablePauseMs: 50,
          maxUnavailablePauseMs: 100,
          ...(maxCauseFailures === undefined ? {} : { maxCauseFailures }),
        },
        continuation: testContinuation(),
        maxDepth: 0,
        coordination,
        finalizer: () => 'done',
        // Met only by the second turn the provider serves, after the second cluster.
        deliverable: {
          check: async (value: unknown) => value === 'done' && provider.served() >= 2,
        },
        onDriverAttempt: (record) => {
          attempts.push(record)
        },
      },
    )
    const failed = attempts.filter((record) => record.error !== undefined)
    for (const record of failed) {
      expect(record.error).toContain('upstream code 1302')
      expect(record).toMatchObject({
        classification: 'unavailable',
        failure: { code: 'rate_limit_error' },
      })
    }
    // The turn between the clusters completed and progressed.
    const between = attempts.findIndex((record) => record.error === undefined)
    expect(between).toBe(2)
    expect(attempts[between]).toMatchObject({ madeProgress: true })
    if (maxCauseFailures !== undefined) {
      expect(result.kind, JSON.stringify(result)).toBe('no-winner')
      expect(failed).toHaveLength(3)
      expect(failed.slice(0, 2).every((record) => (record.retryInMs ?? 0) > 0)).toBe(true)
      expect(failed[2]).toMatchObject({ stop: 'repeated-failure', causeFailures: 3 })
      expect(await receiptsIn(directory)).toHaveLength(4)
    } else {
      expect(result.kind, JSON.stringify(result)).toBe('winner')
      expect(failed).toHaveLength(5)
      expect(failed.filter((record) => record.stop !== undefined)).toEqual([])
      expect(await receiptsIn(directory)).toHaveLength(7)
    }
  },
  120_000,
)
