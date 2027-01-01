import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished, vi } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { SeatPauseError, type SelectSeat } from '../../src/runtime/supervise/seat-chain'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { grantedSecrets } from '../helpers/granted-secrets'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

/** The coordinator is reached at its public URL, as the Lab's funnel carries it. */
function publicCoordination() {
  const publicOrigin = 'https://coordination.example.test'
  const realFetch = globalThis.fetch
  let port = 0
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return url.startsWith(publicOrigin)
      ? realFetch(`http://127.0.0.1:${port}${url.slice(publicOrigin.length)}`, init)
      : realFetch(input, init)
  })
  onTestFinished(() => vi.unstubAllGlobals())
  return {
    realFetch,
    localUrl: () => `http://127.0.0.1:${port}/manager`,
    coordination: {
      authentication: {
        signingKeys: {
          activeKeyId: 'integration',
          keys: { integration: 'integration-secret-'.repeat(4) },
        },
      },
      publicUrl: (address: { port: number }) => {
        port = address.port
        return `${publicOrigin}/manager`
      },
    },
  }
}

/**
 * A settled pursuit reopened in its kept box reaches its coordinator.
 *
 * Record: a Discovery paper run on Tangle Sandbox with a Codex root, settled with
 * `retainRestorePoint` and reopened 25 minutes later while its box was kept. The coordination URL
 * was public HTTPS, so Runtime stored the coordination bearer as a Sandbox secret that the box
 * reaches only through a proxy grant. The settled drive deleted that secret, and the reopened
 * process created it again (HTTP 201, so nothing held the name). Sandbox pins a grant to its
 * source's id and drops one whose source was deleted or created again, so the kept box presented
 * no live bearer: the coordinator answered 401 credential-refused to every call for three
 * attempts (11 minutes), and Codex exposed no coordination tools, until the box was lost and a new
 * one was created with a fresh grant.
 *
 * The provider is the offline native seat with the real coordination listener and Sandbox's
 * secret semantics: a box's grant is pinned to the stored secret's id at create, follows an
 * update of that secret in place, and is dropped when the secret is deleted or created again.
 */
it('a reopened pursuit in its kept box presents a bearer its new coordinator accepts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reopened-kept-box-coordination-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'reopened-kept-box-coordination'
  const runDir = join(directory, 'run')
  let phase: 'first' | 'reopened' = 'first'

  const { secrets, pin, grantCount, presented } = grantedSecrets()
  const { realFetch, localUrl, coordination } = publicCoordination()

  const statuses: Array<{ phase: string; status: number }> = []
  const coordinate = async (environmentId: string) => {
    const response = await realFetch(localUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${presented(environmentId)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `read-${Date.now()}`,
        method: 'tools/call',
        params: { name: 'read_journal', arguments: {} },
      }),
    })
    await response.arrayBuffer()
    statuses.push({ phase, status: response.status })
    return response.status
  }
  const journal = async () =>
    (await createFileRunContext(runDir).journal.loadTree(runId)) ?? ([] as SpawnEvent[])
  const rootCheckpoints = async () =>
    (await journal()).filter((event) => event.kind === 'workspace-checkpoint' && event.id === runId)
  // The first turn's coordination calls take the checkpoint that settlement keeps with its box.
  let firstTurn: Promise<void> | undefined
  const firstTurnWork = async (environmentId: string) => {
    for (let waited = 0; (await rootCheckpoints()).length < 1; waited += 20) {
      if (waited > 10_000) throw new Error('the first turn took no workspace checkpoint')
      if ((await coordinate(environmentId)) !== 200) throw new Error('coordination refused')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  const failing = nativeSeatProvider(directory, { recordOutput: true, success: false })
  const working = nativeSeatProvider(directory, { recordOutput: true })
  const native = () => (phase === 'first' ? failing : working)
  let taken = 0
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    workspaceBranching: {
      checkpoint: async (request) => {
        taken += 1
        return {
          status: 'created',
          idempotencyKey: request.idempotencyKey,
          requestDigest: request.requestDigest,
          checkpoint: {
            checkpointId: `checkpoint-${taken}`,
            provider: environment.provider,
            source: request.source,
            idempotencyKey: request.idempotencyKey,
            requestDigest: request.requestDigest,
            createdAt: new Date().toISOString(),
          },
        }
      },
      lookupCheckpoint: async (input) => ({ ...input, status: 'not_found' }),
      deleteCheckpoint: async (request) => ({ ...request, status: 'deleted' }),
      fork: async () => {
        throw new Error('not used')
      },
      lookupFork: async () => {
        throw new Error('not used')
      },
      destroyFork: async () => {
        throw new Error('not used')
      },
    },
    session: (id, options) => {
      const session = environment.session!(id, options)
      // Each turn's harness reaches its coordinator first, as Codex does when it starts.
      const work = async () => {
        if (phase === 'first') {
          firstTurn ??= firstTurnWork(environment.id)
          await firstTurn
        } else {
          await coordinate(environment.id)
        }
      }
      return {
        ...session,
        async *events(eventOptions) {
          await work()
          yield* session.events!(eventOptions)
        },
        result: async () => {
          await work()
          return session.result()
        },
      }
    },
  })
  const creates: string[] = []
  const provider: AgentEnvironmentProvider = {
    ...working,
    secrets,
    capabilities: async () => ({
      ...(await native().capabilities()),
      create: { runtimeAttachments: { mcp: true }, workspaceCheckpoint: true },
    }),
    create: async (input) => {
      const environment = await native().create(input)
      creates.push(environment.id)
      pin(environment.id, input)
      return wrap(environment)
    },
    get: async (id, options) => {
      const environment = await native().get!(id, options)
      return environment && wrap(environment)
    },
  }
  const backend = { backend: 'provider' as const, provider }
  const profile = testAgentProfile('root', {
    harness: 'opencode',
    model: { provider: 'fixture', default: 'fixture/native' },
  })
  const attempts: DriverAttemptRecord[] = []
  const options = {
    pursuitId: runId,
    runId,
    runDir,
    backend,
    driverBackend: backend,
    budget: { maxTokens: 1000, maxIterations: 20 },
    driverRetry: { enabled: false },
    continuation: testContinuation(),
    maxDepth: 0,
    retainRestorePoint: true,
    coordination,
    finalizer: () => 'done',
    deliverable: { check: async (value: unknown) => value === 'done' && phase === 'reopened' },
    onDriverAttempt: (record: DriverAttemptRecord) => {
      attempts.push(record)
    },
  }
  const task = 'Continue the paper from its saved state.'

  const first = await supervisePursuit(profile, task, options)
  expect(first.result.kind, JSON.stringify(first.result)).toBe('no-winner')
  expect(statuses.length).toBeGreaterThan(0)
  expect(statuses).toEqual(statuses.map(() => ({ phase: 'first', status: 200 })))
  expect(creates).toHaveLength(1)
  const keptBox = creates[0]!
  // The bearer reached the box through a stored secret, and settlement kept the box.
  expect(grantCount(keptBox)).toBe(1)
  const teardowns = (await journal()).filter(
    (event) => event.kind === 'environment-teardown' && event.environmentId === keptBox,
  )
  expect(teardowns).toMatchObject([{ destroyed: false }])

  phase = 'reopened'
  const reopened = await supervisePursuit(profile, task, {
    ...options,
    driverRetry: { initialBackoffMs: 10, maxBackoffMs: 10 },
    reopen: { operator: 'integration', reason: 'revise the paper', operationId: 'reopen-1' },
  })
  // The reopen continued in the kept box, and every coordination call its turns made was accepted.
  expect(creates, JSON.stringify(statuses)).toEqual([keptBox])
  const reopenedCalls = statuses.filter((call) => call.phase === 'reopened')
  expect(reopenedCalls.length).toBeGreaterThan(0)
  expect(reopenedCalls, `the kept box's bearer was refused: ${JSON.stringify(attempts)}`).toEqual(
    reopenedCalls.map(() => ({ phase: 'reopened', status: 200 })),
  )
  expect(reopened.result.kind, JSON.stringify(reopened.result)).toBe('winner')
}, 240_000)

it('names a secret that was left until a later end of its manager deleted it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'left-coordination-secret-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { secrets } = grantedSecrets()
  const { coordination } = publicCoordination()
  const native = nativeSeatProvider(directory, { recordOutput: true, success: false })
  let deletes = false
  let mounts = true
  const provider: AgentEnvironmentProvider = {
    ...native,
    secrets: {
      ...secrets,
      delete: async (...args) => {
        if (!deletes) throw Object.assign(new Error('the store refuses'), { status: 403 })
        return secrets.delete(...args)
      },
    },
    capabilities: async () => ({
      ...(await native.capabilities()),
      create: { runtimeAttachments: { mcp: mounts } },
    }),
  }
  const backend = { backend: 'provider' as const, provider }
  const runId = 'left-coordination-secret'
  const runDir = join(directory, 'run')
  const profile = testAgentProfile('root', {
    model: { provider: 'fixture', default: 'fixture/native' },
  })
  const open = async (operationId?: string) => {
    const { result } = await supervisePursuit(profile, 'Do the work.', {
      pursuitId: runId,
      runId,
      runDir,
      backend,
      driverBackend: backend,
      budget: { maxTokens: 1000, maxIterations: 20 },
      driverRetry: { enabled: false },
      continuation: testContinuation(),
      maxDepth: 0,
      coordination,
      finalizer: () => 'done',
      deliverable: { check: async () => false },
      ...(operationId && { reopen: { operator: 'integration', reason: 'again', operationId } }),
    })
    return result.secretsLeft?.map(({ name }) => name)
  }
  const stored = async () => (await secrets.list!()).map(({ name }) => name)
  const attempts = async () =>
    ((await createFileRunContext(runDir).journal.loadTree(runId)) ?? []).filter(
      ({ kind }) => kind === 'driver-attempt',
    ).length

  const first = await open()
  expect(first).toHaveLength(1)
  expect(await stored()).toEqual(first)
  // This attempt ends before it comes to the secret, so the store still holds the old one.
  const before = await attempts()
  mounts = false
  expect(await open('reopen-1')).toEqual(first)
  expect(await attempts()).toBeGreaterThan(before)
  expect(await stored()).toEqual(first)
  // This one takes the secret over, and its end deletes it.
  mounts = true
  deletes = true
  expect(await open('reopen-2')).toBeUndefined()
  expect(await stored()).toEqual([])
}, 120_000)

/** A provider with its own secret store, whose turns end on the weekly limit while `limited`. */
function seatProvider(directory: string, name: string, workspaceCheckpoint: boolean) {
  const { secrets } = grantedSecrets()
  const base = durableRetainedProvider(join(directory, `${name}.json`), name)
  const seat = {
    limited: false,
    deletes: true,
    turns: 0,
    onTurn: async () => {},
    onDestroy: async () => {},
  }
  const limitedTurns = new Set<string | undefined>()
  const unused = async () => {
    throw new Error('not used')
  }
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    workspaceBranching: {
      checkpoint: async (request) => ({
        status: 'created',
        idempotencyKey: request.idempotencyKey,
        requestDigest: request.requestDigest,
        checkpoint: {
          checkpointId: `checkpoint-${environment.id}`,
          provider: name,
          source: request.source,
          idempotencyKey: request.idempotencyKey,
          requestDigest: request.requestDigest,
          createdAt: new Date().toISOString(),
        },
      }),
      deleteCheckpoint: async (request) => ({ ...request, status: 'deleted' }),
      lookupCheckpoint: unused,
      fork: unused,
      lookupFork: unused,
      destroyFork: unused,
    },
    dispatch: async (turn) => {
      seat.turns += 1
      await seat.onTurn()
      if (seat.limited) limitedTurns.add(turn.executionId)
      return await environment.dispatch!(turn)
    },
    destroy: async () => {
      await seat.onDestroy()
      return await environment.destroy!()
    },
    session: (id, options) => {
      const session = environment.session!(id, options)
      return {
        ...session,
        result: async () => ({
          ...(await session.result()),
          usage: { inputTokens: 3, outputTokens: 2 },
          ...(limitedTurns.has(options?.controlRef?.executionId)
            ? { success: false, error: "You've hit your weekly limit" }
            : {}),
        }),
      }
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    secrets: {
      ...secrets,
      delete: async (...args) => {
        if (!seat.deletes) throw Object.assign(new Error('the store refuses'), { status: 403 })
        return secrets.delete(...args)
      },
    },
    capabilities: async () => ({
      ...(await base.capabilities()),
      create: { runtimeAttachments: { mcp: true }, workspaceCheckpoint },
    }),
    create: async (input) => wrap(await base.create(input)),
    get: async (id) => {
      const environment = await base.get!(id)
      return environment && wrap(environment)
    },
  }
  const stored = async () => (await secrets.list!()).map(({ name: secret }) => secret)
  return { seat, stored, backend: { backend: 'provider' as const, provider } }
}

/** A manager with one seat at each of two providers. */
const twoSeats = testAgentProfile('root', {
  harness: 'claude-code',
  model: {
    provider: 'anthropic',
    default: 'claude-opus-5-5',
    metadata: { credentialSource: 'subscription' },
  },
  seats: [
    {
      harness: 'claude-code',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      selector: { kind: 'all-eligible' },
    },
    {
      harness: 'codex',
      provider: 'openai',
      model: 'gpt-6-sol',
      selector: { kind: 'all-eligible' },
      credentialSource: 'managed',
    },
  ],
})

/** The rows that end an environment, each of which its own provider must have admitted. */
async function expectTeardownsAtTheirProvider(runDir: string, runId: string) {
  const journal = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
  const admitted = journal.flatMap((event) =>
    event.kind === 'execution-admitted' && event.admission.phase === 'environment'
      ? [`${event.admission.provider} ${event.admission.environmentId}`]
      : [],
  )
  for (const event of journal)
    if (event.kind === 'environment-teardown')
      expect(admitted).toContain(`${event.provider} ${event.environmentId}`)
  return journal
}

it('takes back a secret it named as left at a provider that its manager then moved away from', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'moved-coordination-secret-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { coordination } = publicCoordination()
  const first = seatProvider(directory, 'first-provider', true)
  // It starts without the files of the other provider.
  const second = seatProvider(directory, 'second-provider', false)
  const selectSeat: SelectSeat = async ({ stageIndex, excludedSeatIds }) => {
    if (excludedSeatIds.length > 0)
      return { resumeAt: new Date(Date.now() + 3_600_000).toISOString() }
    return stageIndex === 0
      ? { seat: 'first-seat', backend: first.backend }
      : { seat: 'second-seat', backend: second.backend }
  }
  const runId = 'moved-coordination-secret'
  const open = async (operationId?: string) => {
    const { result } = await supervisePursuit(twoSeats, 'Do the work.', {
      pursuitId: runId,
      runId,
      runDir: join(directory, 'run'),
      backend: first.backend,
      driverBackend: first.backend,
      selectSeat,
      budget: { maxTokens: 1000, maxIterations: 20 },
      driverRetry: { transientOutageMs: 0, initialBackoffMs: 0, maxBackoffMs: 0 },
      continuation: testContinuation(),
      maxDepth: 0,
      teardownConfirmMs: 0,
      coordination,
      finalizer: () => 'done',
      // A reopened run first reads the earlier answer back, which takes no turn. Here only an answer
      // from the second provider passes.
      deliverable: { check: async () => !first.seat.limited || second.seat.turns > 0 },
      ...(operationId && { reopen: { operator: 'integration', reason: 'again', operationId } }),
    })
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    return result
  }

  first.seat.deletes = false
  const { secretsLeft: left } = await open()
  expect(left).toEqual([expect.objectContaining({ provider: 'first-provider' })])
  expect(await first.stored()).toEqual([left![0]!.name])
  expect(second.seat.turns).toBe(0)
  // The reopened manager takes that secret over, and its seat there has reached its limit.
  first.seat.deletes = true
  first.seat.limited = true
  const before = first.seat.turns
  // The manager that dies at the second provider leaves nothing at the first that no one knows of.
  let storedAtMove: string[] | undefined
  second.seat.onTurn = async () => {
    storedAtMove ??= await first.stored()
  }
  const moved = await open('reopen-1')
  expect(storedAtMove).toEqual([])
  expect(first.seat.turns).toBeGreaterThan(before)
  expect(second.seat.turns).toBeGreaterThan(0)
  expect(await first.stored()).toEqual([])
  expect(await second.stored()).toEqual([])
  expect(moved.secretsLeft).toBeUndefined()
  // The second provider cannot delete what the first one holds, so the result names it there.
  expect(moved.teardownUnconfirmed).toContainEqual(
    expect.objectContaining({
      label: 'scope owner workspace checkpoint',
      runtime: 'first-provider',
    }),
  )
  // No provider was asked about an environment of the other one.
  await expectTeardownsAtTheirProvider(join(directory, 'run'), runId)
}, 120_000)

it.each(['no checkpoint', 'a checkpoint'] as const)(
  'goes back to its first provider after a restart while the second has no seat left (%s)',
  async (left) => {
    const parent = await mkdtemp(join(tmpdir(), 'restarted-at-another-provider-'))
    onTestFinished(() => rm(parent, { recursive: true, force: true }))
    const { coordination } = publicCoordination()
    const runId = 'restarted-at-another-provider'
    const lived = join(parent, 'lived')
    const restarted = join(parent, 'restarted')
    await mkdir(lived)
    const open = async (
      directory: string,
      first: ReturnType<typeof seatProvider>,
      selectSeat: SelectSeat,
      signal: AbortSignal,
      accepted: boolean,
    ) =>
      await supervisePursuit(twoSeats, 'Do the work.', {
        pursuitId: runId,
        runId,
        runDir: join(directory, 'run'),
        backend: first.backend,
        driverBackend: first.backend,
        selectSeat,
        budget: { maxTokens: 1000, maxIterations: 20 },
        driverRetry: { transientOutageMs: 0, initialBackoffMs: 0, maxBackoffMs: 0 },
        continuation: testContinuation(),
        maxDepth: 0,
        teardownConfirmMs: 0,
        coordination,
        finalizer: () => 'done',
        deliverable: { check: async () => accepted && first.seat.turns > 0 },
        signal,
      }).catch((error: unknown) => {
        stopped = error
        return undefined
      })
    let stopped: unknown
    const noSeat = () => new SeatPauseError(new Date(Date.now() + 200).toISOString())

    // Both seats reach their limit, and the process dies in the pause that follows.
    const died = new AbortController()
    let copied: Promise<void> | undefined
    const die = async () => {
      copied ??= cp(lived, restarted, {
        recursive: true,
        filter: (path) => !basename(path).startsWith('supervise.lock'),
      })
      await copied
      died.abort(new Error('the process died'))
    }
    const before = [
      seatProvider(lived, 'first-provider', true),
      seatProvider(lived, 'second-provider', left === 'a checkpoint'),
    ] as const
    for (const { seat } of before) seat.limited = true
    // At this point the checkpoint is journaled and the delete is not.
    if (left === 'a checkpoint') before[1].seat.onDestroy = die
    await open(
      lived,
      before[0],
      async ({ stageIndex, excludedSeatIds }) => {
        if (excludedSeatIds.length === 0)
          return stageIndex === 0
            ? { seat: 'first-seat', backend: before[0].backend }
            : { seat: 'second-seat', backend: before[1].backend }
        if (stageIndex === 0) return { resumeAt: new Date(Date.now() + 3_600_000).toISOString() }
        if (left === 'no checkpoint') await die()
        throw noSeat()
      },
      AbortSignal.any([died.signal, AbortSignal.timeout(40_000)]),
      false,
    )
    expect(copied, String(stopped)).toBeDefined()
    expect(before[1].seat.turns).toBe(1)

    // The restarted process never gets a seat, and so no handle, at the second provider.
    const first = seatProvider(restarted, 'first-provider', true)
    const opened = await open(
      restarted,
      first,
      async ({ stageIndex }) => {
        if (stageIndex === 0) return { seat: 'first-seat', backend: first.backend }
        throw noSeat()
      },
      AbortSignal.timeout(40_000),
      true,
    )
    const journal = await expectTeardownsAtTheirProvider(join(restarted, 'run'), runId)
    expect(
      journal.flatMap((event) => (event.kind === 'seat-paused' ? [event.detail ?? ''] : [])),
    ).not.toContainEqual(expect.stringContaining('seat switch waits'))
    expect(opened?.result.kind, JSON.stringify(opened?.result) ?? String(stopped)).toBe('winner')
    // The dead process stored its secret there, and this one never comes to that provider.
    expect(opened?.result.secretsLeft).toEqual([
      expect.objectContaining({ provider: 'second-provider' }),
    ])
    // Its computer there still stands, and the result says so.
    const there = journal.flatMap((event) =>
      event.kind === 'execution-admitted' &&
      event.admission.phase === 'environment' &&
      event.admission.provider === 'second-provider'
        ? [event.admission.environmentId]
        : [],
    )[0]
    expect(opened?.result.teardownUnconfirmed).toContainEqual(
      expect.objectContaining({
        kept: [{ provider: 'second-provider', environmentId: there, keptFor: 'evidence' }],
      }),
    )
  },
  120_000,
)

it('says why a manager waits that cannot leave a provider without checkpoints, and what ends it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'waits-without-checkpoint-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const { coordination } = publicCoordination()
  const runId = 'waits-without-checkpoint'
  const first = seatProvider(directory, 'first-provider', false)
  const second = seatProvider(directory, 'second-provider', false)
  first.seat.limited = true
  const { result, pursuit } = await supervisePursuit(twoSeats, 'Do the work.', {
    pursuitId: runId,
    runId,
    runDir: join(directory, 'run'),
    backend: first.backend,
    driverBackend: first.backend,
    selectSeat: async ({ stageIndex, excludedSeatIds }) => {
      if (excludedSeatIds.length > 0)
        return { resumeAt: new Date(Date.now() + 3_600_000).toISOString() }
      return stageIndex === 0
        ? { seat: 'first-seat', backend: first.backend }
        : { seat: 'second-seat', backend: second.backend }
    },
    // The manager asks again every two minutes, so the run ends in its first wait.
    budget: { maxTokens: 1000, maxIterations: 20, deadlineMs: 15_000 },
    driverRetry: { transientOutageMs: 0, initialBackoffMs: 0, maxBackoffMs: 0 },
    continuation: testContinuation(),
    maxDepth: 0,
    teardownConfirmMs: 0,
    coordination,
    finalizer: () => 'done',
    deliverable: { check: async () => second.seat.turns > 0 },
  })
  expect(second.seat.turns).toBe(0)
  const why = expect.stringMatching(
    /cannot create an environment from a checkpoint.*delete it at provider first-provider; otherwise cancel the run/,
  )
  expect(result).toMatchObject({ kind: 'no-winner', seatWaits: [{ id: runId, detail: why }] })
  expect(pursuit.runs).toEqual([expect.objectContaining({ gateDetail: why })])
}, 60_000)
