import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { AGENT_PROFILE_MATERIALIZATION_AXES } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import {
  CapabilityError,
  createSelectSeat,
  parseErrorResponse,
  Sandbox,
} from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { type DriveHarness, supervise } from '../../src/runtime'
import {
  type DriverAttemptRecord,
  HarnessTurnFailedError,
} from '../../src/runtime/supervise/driver-attempt-evidence'
import { cancelRun } from '../../src/runtime/supervise/run-cancellation'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { RunParkedError } from '../../src/runtime/supervise/run-parking'
import { SeatChain, SeatPauseError } from '../../src/runtime/supervise/seat-chain'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { zeroSpend } from '../../src/runtime/util'
import { forbiddenCheckpointForks } from '../helpers/checkpoint-capture'
import { testContinuation } from '../helpers/continuation'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const execute = promisify(execFile)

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

/** Router's 403 as Claude Code prints it (tangle-router lib/native-credential-guard.ts). */
const DISABLED_TEXT =
  'API Error: 403 Tangle-funded anthropic inference is unavailable for "anthropic/claude-opus-5-6": the direct company credential is paused at its spend limit. Retrying will not help.'

type Refusal = {
  readonly error: string
  readonly failure?: { readonly kind: 'capacity'; readonly code: string; readonly resetAt?: string }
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
 * turn's result is first read.
 */
function refusingProvider(
  directory: string,
  refusing: () => boolean,
  refusal: Refusal,
): AgentEnvironmentProvider {
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const refused = new Map<string, boolean>()
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session(id, options) {
      const session = environment.session!(id, options)
      return {
        ...session,
        async result() {
          const settled = await session.result()
          const executionId = session.controlRef?.executionId ?? id
          if (!refused.has(executionId)) refused.set(executionId, refusing())
          if (!refused.get(executionId)) return settled
          return {
            ...settled,
            // A refused turn spends nothing, as the recorded refusals made no progress.
            usage: { inputTokens: 0, outputTokens: 0 },
            success: false,
            error: refusal.error,
            ...(refusal.failure === undefined ? {} : { failure: refusal.failure }),
          }
        },
      }
    },
  })
  return {
    ...native,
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

const subscriptionProfile = (harness: 'opencode' | 'claude-code') =>
  testAgentProfile('root', {
    harness,
    model: { provider: 'fixture', default: 'fixture/native' },
    seats: [
      {
        harness,
        provider: 'fixture',
        model: 'fixture/native',
        selector: { kind: 'all-eligible' },
      },
    ],
  })

const seatProfile = subscriptionProfile('opencode')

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
  // A grant-capable harness can still encounter a retained box without that capability.
  const { result } = await supervisePursuit(
    subscriptionProfile('claude-code'),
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
      deliverable: { check: async (value: unknown) => value === 'done' && Date.now() >= resetAtMs },
      selectSeat,
      onDriverAttempt: (record) => {
        attempts.push(record)
      },
    },
  )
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
  expect(failed[1]).toMatchObject({
    classification: 'terminal',
    failure: { kind: 'caller', code: 'NATIVE_SEAT_GRANT_UNAVAILABLE' },
  })
  expect(asked).toEqual({ boxReads: 1, grants: 1 })
  // The refused turn and the one after the reset ran; no turn was spent before the reset.
  expect(await receiptsIn(directory)).toHaveLength(2)
  const events = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
  const rows = ofKind(events, 'driver-attempt').filter((event) => event.id === runId)
  const resumed = rows.find((event) => event.record.error === undefined)
  expect(resumed).toBeDefined()
  expect(Date.parse(resumed!.at) - resumed!.record.durationMs).toBeGreaterThanOrEqual(resetAtMs)
}, 120_000)

// Rows 688/704 and 746/762 from 04a carry only this failed executor outcome. The time
// in its prose has no timezone. A typed producer can separately supply an authoritative reset.
const CODEX_QUOTA =
  'codex execution failed: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 7:51 AM.'

it.each([
  'typed with reset',
  'reset from turn only',
  'typed without reset',
  'recorded text',
] as const)(
  'keeps a single Codex account refusal out of model retries (%s)',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'codex-account-quota-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'codex-account-quota'
    const runDir = join(directory, 'run')
    const resetAt =
      mode === 'typed with reset' || mode === 'reset from turn only'
        ? new Date(Date.now() + 3_600_000).toISOString()
        : undefined
    const provider = refusingProvider(directory, () => true, {
      ...(mode === 'recorded text' ? {} : quotaRefusal(resetAt)),
      error: CODEX_QUOTA,
    })
    const backend = { backend: 'provider' as const, provider }
    const requests: string[][] = []
    const abort = new AbortController()
    const crossWake = mode === 'typed without reset'
    const selectSeat = createSelectSeat({
      client: {
        get: async (id: string) => ({
          id,
          status: 'running',
          capabilities: async () => ({
            cliAuthReferences: true,
            codexCredentialContinuations: true,
          }),
        }),
      } as unknown as Parameters<typeof createSelectSeat>[0]['client'],
      transport: async ({ selection }) => {
        requests.push([...selection.excludedSeatIds])
        if (crossWake && requests.length === 3)
          abort.abort(new Error('rechecked account admission'))
        if (requests.length === 1)
          return {
            ok: true,
            status: 200,
            body: {
              seatId: 'seat-a',
              credentials: { apiKeyEnv: 'FIXTURE_MODEL_KEY', baseUrl: 'https://fixture.invalid' },
            },
          }
        return {
          ok: false,
          status: 429,
          body: {
            error: {
              code: 'provider_quota_exhausted',
              reason: 'exhausted',
              ...(mode === 'typed with reset' ? { resetAt } : {}),
            },
          },
        }
      },
      runId,
      minimumValidUntil: new Date(Date.now() + 600_000).toISOString(),
      createBackend: () => backend,
    })
    const profile = testAgentProfile('root', {
      harness: 'codex',
      model: { provider: 'openai', default: 'gpt-6.1-sol' },
      seats: [
        {
          harness: 'codex',
          provider: 'openai',
          model: 'gpt-6.1-sol',
          selector: { kind: 'all-eligible' },
        },
      ],
    })
    await supervisePursuit(profile, 'Produce one checked native result.', {
      pursuitId: runId,
      runId,
      runDir,
      backend,
      driverBackend: backend,
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: crossWake ? 150_000 : 20_000 },
      driverRetry: { initialBackoffMs: 10, maxBackoffMs: 20, maxCauseFailures: 2 },
      continuation: testContinuation(),
      maxDepth: 0,
      coordination,
      finalizer: () => 'done',
      deliverable: { check: async () => false },
      selectSeat,
      signal: abort.signal,
      hooks: {
        onEvent(event) {
          if (
            !crossWake &&
            event.target === 'agent.seat' &&
            (event.payload as { phase?: string })?.phase === 'paused'
          )
            abort.abort(new Error('checked the durable account wait'))
        },
      },
    })
    const events = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
    const records = ofKind(events, 'driver-attempt').map((event) => event.record)
    const quota = records.filter((record) => record.error?.includes(CODEX_QUOTA))
    expect(await receiptsIn(directory), JSON.stringify(records)).toHaveLength(1)
    expect(quota).toHaveLength(1)
    expect(quota[0]).toMatchObject({
      classification: 'unavailable',
      unavailableSignal: 'subscription-usage-limit',
    })
    if (mode !== 'recorded text') {
      expect(quota[0]?.failure).toMatchObject({
        kind: 'capacity',
        code: 'provider_quota_exhausted',
      })
    }
    expect(quota[0]?.failure?.resetAt).toBe(resetAt)
    expect(requests).toEqual(crossWake ? [[], ['seat-a'], []] : [[], ['seat-a']])
    const segments = ofKind(events, 'seat-segment').filter((event) => event.phase === 'started')
    expect(segments.map(({ seat }) => seat)).toEqual(['seat-a'])
    const pauses = ofKind(events, 'seat-paused')
    if (resetAt) expect(pauses.map(({ resumeAt }) => resumeAt)).toContain(resetAt)
    else expect(pauses.length).toBeGreaterThan(0)
  },
  180_000,
)

it.each(['undated', 'later'] as const)(
  'reconstructs each seat reset before a recheck when the later seat reset is %s',
  async (window) => {
    const directory = await mkdtemp(join(tmpdir(), 'quota-seat-reopen-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'quota-seat-reopen'
    const profile = subscriptionProfile('opencode')
    const backend = { backend: 'provider' as const, provider: nativeSeatProvider(directory) }
    let clock = Date.now()
    const resetAt = new Date(clock + 3_600_000).toISOString()
    const requests: string[][] = []
    let selectorUnavailable = false
    const selectSeat = createSelectSeat({
      client: {} as Parameters<typeof createSelectSeat>[0]['client'],
      transport: async ({ selection }) => {
        const excluded = [...selection.excludedSeatIds]
        requests.push(excluded)
        if (selectorUnavailable) throw new Error('account status unavailable')
        const seatId = ['seat-a', 'seat-b'].find((seat) => !excluded.includes(seat))
        return seatId
          ? {
              ok: true,
              status: 200,
              body: {
                seatId,
                credentials: { apiKeyEnv: 'FIXTURE_MODEL_KEY', baseUrl: 'https://fixture.invalid' },
              },
            }
          : {
              ok: false,
              status: 429,
              body: { error: { code: 'provider_quota_exhausted', reason: 'exhausted' } },
            }
      },
      runId,
      minimumValidUntil: new Date(clock + 7_200_000).toISOString(),
      createBackend: () => backend,
    })
    const openChain = () =>
      new SeatChain(
        profile,
        runId,
        runId,
        createFileRunContext(directory).journal,
        selectSeat,
        () => clock,
      )
    await createFileRunContext(directory).journal.beginTree(runId, new Date(clock).toISOString())
    const chain = openChain()
    const recordQuota = async (attempt: number, reset?: string) => {
      await createFileRunContext(directory).journal.appendEvent(runId, {
        kind: 'driver-attempt',
        id: runId,
        seq: attempt,
        at: new Date(clock).toISOString(),
        record: {
          attempt,
          durationMs: 10,
          classification: 'unavailable',
          unavailableSignal: 'subscription-usage-limit',
          failure: {
            kind: 'capacity',
            code: 'provider_quota_exhausted',
            ...(reset ? { resetAt: reset } : {}),
          },
        },
      })
    }
    expect((await chain.next()).seat).toBe('seat-a')
    await recordQuota(1, resetAt)
    expect((await chain.next(true)).seat).toBe('seat-b')
    const laterReset = window === 'later' ? new Date(clock + 7_200_000).toISOString() : undefined
    await recordQuota(2, laterReset)
    const recheckAt = laterReset ? resetAt : new Date(clock + 120_000).toISOString()
    await expect(chain.next(true)).rejects.toMatchObject({
      name: 'SeatPauseError',
      resumeAt: recheckAt,
    })
    if (laterReset) {
      clock = Date.parse(recheckAt) + 1
      expect((await openChain().next(false, true)).seat).toBe('seat-a')
      expect(requests.at(-1)).toEqual(['seat-b'])
      return
    }
    clock += 120_000
    const reopened = openChain()
    expect((await reopened.next(false, true)).seat).toBe('seat-b')
    expect(requests).toEqual([[], ['seat-a'], ['seat-a', 'seat-b'], ['seat-a']])
    await recordQuota(3)
    await expect(reopened.next(true)).rejects.toBeInstanceOf(SeatPauseError)
    clock = Date.parse(resetAt) + 1
    const newWindow = openChain()
    expect((await newWindow.next(false, true)).seat).toBe('seat-a')
    await recordQuota(4)
    selectorUnavailable = true
    await expect(newWindow.next(true)).rejects.toThrow('account status unavailable')
    expect(newWindow.needsAdmission()).toBe(true)
  },
)

/** The ordinary GLM root recorded a reset at row 242 of real-work-benchmark-20261203c.
 * Its OpenCode box cannot accept another native credential. The one eligible account is spent. */
it.each([
  'stopped',
  'unobservable',
  'stale checkpoint',
  'unsettled execution',
  'capability withdrawn',
  'wrong replacement',
  'unobservable replacement',
  'unreadable marker',
  'mismatched marker',
  'caller cancels',
] as const)(
  'reacquires the OpenCode account after its reset with its old environment %s',
  async (state) => {
    const directory = await mkdtemp(join(tmpdir(), 'opencode-seat-reset-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'opencode-seat-reset'
    const runDir = join(directory, 'run')
    const resetAt = new Date(Date.now() + 3_600_000).toISOString()
    let resumed = false
    const source = refusingProvider(directory, () => !resumed, {
      ...quotaRefusal(resetAt),
      error:
        'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 429) (upstream code 1308): 已达到 5 小时的使用上限。您的限额将在 2026-12-03 21:39:14 重置。',
    })
    const journal = async () => (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
    let coordinationPort = 0
    let coordinationToken = ''
    let sourceCheckpoint: Promise<void> | undefined
    let sourceTurnEnded = false
    const captureDuringExecution = async () => {
      const response = await fetch(`http://127.0.0.1:${coordinationPort}/manager`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${coordinationToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'read',
          method: 'tools/call',
          params: { name: 'read_journal', arguments: {} },
        }),
      })
      expect(response.status).toBe(200)
      await response.arrayBuffer()
      await expect
        .poll(async () => ofKind(await journal(), 'workspace-checkpoint').length, {
          timeout: 8_000,
        })
        .toBeGreaterThan(0)
    }
    let oldId: string | undefined
    const files = new Map<string, Map<string, string>>()
    const snapshots = new Map<string, Map<string, string>>()
    const dispatches: string[] = []
    const cancellation = new AbortController()
    let replacementLookupRefused = false
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      status: () =>
        resumed && environment.id === oldId ? Promise.resolve('stopped') : environment.status(),
      read: async (path) => {
        if (resumed && environment.id !== oldId && state === 'unreadable marker')
          throw new Error('the restored marker is unreadable')
        if (resumed && environment.id !== oldId && state === 'mismatched marker')
          return 'another snapshot marker'
        const value = files.get(environment.id)?.get(path)
        if (value === undefined) throw new Error('absent workspace file')
        return value
      },
      write: async (path, value) => {
        files.get(environment.id)!.set(path, value)
      },
      workspaceBranching: {
        ...forbiddenCheckpointForks,
        checkpoint: async (request) => {
          if (state === 'stale checkpoint' && sourceTurnEnded)
            throw new Error('no checkpoint after the quota turn')
          const checkpointId = request.idempotencyKey
          snapshots.set(checkpointId, new Map(files.get(environment.id)))
          return {
            status: 'created',
            idempotencyKey: request.idempotencyKey,
            requestDigest: request.requestDigest,
            checkpoint: {
              checkpointId,
              provider: environment.provider,
              source: request.source,
              idempotencyKey: request.idempotencyKey,
              requestDigest: request.requestDigest,
              createdAt: new Date().toISOString(),
            },
          }
        },
        lookupCheckpoint: async (input) => ({ ...input, status: 'not_found' }),
        deleteCheckpoint: async (input) => {
          snapshots.delete(input.targetId)
          return { ...input, status: 'deleted' }
        },
      },
      session: (id, options) => {
        const session = environment.session!(id, options)
        if (state !== 'stale checkpoint' || resumed) return session
        return {
          ...session,
          result: async () => {
            sourceCheckpoint ??= captureDuringExecution()
            await sourceCheckpoint
            const result = await session.result()
            sourceTurnEnded = true
            return result
          },
        }
      },
      destroy: async () => {
        if (!resumed) throw new Error('the source could not be retired before the pause')
        await environment.destroy!()
      },
      dispatch: async (turn) => {
        dispatches.push(environment.id)
        if (resumed && environment.id === oldId)
          throw new Error('dispatch reached the stopped allocation')
        return environment.dispatch!(turn)
      },
    })
    const provider: AgentEnvironmentProvider = {
      ...source,
      capabilities: async () => ({
        ...(await source.capabilities()),
        create: {
          runtimeAttachments: { mcp: true },
          workspaceCheckpoint: !(
            resumed &&
            state === 'capability withdrawn' &&
            (await journal()).some(
              (event) => event.kind === 'seat-segment' && event.resumeCheckpoint,
            )
          ),
        },
      }),
      create: async (input) => {
        coordinationToken = input.env?.AGENT_RUNTIME_COORDINATION_TOKEN ?? coordinationToken
        const environment = await source.create(input)
        oldId ??= environment.id
        const checkpoint = input.workspace?.checkpoint
        files.set(environment.id, new Map(checkpoint ? snapshots.get(checkpoint.checkpointId) : []))
        return wrap(environment)
      },
      get: async (id, options) => {
        if (resumed && id === oldId && state === 'unobservable')
          throw Object.assign(new Error('allocation lookup unavailable'), { status: 503 })
        if (
          resumed &&
          id !== oldId &&
          state === 'unobservable replacement' &&
          !replacementLookupRefused
        ) {
          replacementLookupRefused = true
          throw new Error('the replacement lookup failed')
        }
        if (resumed && id !== oldId && state === 'caller cancels' && !cancellation.signal.aborted) {
          cancellation.abort(new Error('caller stopped the replacement observation'))
          return new Promise<never>(() => {})
        }
        const environment = await source.get!(id, options)
        if (resumed && id !== oldId && state === 'wrong replacement' && environment)
          return wrap({ ...environment, id: 'another-allocation' })
        return environment && wrap(environment)
      },
    }
    const backend = { backend: 'provider' as const, provider }
    const selections: Array<{
      excludedSeatIds: string[]
      requiresNativeTurnGrant: boolean
      retainedEnvironmentId?: string
    }> = []
    const paths: string[] = []
    const server = createServer(async (request, response) => {
      paths.push(request.url ?? '')
      response.setHeader('content-type', 'application/json')
      if (request.method !== 'POST' || request.url !== '/v1/model-credentials/resolve') {
        response.writeHead(404)
        response.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Unknown path' } }))
        return
      }
      let body = ''
      for await (const part of request) body += part
      const { selection } = JSON.parse(body)
      selections.push(selection)
      if (selection.excludedSeatIds.includes('seat-a')) {
        response.writeHead(429)
        response.end(
          JSON.stringify({
            error: { code: 'provider_quota_exhausted', reason: 'exhausted', resetAt },
          }),
        )
        return
      }
      response.end(
        JSON.stringify({
          seatId: 'seat-a',
          credentials: { apiKeyEnv: 'FIXTURE_MODEL_KEY', baseUrl: 'https://fixture.invalid' },
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing account HTTP address')
    const url = `http://127.0.0.1:${address.port}`
    const selectSeat = createSelectSeat({
      client: new Sandbox({
        apiKey: 'offline-not-a-secret',
        baseUrl: url,
        platformUrl: url,
        trustLocalCliAuth: false,
        directExec: false,
      }),
      runId,
      minimumValidUntil: new Date(Date.now() + 600_000).toISOString(),
      createBackend: () => backend,
    })
    const options = {
      pursuitId: runId,
      runId,
      runDir,
      backend,
      driverBackend: backend,
      now: () => Date.now() + (resumed ? 3_601_000 : 0),
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 7_200_000 },
      parking: { afterMs: 20 },
      driverRetry: { initialBackoffMs: 10, maxBackoffMs: 20, maxAttempts: 2 },
      continuation: testContinuation(),
      maxDepth: 0,
      coordination: {
        ...coordination,
        publicUrl: (address: { port: number }) => {
          coordinationPort = address.port
          return coordination.publicUrl(address)
        },
      },
      finalizer: () => 'done',
      deliverable: { check: async (value: unknown) => resumed && value === 'done' },
      selectSeat,
    }
    const task = 'Produce one checked native result.'
    await expect(
      supervisePursuit(seatProfile, task, { ...options, signal: AbortSignal.timeout(20_000) }),
    ).rejects.toBeInstanceOf(RunParkedError)
    expect(paths).toEqual(['/v1/model-credentials/resolve', '/v1/model-credentials/resolve'])
    expect(selections.map((s) => s.excludedSeatIds)).toEqual([[], ['seat-a']])
    expect(selections[1]).toMatchObject({ requiresNativeTurnGrant: false })
    expect(selections[1]).not.toHaveProperty('retainedEnvironmentId')
    expect(await receiptsIn(directory)).toHaveLength(1)
    const prefix = await journal()
    expect(ofKind(prefix, 'seat-paused').some((event) => event.resumeAt === resetAt)).toBe(true)
    const checkpoint = ofKind(prefix, 'workspace-checkpoint').at(-1)
    expect(checkpoint?.environmentId).toBe(oldId)
    expect(ofKind(prefix, 'environment-teardown')).toEqual([])
    if (state === 'stale checkpoint')
      expect(prefix.indexOf(checkpoint!)).toBeLessThan(
        prefix.indexOf(ofKind(prefix, 'execution-result').at(-1)!),
      )

    // A stored native dispatch without its terminal receipt cannot authorize a replay. Read
    // the real parked journal through a storage reader missing only that committed result.
    const restarted = createFileRunContext(runDir).journal
    if (state === 'unsettled execution') {
      const prior = ofKind(prefix, 'execution-result').at(-1)!
      const load = restarted.loadTree.bind(restarted)
      restarted.loadTree = async (id) =>
        (await load(id))?.filter(
          (event) =>
            !(event.kind === 'execution-result' && event.id === runId && event.seq === prior.seq),
        )
    }
    resumed = true
    const { result } = await supervisePursuit(seatProfile, task, {
      ...options,
      resume: true,
      journal: restarted,
      signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(20_000)]),
    })
    const after = (await journal()).slice(prefix.length)
    const attempts = ofKind(after, 'driver-attempt').map((event) => event.record)
    expect(selections[2]).toMatchObject({ excludedSeatIds: [], requiresNativeTurnGrant: false })
    expect(selections[2]).not.toHaveProperty('retainedEnvironmentId')
    expect(selections).toHaveLength(3)
    if (state === 'caller cancels') {
      expect(cancellation.signal.aborted).toBe(true)
      expect(dispatches).toEqual([oldId])
      expect(result.kind).toBe('no-winner')
      expect(attempts.some((item) => item.failure?.code === 'retained_checkpoint_unverified')).toBe(
        false,
      )
    } else if (state === 'stopped') {
      expect(result.kind, JSON.stringify(attempts)).toBe('winner')
      expect(dispatches).toHaveLength(2)
      expect(dispatches[1]).not.toBe(oldId)
      expect(ofKind(after, 'workspace-restored')).toMatchObject([
        {
          environmentId: dispatches[1],
          checkpointId: checkpoint!.checkpoint.checkpointId,
          sourceEnvironmentId: oldId,
          verified: true,
        },
      ])
    } else {
      expect(dispatches).toEqual([oldId])
      const code =
        state === 'unobservable'
          ? 'retained_allocation_unconfirmed'
          : state === 'unsettled execution'
            ? 'retained_execution_unconfirmed'
            : 'retained_checkpoint_unverified'
      expect(attempts, JSON.stringify(attempts)).toContainEqual(
        expect.objectContaining({
          failure: expect.objectContaining({ code }),
        }),
      )
    }
  },
  120_000,
)

/** Row 133 in elliptic-grh-open-20261126a came from a selector which returned no code. */
it.each([
  {
    label: 'recorded 501',
    status: 501,
    message: SWITCH_REFUSAL,
    code: undefined,
    expected: 'NATIVE_SEAT_GRANT_UNAVAILABLE',
  },
  {
    label: 'stable 501',
    status: 501,
    message: 'Continuation refused',
    code: 'NATIVE_SEAT_GRANT_UNAVAILABLE',
    expected: 'NATIVE_SEAT_GRANT_UNAVAILABLE',
  },
  {
    label: 'missing environment',
    status: 409,
    message: 'No environment',
    code: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_REQUIRED',
    expected: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_REQUIRED',
  },
  {
    label: 'provisioning then ended environment',
    status: 409,
    message: 'Environment ended',
    code: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_ENDED',
    expected: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_ENDED',
    pending: true,
  },
  {
    label: 'ended environment',
    status: 409,
    message: 'Environment ended',
    code: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_ENDED',
    expected: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_ENDED',
  },
])(
  'the $label selector refusal stops before dispatch and journals its repair',
  async ({ status, message, code, expected, pending }) => {
    const directory = await mkdtemp(join(tmpdir(), 'refused-seat-admission-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'refused-seat-admission'
    const runDir = join(directory, 'run')
    const provider = refusingProvider(directory, () => false, quotaRefusal(undefined))
    const backend = { backend: 'provider' as const, provider }
    let selections = 0
    await supervisePursuit(seatProfile, 'Produce one checked native result.', {
      pursuitId: runId,
      runId,
      runDir,
      backend,
      driverBackend: backend,
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 10_000 },
      driverRetry: { initialBackoffMs: 10, maxBackoffMs: 20 },
      continuation: testContinuation(),
      maxDepth: 0,
      coordination,
      finalizer: () => 'done',
      deliverable: { check: async () => false },
      selectSeat: async () => {
        selections += 1
        if (pending && selections === 1) {
          throw parseErrorResponse(
            409,
            JSON.stringify({
              status: 'error',
              message: 'Environment is provisioning',
              code: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_NOT_RUNNING',
            }),
            { method: 'POST', path: '/seat-selection' },
          )
        }
        // The legacy selector constructs CapabilityError locally before contacting the account owner.
        if (code === undefined) throw new CapabilityError(message)
        throw parseErrorResponse(status, JSON.stringify({ status: 'error', message, code }), {
          method: 'POST',
          path: '/seat-selection',
        })
      },
    })
    const events = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
    const failures = ofKind(events, 'driver-attempt').filter((event) => event.record.error)
    expect(selections).toBe(pending ? 2 : 1)
    expect(failures).toHaveLength(selections)
    if (pending)
      expect(failures[0]?.record).toMatchObject({
        classification: 'transient',
        failure: { kind: 'infra', code: 'NATIVE_SEAT_RETAINED_ENVIRONMENT_NOT_RUNNING' },
      })
    expect(failures.at(-1)?.record).toMatchObject({
      classification: 'terminal',
      stop: 'terminal-error',
      failure: { kind: 'caller', code: expected },
    })
    expect(await receiptsIn(directory)).toHaveLength(0)
  },
  30_000,
)

/** A selector transport failure after an undated quota refusal can retry account admission. */
it('a failed admission retries the selector without another native turn on the exhausted seat', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'alternating-refusals-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'alternating-refusals'
  const runDir = join(directory, 'run')
  const provider = refusingProvider(directory, () => true, quotaRefusal(undefined))
  const backend = { backend: 'provider' as const, provider }
  const selector = refusingSelector(runId, backend)
  const selectSeat: typeof selector.selectSeat = async (input) => {
    if (input.excludedSeatIds.length) throw new Error('Temporary seat selector transport failure')
    return selector.selectSeat(input)
  }
  const attempts: DriverAttemptRecord[] = []
  const { result } = await supervisePursuit(seatProfile, 'Produce one checked native result.', {
    pursuitId: runId,
    runId,
    runDir,
    backend,
    driverBackend: backend,
    budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 20_000 },
    // Exercise the authored three-failure transport bound independently of the shorter
    // default for consecutive deterministic errors.
    runtimeLimits: { 'same-deterministic-attempts': 'unlimited' },
    driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40, maxCauseFailures: 3 },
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
  const switches = failed.filter((record) =>
    record.error?.includes('Temporary seat selector transport failure'),
  )
  expect(quota).toHaveLength(1)
  expect(switches).toHaveLength(3)
  expect(failed).toHaveLength(4)
  expect(quota.every((record) => record.cause === undefined && record.stop === undefined)).toBe(
    true,
  )
  expect(new Set(switches.map((record) => record.cause)).size).toBe(1)
  expect(failed.at(-1)).toMatchObject({
    stop: 'repeated-failure',
    causeFailures: 3,
    cause: switches[0]?.cause,
  })
  expect(await receiptsIn(directory)).toHaveLength(1)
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

/** One driver turn as a native process: it records itself, then reports the GLM plan's typed rate
 *  limit, with `retryAfterMs` when `refusal` is a number, or a served turn. */
const clusterTurn = String.raw`
const fs = require('node:fs')
const config = JSON.parse(process.env.CLUSTER_TURN)
const failure = { kind: 'capacity', code: 'rate_limit_error' }
if (typeof config.refusal === 'number') failure.retryAfterMs = config.refusal
const outcome = config.refusal === false ? { success: true, text: 'done' } : { success: false, error: config.error, failure }
fs.appendFileSync('native-receipts.jsonl', JSON.stringify({ pid: process.pid, turn: config.turn, outcome }) + '\n')
process.stdout.write(JSON.stringify(outcome))
`

/**
 * A native driver that runs `clusterTurn` once per drive. `schedule[n]` refuses the n-th turn
 * (`true`, or the Retry-After in ms) or serves it (`false`, the default). A served turn meters its
 * spend, as a real turn does; `served()` counts them.
 */
function rateLimitedDriver(directory: string, schedule: ReadonlyArray<boolean | number>) {
  let turns = 0
  let served = 0
  const driveHarness: DriveHarness = async (driver) => {
    const turn = turns++
    const { stdout } = await execute(process.execPath, ['-e', clusterTurn], {
      cwd: directory,
      signal: driver.scope.signal,
      env: {
        ...process.env,
        CLUSTER_TURN: JSON.stringify({
          turn,
          refusal: schedule[turn] ?? false,
          error: RATE_LIMIT_TEXT,
        }),
      },
    })
    const outcome = JSON.parse(stdout)
    if (!outcome.success)
      throw new HarnessTurnFailedError('opencode', {
        error: outcome.error,
        errorCode: 'rate_limit_error',
        statusCode: 429,
        failure: outcome.failure,
      })
    served += 1
    await driver.scope.meter({ ...zeroSpend(), tokens: { input: 5, output: 1 } })
    driver.onModelEvent?.()
  }
  return { driveHarness, served: () => served }
}

const rateLimitRetry = {
  initialBackoffMs: 20,
  maxBackoffMs: 40,
  unavailablePauseMs: 50,
  maxUnavailablePauseMs: 100,
}

/**
 * witness-encryption-open-20261126a's s1 met the GLM plan's rate limit 11 times. A rate limit
 * waits within a deadline, and progress clears a cause's count, so only a run-wide count bounds
 * two clusters of the same typed refusal with progress between them. Under `maxCauseFailures` the
 * third refusal stops the run though a turn progressed after the second, and every refusal keeps
 * its record. Without it the run waits through both clusters, as existing callers rely on.
 */
it.each([
  { policy: 'maxCauseFailures: 3', maxCauseFailures: 3 },
  { policy: 'the default', maxCauseFailures: undefined },
])(
  'two clusters of one typed refusal with progress between them, under $policy',
  async ({ maxCauseFailures }) => {
    const directory = await mkdtemp(join(tmpdir(), 'refusal-clusters-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runDir = join(directory, 'run')
    const context = createFileRunContext(runDir)
    // Refused, refused, a turn that spends, then three more refusals and a served turn.
    const schedule = [true, true, false, true, true, true]
    const { driveHarness, served } = rateLimitedDriver(directory, schedule)
    const attempts: DriverAttemptRecord[] = []
    const result = await supervise(
      testAgentProfile('cluster-root', { harness: 'codex' }),
      'Produce one checked result.',
      {
        runDir,
        runId: 'refusal-clusters',
        journal: context.journal,
        blobs: context.blobs,
        makeWorkerAgent: () => {
          throw new Error('a refused turn cannot delegate')
        },
        budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
        driveHarnessMaterialization: {
          name: 'refusal-clusters',
          axes: AGENT_PROFILE_MATERIALIZATION_AXES,
        },
        coordination: { host: '127.0.0.1', port: 0, authentication: true },
        driveHarness,
        driverRetry: {
          ...rateLimitRetry,
          ...(maxCauseFailures === undefined ? {} : { maxCauseFailures }),
        },
        continuation: testContinuation(),
        maxDepth: 0,
        finalizer: () => 'done',
        // Met once a second turn is served, after the second cluster. Each served turn raises the
        // check's score, which is the progress between the clusters: under an unmet check, spend
        // alone is not progress.
        deliverable: {
          check: async (value: unknown) => ({
            pass: value === 'done' && served() >= 2,
            composite: served() / 2,
            items: { served: served() / 2 },
            threshold: 1,
          }),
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
      expect(failed.every((record) => record.cause === 'rate-limit')).toBe(true)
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

it('a turn refused because every provider account is paused waits and continues the same run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-disabled-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runDir = join(directory, 'run')
  const context = createFileRunContext(runDir)
  let turns = 0
  const attempts: DriverAttemptRecord[] = []
  const result = await supervise(
    testAgentProfile('disabled-root', { harness: 'claude-code' }),
    'Produce one checked result.',
    {
      runDir,
      runId: 'provider-disabled',
      journal: context.journal,
      blobs: context.blobs,
      makeWorkerAgent: () => {
        throw new Error('a refused turn cannot delegate')
      },
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
      driveHarnessMaterialization: {
        name: 'provider-disabled',
        axes: AGENT_PROFILE_MATERIALIZATION_AXES,
      },
      coordination: { host: '127.0.0.1', port: 0, authentication: true },
      driveHarness: async (driver) => {
        if (turns++ === 0)
          throw new HarnessTurnFailedError('claude-code', { error: DISABLED_TEXT, statusCode: 403 })
        await driver.scope.meter({ ...zeroSpend(), tokens: { input: 5, output: 1 } })
        driver.onModelEvent?.()
      },
      driverRetry: rateLimitRetry,
      continuation: testContinuation(),
      maxDepth: 0,
      finalizer: () => 'done',
      deliverable: { check: async (value: unknown) => value === 'done' && turns > 1 },
      onDriverAttempt: (record) => {
        attempts.push(record)
      },
    },
  )
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  expect(attempts[0]).toMatchObject({ classification: 'unavailable' })
  expect(attempts[0]!.retryInMs).toBeGreaterThanOrEqual(25)
}, 120_000)

/**
 * M1 has no process dimension, so neither does the bound. The run meets the rate limit twice and
 * its operator cancels it during the second wait; a reopen drives it with a new driver loop on the
 * same journal. That loop's first refusal is the cause's third in the run, and it stops there.
 */
it('a reopened run counts a cause from the attempts its earlier driver journaled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cause-count-reopen-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'cause-count-reopen'
  const runDir = join(directory, 'run')
  // The second refusal asks for a minute, which the operator's cancel cuts short.
  const { driveHarness, served } = rateLimitedDriver(directory, [true, 60_000, true])
  const { deadline: _deadline, ...continuation } = testContinuation()
  const reopenedAdmissions: number[] = []
  const segment = async (reopen: boolean) => {
    const attempts: DriverAttemptRecord[] = []
    const { result } = await supervisePursuit(
      testAgentProfile('reopen-root', { harness: 'codex' }),
      'Produce one checked result.',
      {
        pursuitId: runId,
        runId,
        runDir,
        budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 120_000 },
        makeWorkerAgent: () => {
          throw new Error('a refused turn cannot delegate')
        },
        driveHarness: async (driver) => {
          if (reopen) reopenedAdmissions.push(Date.now())
          return driveHarness(driver)
        },
        driverRetry: { ...rateLimitRetry, maxCauseFailures: 3 },
        continuation,
        maxDepth: 0,
        finalizer: () => 'done',
        deliverable: { check: async (value: unknown) => value === 'done' && served() >= 1 },
        onDriverAttempt: (record) => {
          attempts.push(record)
          if (!reopen && attempts.filter((entry) => entry.error !== undefined).length === 2)
            cancelRun(runDir, 'restart', { operator: 'integration', reason: 'restart' })
        },
        ...(reopen
          ? { reopen: { operator: 'integration', reason: 'restart', operationId: 'reopen' } }
          : {}),
      },
    )
    return { result, failed: attempts.filter((record) => record.error !== undefined), attempts }
  }
  const first = await segment(false)
  expect(first.result, JSON.stringify(first.result)).toMatchObject({
    kind: 'no-winner',
    reason: 'cancelled',
  })
  expect(first.failed.map((record) => record.cause)).toEqual(['rate-limit', 'rate-limit'])
  const resumeAt = first.failed[1]?.resumeAt
  expect(resumeAt).toBeDefined()
  const reopened = await segment(true)
  expect(reopenedAdmissions).toHaveLength(1)
  expect(reopenedAdmissions[0]).toBeGreaterThanOrEqual(Date.parse(resumeAt!))
  expect(reopened.attempts[0]?.reentry).toBe('run-reentered')
  expect(reopened.result.kind, JSON.stringify(reopened.result)).toBe('no-winner')
  expect(reopened.failed).toHaveLength(1)
  expect(reopened.failed[0]).toMatchObject({
    cause: 'rate-limit',
    stop: 'repeated-failure',
    causeFailures: 3,
  })
  expect(await receiptsIn(directory)).toHaveLength(3)
  expect(served()).toBe(0)
}, 120_000)

it('records the full provider Retry-After when the next permitted turn is more than six hours away', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'long-provider-hold-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'long-provider-hold'
  const runDir = join(directory, 'run')
  const waitMs = 8 * 60 * 60_000
  const { driveHarness } = rateLimitedDriver(directory, [waitMs])
  const failed: DriverAttemptRecord[] = []
  const { deadline: _deadline, ...continuation } = testContinuation()
  const started = Date.now()
  await supervisePursuit(
    testAgentProfile('long-reset', { harness: 'codex' }),
    'Deliver one result.',
    {
      pursuitId: runId,
      runId,
      runDir,
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 2 * waitMs },
      makeWorkerAgent: () => {
        throw new Error('a refused turn cannot delegate')
      },
      driveHarness,
      driverRetry: rateLimitRetry,
      continuation,
      maxDepth: 0,
      finalizer: () => 'done',
      onDriverAttempt(record) {
        if (record.error === undefined) return
        failed.push(record)
        cancelRun(runDir, 'cancel-long-wait', { operator: 'integration', reason: 'observed wait' })
      },
    },
  )
  expect(failed).toHaveLength(1)
  expect(failed[0]?.classification).toBe('unavailable')
  expect(failed[0]?.retryInMs).toBeGreaterThanOrEqual(waitMs)
  expect(Date.parse(failed[0]!.resumeAt!)).toBeGreaterThanOrEqual(started + waitMs)
  expect(await receiptsIn(directory)).toHaveLength(1)
}, 120_000)
