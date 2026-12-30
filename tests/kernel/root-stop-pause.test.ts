import { existsSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRunCancellationAcknowledgement } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
  AgentTurnInput,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fullProfileMaterialization } from '../../src/agent/profile-materialization'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { BackendTransportError } from '../../src/errors'
import { awaitAbortable } from '../../src/runtime/retained-run-binding'
import { bridgeUpstreamError } from '../../src/runtime/supervise/bridge-protocol'
import {
  type DriverAttemptRecord,
  HarnessTurnFailedError,
} from '../../src/runtime/supervise/driver-attempt-evidence'
import { driverChild } from '../../src/runtime/supervise/driver-executor'
import { cancelRun, runCancelRequestFile } from '../../src/runtime/supervise/run-cancellation'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import {
  readWorkerSteerAcknowledgement,
  supervisorRunDir,
  writeWorkerSteer,
} from '../../src/runtime/supervise/run-layout'
import { supervise } from '../../src/runtime/supervise/supervise'
import type {
  Agent,
  AgentSpec,
  Executor,
  SpawnEvent,
  SupervisedResult,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { coordinationProxy } from '../helpers/coordination-proxy'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { runtimeToolDeclarations, testAgentProfile } from './test-agent-profile'

/*
 * Opted-in recoverable root stops journal one `paused` row for the operator.
 * Terminal driver refusals settle immediately even when `driverRetry.pauseRootStops` is enabled.
 * A solve, named cancel or declared deadline can end the remaining recoverable waits.
 * Every case runs `supervise()` on a real run directory and journal, faking only the harness drive.
 */

type Paused = Extract<SpawnEvent, { kind: 'paused' }>

const directories: string[] = []
const proxies: Awaited<ReturnType<typeof coordinationProxy>>[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()))
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function runDirectory(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'root-stop-pause-'))
  directories.push(dir)
  return dir
}

async function callTool(url: string, name: string, args: Record<string, unknown>): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  if (!response.ok) throw new Error(`coordination MCP returned ${response.status}`)
}

/** A journal that hands each `paused` row to the test as soon as it is durable. */
function pacedJournal(dir: string, onPaused: (row: Paused) => void): FileSpawnJournal {
  class PacedJournal extends FileSpawnJournal {
    override async appendEvent(root: string, event: SpawnEvent): Promise<void> {
      await super.appendEvent(root, event)
      if (event.kind === 'paused') onPaused(event)
    }
  }
  return new PacedJournal(join(dir, 'spawn-journal.jsonl'))
}

/** No continuation deadline; terminal driver refusals still settle immediately. */
function openContinuation() {
  const { deadline: _deadline, ...policy } = testContinuation({ maxBarren: 2 })
  return policy
}

const minutes = (ms: number) => ms / 60_000

/** A leaf that holds its reservation, spending no tokens, until `held` resolves. */
function poolHolder(held: Promise<void>): Agent<unknown, unknown> {
  const executor: Executor<string> = {
    runtime: 'router',
    execute(): AsyncIterable<UsageEvent> {
      return (async function* () {
        await held
        yield { kind: 'iteration' }
      })()
    },
    teardown: async () => ({ destroyed: true }),
    resultArtifact: () => ({
      outRef: 'mock:pool-holder',
      out: 'released',
      verdict: { score: 0, valid: true },
      spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
    }),
  }
  const executorSpec: AgentSpec = {
    profile: testAgentProfile('pool-holder', { harness: 'cli-base' }),
    harness: null,
    executor: executor as Executor<unknown>,
  }
  return { name: 'pool-holder', act: async () => 'released', executorSpec } as Agent<
    unknown,
    unknown
  > & { executorSpec: AgentSpec }
}

/** These roots never spawn: the drive is the process boundary under test. */
function noWorkers(): never {
  throw new Error('this root does not spawn workers')
}

describe('an opted-in root pauses where it used to stop', () => {
  it('ends a budget pause on a steer, pauses again while the pool stays spent, and reads the steer once budget returns', async () => {
    // A worker's reservation and the root's turn spend the pool; its release returns the budget.
    const dir = await runDirectory()
    const runId = 'budget-steer'
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    let releaseWorker!: () => void
    const workerHeld = new Promise<void>((resolve) => {
      releaseWorker = resolve
    })
    const rows: Paused[] = []
    const acks: unknown[] = []
    class BudgetJournal extends FileSpawnJournal {
      override async appendEvent(root: string, event: SpawnEvent): Promise<void> {
        await super.appendEvent(root, event)
        if (event.kind !== 'paused') return
        rows.push(event)
        if (rows.length === 1) {
          writeWorkerSteer(dir, runId, runId, { operationId: 'steer-budget', message: 'raise it' })
        } else if (rows.length === 2) {
          acks.push(readWorkerSteerAcknowledgement(supervisorRunDir(dir, runId), 'steer-budget'))
          releaseWorker()
        }
      }
    }
    const journal = new BudgetJournal(join(dir, 'spawn-journal.jsonl'))
    const tasks: string[] = []
    const result = (await supervise(
      testAgentProfile('budget-root', {
        harness: 'codex',
        tools: runtimeToolDeclarations('spawn_worker'),
      }),
      'Deliver the word done.',
      {
        runDir: dir,
        runId,
        journal,
        steerDir: supervisorRunDir(dir, runId),
        budget: { maxIterations: 100, maxTokens: 10_000 },
        perWorker: { maxIterations: 10, maxTokens: 9_000 },
        makeWorkerAgent: () => poolHolder(workerHeld),
        teardownConfirmMs: 0,
        hooks: {
          onEvent(event) {
            // The pool gets the reservation back before the worker's settlement is durable. Its
            // settled event marks both done, so only then does the clock jump over the pause.
            if (event.target === 'agent.child' && event.phase === 'after')
              vi.advanceTimersByTime(rows[1]!.pauseMs)
          },
        },
        driveHarness: async ({ coordinationMcpUrl, scope, task }) => {
          tasks.push(String(task))
          if (tasks.length === 1) {
            await callTool(coordinationMcpUrl, 'spawn_worker', {
              profile: testAgentProfile('pool-holder', { harness: 'cli-base' }),
              task: 'hold the pool',
            })
            // The root's own turn spends what the reservation left.
            await scope.meter({
              iterations: 1,
              tokens: { input: scope.budget.tokensLeft, output: 0 },
              usd: 0,
              ms: 1,
            })
            return
          }
          if (tasks.length !== 3) return
          // The cancel cuts the drive it lands in, as it cuts a live harness turn.
          cancelRun(dir, 'stop-budget', { operator: 'test-operator', reason: 'steer read' })
          await awaitAbortable(new Promise(() => {}), scope.signal)
        },
        driverRetry: { pauseRootStops: true, initialBackoffMs: 1, maxBackoffMs: 1 },
        deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
        continuation: openContinuation(),
      },
    )) as SupervisedResult<unknown>

    expect(
      rows.map((row) => [row.replacesStop, row.cause, row.streak, minutes(row.pauseMs)]),
    ).toEqual([
      ['budget-exhausted', 'budget-exhausted', 1, 5],
      ['budget-exhausted', 'budget-exhausted', 2, 10],
    ])
    // The steer ended the first pause without the clock moving; the pool was still spent.
    expect(Date.parse(rows[1]!.at) - Date.parse(rows[0]!.at)).toBeLessThan(60_000)
    // It stayed queued through the second pause: the turn the returned budget admitted is told it
    // waits, and the wake that turn ends in hands it over.
    expect(tasks).toHaveLength(3)
    expect(tasks[1]).toContain(`Events waiting for you: 2 (lead-message; settled from ${runId}:s0)`)
    expect(tasks[2]).toContain('"type":"lead-message"')
    expect(tasks[2]).toContain('raise it')
    // While the spent pool held the root, the steer's acknowledgement named that pause at once.
    expect(acks).toEqual([
      expect.objectContaining({
        effect: 'unknown',
        pausedOn: { stop: 'budget-exhausted', tokensLeft: expect.any(Number) },
      }),
    ])
    const left = (acks[0] as { pausedOn: { tokensLeft: number } }).pausedOn.tokensLeft
    expect(left).toBeLessThanOrEqual(0)
    expect(result).toMatchObject({
      kind: 'no-winner',
      reason: 'cancelled',
      operator: 'test-operator',
    })
    expect(result.continuation).toMatchObject({ ended: 'aborted', stopPauses: 2 })
  }, 60_000)

  it('keeps a refunded root behind the provider reset when a steer arrives during its budget pause', async () => {
    const dir = await runDirectory()
    const runId = 'refunded-root-quota'
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    // real-work-benchmark-20261202c, row 783: a five-minute budget pause preceded a 03:27Z reset.
    const resetAt = new Date(Date.now() + 4 * 60 * 60_000).toISOString()
    let releaseWorker!: () => void
    const workerHeld = new Promise<void>((resolve) => {
      releaseWorker = resolve
    })
    const rows: Paused[] = []
    const admissions: number[] = []
    const journal = pacedJournal(dir, (row) => {
      rows.push(row)
      if (rows.length === 1) {
        releaseWorker()
        writeWorkerSteer(dir, runId, runId, { operationId: 'budget-refund', message: 'continue' })
      }
      // Advance to the time the supervisor actually chose, including an early retry on old code.
      setTimeout(() => vi.advanceTimersByTime(row.pauseMs + 1), 200)
    })
    await supervise(
      testAgentProfile('quota-root', {
        harness: 'codex',
        tools: runtimeToolDeclarations('spawn_worker'),
      }),
      'Deliver the word done.',
      {
        runDir: dir,
        runId,
        journal,
        steerDir: supervisorRunDir(dir, runId),
        budget: { maxIterations: 100, maxTokens: 10_000 },
        perWorker: { maxIterations: 10, maxTokens: 9_000 },
        makeWorkerAgent: () => poolHolder(workerHeld),
        teardownConfirmMs: 0,
        driveHarness: async ({ coordinationMcpUrl, scope }) => {
          admissions.push(Date.now())
          if (admissions.length === 1) {
            await callTool(coordinationMcpUrl, 'spawn_worker', {
              profile: testAgentProfile('pool-holder', { harness: 'cli-base' }),
              task: 'hold the pool',
            })
            await scope.meter({
              iterations: 1,
              tokens: { input: scope.budget.tokensLeft, output: 0 },
              usd: 0,
              ms: 1,
            })
            throw new HarnessTurnFailedError('opencode', {
              error: 'HTTP 429: provider quota exhausted',
              failure: { kind: 'capacity', code: 'provider_quota_exhausted', resetAt },
            })
          }
          cancelRun(dir, 'after-reset', { operator: 'test-operator', reason: 'resume observed' })
          await awaitAbortable(new Promise(() => {}), scope.signal)
        },
        driverRetry: { pauseRootStops: true },
        continuation: openContinuation(),
      },
    )
    expect(rows[0]).toMatchObject({ replacesStop: 'budget-exhausted', resumeAt: resetAt })
    expect(admissions).toHaveLength(2)
    expect(admissions[1]).toBeGreaterThanOrEqual(Date.parse(resetAt))
  }, 60_000)

  it('ends a barren pause on a steer and tells the steered turn the time it waited', async () => {
    // board-debruijn-cert-glm54-on-20261127a (2026-11-27): six barren re-entries paused its opted-in
    // root for 60 minutes at 21:04:52Z. The Lab's interrupting note reached the root's inbox at
    // 21:50:31Z, and the root slept on to 22:04:52Z, so the Lab stopped the run as silent.
    const dir = await runDirectory()
    const runId = 'barren-steer'
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
    const pauses: Array<Extract<SpawnEvent, { kind: 'barren-pause' }>> = []
    class SteeredJournal extends FileSpawnJournal {
      override async appendEvent(root: string, event: SpawnEvent): Promise<void> {
        await super.appendEvent(root, event)
        if (event.kind !== 'barren-pause' || pauses.push(event) > 1) return
        writeWorkerSteer(dir, runId, runId, {
          operationId: 'silence-note',
          message: 'Say in one line what you are waiting on, then continue.',
        })
        // A pause the steer leaves standing ends on the clock, so the red case still settles.
        setTimeout(() => vi.advanceTimersByTime(event.pauseMs), 15_000)
      }
    }
    const journal = new SteeredJournal(join(dir, 'spawn-journal.jsonl'))
    const drives: Array<{ readonly at: number; readonly task: string }> = []
    const result = (await supervise(
      testAgentProfile('barren-root', {
        harness: 'codex',
        tools: runtimeToolDeclarations('submit_result'),
      }),
      'Deliver the word done.',
      {
        runDir: dir,
        runId,
        journal,
        steerDir: supervisorRunDir(dir, runId),
        budget: { maxIterations: 100, maxTokens: 10_000 },
        perWorker: { maxIterations: 10, maxTokens: 1_000 },
        makeWorkerAgent: noWorkers,
        teardownConfirmMs: 0,
        // Every drive delivers nothing; the drive after the pause stops the run.
        driveHarness: async ({ scope, task }) => {
          drives.push({ at: Date.now(), task: String(task) })
          if (pauses.length === 0) return
          cancelRun(dir, 'stop-barren', { operator: 'test-operator', reason: 'steer read' })
          await awaitAbortable(new Promise(() => {}), scope.signal)
        },
        driverRetry: { pauseRootStops: true, initialBackoffMs: 1, maxBackoffMs: 1 },
        deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
        continuation: openContinuation(),
      },
    )) as SupervisedResult<unknown>

    // The second barren re-entry at maxBarren 2 paces the root for 5 minutes.
    expect(pauses.map((pause) => [pause.streak, minutes(pause.pauseMs)])).toEqual([[2, 5]])
    // The steer ended the pause: the drive after it began within a minute, not at its resumeAt.
    const pausedAt = Date.parse(pauses[0]!.at)
    const steered = drives.find((drive) => drive.task.includes('delivered nothing'))
    expect(steered).toBeDefined()
    expect(steered!.at - pausedAt).toBeLessThan(60_000)
    expect(steered!.task).toContain('lead-message')
    // The turn is told the wait it had, not the pause the ladder planned.
    expect(steered!.task).toContain('Runtime waited 0 minutes before this turn.')
    const records = ((await journal.loadTree(runId)) ?? []).flatMap((event) =>
      event.kind === 'driver-attempt' ? [event.record as DriverAttemptRecord] : [],
    )
    const paced = records.filter((record) => record.barrenPauseMs !== undefined)
    expect(paced).toHaveLength(1)
    expect(paced[0]!.barrenPauseMs).toBeLessThan(60_000)
    expect(result).toMatchObject({
      kind: 'no-winner',
      reason: 'cancelled',
      operator: 'test-operator',
    })
  }, 60_000)

  it('settles an unchanged pending invocation even when root pauses are enabled', async () => {
    const dir = await runDirectory()
    const proxy = await coordinationProxy()
    proxies.push(proxy)
    const runDir = join(dir, 'run')
    const context = createFileRunContext(runDir)
    const dispatched: AgentTurnInput[] = []
    const lost = new Set<string>()
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      dispatch: async (turn) => {
        const session = await environment.dispatch!(turn)
        if (!dispatched.some((prior) => prior.executionId === turn.executionId))
          dispatched.push(turn)
        if (dispatched.length >= 2 && turn.executionId) lost.add(turn.executionId)
        return session
      },
      session: (id, options) => {
        const session = environment.session!(id, options)
        const executionId = options?.controlRef?.executionId
        return {
          ...session,
          result: async () => {
            if (executionId !== undefined && lost.has(executionId))
              throw Object.assign(new Error('retained run not found'), { status: 404 })
            return session.result()
          },
          cancelRun: async (request): Promise<AgentRunCancellationAcknowledgement> => ({
            operationId: request.operationId,
            requestDigest: request.requestDigest,
            run: request.run,
            status: 'accepted',
            effect: 'cancelled',
          }),
        }
      },
    })
    const base = durableRetainedProvider(join(dir, 'provider.json'))
    const provider: AgentEnvironmentProvider = {
      ...base,
      capabilities: async () => ({
        ...(await base.capabilities()),
        create: { runtimeAttachments: { mcp: true } },
      }),
      create: async (input) => wrap(await base.create(input)),
      get: async (id) => {
        const environment = await base.get!(id)
        return environment ? wrap(environment) : null
      },
    }
    const runId = 'stop-pause-pending'
    const rows: Paused[] = []
    const journal = pacedJournal(runDir, (row) => {
      rows.push(row)
    })
    const result = (await supervise(
      testAgentProfile('pending-root', {
        harness: 'codex',
        tools: runtimeToolDeclarations('submit_result'),
      }),
      'Produce the answer.',
      {
        runDir,
        runId,
        journal,
        blobs: context.blobs,
        backend: { backend: 'provider', provider },
        driverBackend: { backend: 'provider', provider },
        budget: { maxIterations: 100, maxTokens: 1000 },
        driverRetry: {
          pauseRootStops: true,
          transientOutageMs: 0,
          initialBackoffMs: 0,
          maxBackoffMs: 0,
          unavailablePauseMs: 1,
          maxUnavailablePauseMs: 1,
        },
        continuation: openContinuation(),
        retainedAtSettlement: 'release',
        teardownConfirmMs: 0,
        deliverable: { describe: 'the answer', check: () => false },
        coordination: {
          authentication: {
            signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
          },
          publicUrl: (address) => {
            proxy.forwardTo(address.port)
            return `${proxy.url}/manager`
          },
        },
      },
    )) as SupervisedResult<unknown>
    const events = ((await journal.loadTree(runId)) ?? []).filter((event) => event.id === runId)
    expect(events.filter((event) => event.kind === 'execution-abandoned')).toHaveLength(1)
    expect(rows).toEqual([])
    expect(result).toMatchObject({ kind: 'no-winner', reason: 'driver-failed' })
    expect(result.continuation).toMatchObject({ ended: 'pending-unresolved', stopPauses: 0 })
  }, 60_000)

  it('settles an unchanged content-filter refusal and names it instead of pausing the root', async () => {
    const dir = await runDirectory()
    const proxy = await coordinationProxy()
    proxies.push(proxy)
    const runDir = join(dir, 'run')
    const context = createFileRunContext(runDir)
    const refusal =
      'codex execution failed: This content was flagged for possible cybersecurity risk. If ' +
      'this seems wrong, try rephrasing your request. (exit code 1)'
    let dispatches = 0
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      dispatch: async (turn) => {
        dispatches += 1
        return environment.dispatch!(turn)
      },
      session: (id, options) => {
        const session = environment.session!(id, options)
        return {
          ...session,
          result: async () => ({ ...(await session.result()), success: false, error: refusal }),
          cancelRun: async (request): Promise<AgentRunCancellationAcknowledgement> => ({
            operationId: request.operationId,
            requestDigest: request.requestDigest,
            run: request.run,
            status: 'accepted',
            effect: 'cancelled',
          }),
        }
      },
    })
    const base = durableRetainedProvider(join(dir, 'provider.json'))
    const provider: AgentEnvironmentProvider = {
      ...base,
      capabilities: async () => ({
        ...(await base.capabilities()),
        create: { runtimeAttachments: { mcp: true } },
      }),
      create: async (input) => wrap(await base.create(input)),
      get: async (id) => {
        const environment = await base.get!(id)
        return environment ? wrap(environment) : null
      },
    }
    const runId = 'stop-pause-content-filter'
    const rows: Paused[] = []
    const journal = pacedJournal(runDir, (row) => {
      rows.push(row)
    })
    const result = (await supervise(
      testAgentProfile('refused-root', {
        harness: 'codex',
        tools: runtimeToolDeclarations('submit_result'),
      }),
      'Produce the answer.',
      {
        runDir,
        runId,
        journal,
        blobs: context.blobs,
        backend: { backend: 'provider', provider },
        driverBackend: { backend: 'provider', provider },
        budget: { maxIterations: 100, maxTokens: 1000 },
        // Discovery's root policy (runner/play-compile.mjs), with the backoff removed.
        driverRetry: {
          pauseRootStops: true,
          maxConsecutiveFailures: 12,
          transientOutageMs: Number.MAX_SAFE_INTEGER,
          initialBackoffMs: 0,
          maxBackoffMs: 0,
        },
        continuation: openContinuation(),
        retainedAtSettlement: 'release',
        teardownConfirmMs: 0,
        deliverable: { describe: 'the answer', check: () => false },
        coordination: {
          authentication: {
            signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
          },
          publicUrl: (address) => {
            proxy.forwardTo(address.port)
            return `${proxy.url}/manager`
          },
        },
      },
    )) as SupervisedResult<unknown>
    expect(dispatches).toBe(2)
    expect(rows).toEqual([])
    expect(result).toMatchObject({ kind: 'no-winner', reason: 'driver-failed' })
    expect(JSON.stringify(result)).toContain(
      'This content was flagged for possible cybersecurity risk',
    )
    expect(result.continuation).toMatchObject({ ended: 'repeated-failure', stopPauses: 0 })
  }, 60_000)

  it.each([true])(
    'retries an AbortError the run did not issue, with no pause row (pauseRootStops=%s)',
    async (pauseRootStops) => {
      const dir = await runDirectory()
      const rows: Paused[] = []
      const attempts: DriverAttemptRecord[] = []
      const journal = pacedJournal(dir, (row) => rows.push(row))
      const startedAt = Date.now()
      const starts: number[] = []
      const result = (await supervise(
        testAgentProfile('lost-stream-root', {
          harness: 'codex',
          tools: runtimeToolDeclarations('submit_result'),
        }),
        'Deliver the word done.',
        {
          runDir: dir,
          runId: 'lost-stream',
          journal,
          budget: { maxIterations: 100, maxTokens: 10_000 },
          makeWorkerAgent: noWorkers,
          driveHarness: async ({ coordinationMcpUrl }) => {
            starts.push(Date.now())
            if (starts.length === 1) {
              throw new DOMException('bridgeExecutor: turn aborted', 'AbortError')
            }
            await callTool(coordinationMcpUrl, 'submit_result', { result: 'done' })
          },
          driverRetry: { pauseRootStops, initialBackoffMs: 1, maxBackoffMs: 1 },
          deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
          continuation: openContinuation(),
          onDriverAttempt: (record) => void attempts.push(record),
        },
      )) as SupervisedResult<unknown>
      expect(result.kind).toBe('winner')
      expect(attempts[0]).toMatchObject({ classification: 'transient' })
      expect(attempts[0]?.stop).toBeUndefined()
      expect(starts[1]! - startedAt).toBeLessThan(10_000)
      expect(rows).toEqual([])
    },
    30_000,
  )

  it('keeps a nested manager’s stop: it settles down on its first terminal failure', async () => {
    const dir = await runDirectory()
    const rows: Paused[] = []
    const journal = pacedJournal(dir, (row) => rows.push(row))
    const childTools = runtimeToolDeclarations('spawn_worker')
    let rootDrives = 0
    let childDrives = 0
    await supervise(
      testAgentProfile('root', { harness: 'codex', tools: childTools }),
      'Delegate once.',
      {
        runDir: dir,
        runId: 'nested-stop',
        journal,
        backend: {
          backend: 'router',
          routerBaseUrl: 'http://unused.invalid',
          routerKey: 'unused',
          model: 'unused/model',
        },
        budget: { maxIterations: 20, maxTokens: 20_000 },
        perWorker: { maxIterations: 6, maxTokens: 2_000 },
        driveHarness: async ({ authoredProfile, coordinationMcpUrl }) => {
          if (authoredProfile.name === 'child') {
            childDrives += 1
            throw new BackendTransportError('bridge', 'HTTP 401 unauthorized', { status: 401 })
          }
          rootDrives += 1
          if (rootDrives === 1) {
            await callTool(coordinationMcpUrl, 'spawn_worker', {
              profile: testAgentProfile('child', { harness: 'codex', tools: childTools }),
              task: 'fail',
              key: 'nested-child',
            })
          }
        },
        driveHarnessMaterialization: fullProfileMaterialization,
        driverRetry: { pauseRootStops: true, initialBackoffMs: 1 },
      },
    )
    expect(childDrives).toBe(1)
    expect(rows).toEqual([])
    const settled = ((await journal.loadTree('nested-stop')) ?? []).filter(
      (event): event is Extract<SpawnEvent, { kind: 'settled' }> =>
        event.kind === 'settled' && event.id !== 'nested-stop',
    )
    expect(settled).toEqual([expect.objectContaining({ status: 'down' })])
  }, 30_000)

  it('settles capacity whose reset cannot fit the deadline even with root pauses enabled', async () => {
    const dir = await runDirectory()
    const runId = 'quota-deadline'
    const rows: Paused[] = []
    const journal = pacedJournal(dir, (row) => {
      rows.push(row)
      cancelRun(dir, 'unexpected-pause', { operator: 'test', reason: 'reset cannot fit' })
    })
    const refusal = bridgeUpstreamError(
      {
        type: 'upstream_unavailable',
        message: 'Provider requested a later retry',
        resetAt: new Date(Date.now() + 7_200_000).toISOString(),
      },
      'bridge stream error',
    )
    const result = await supervise(testAgentProfile('root', { harness: 'codex' }), 'task', {
      runDir: dir,
      runId,
      journal,
      budget: { maxIterations: 10, maxTokens: 100, deadlineMs: 3_600_000 },
      driveHarness: async () => {
        throw refusal
      },
      driverRetry: { pauseRootStops: true },
      makeWorkerAgent: noWorkers,
    })
    const events = (await journal.loadTree(runId)) ?? []
    expect(events.filter((event) => event.kind === 'driver-attempt')).toMatchObject([
      {
        record: {
          attempt: 1,
          classification: 'unavailable',
          stop: 'deadline',
          unavailableSignal: 'upstream_unavailable',
          error: expect.stringContaining(refusal.message),
        },
      },
    ])
    expect(rows).toEqual([])
    expect(result).toMatchObject({ kind: 'no-winner', reason: 'driver-failed' })
    expect(result.continuation).toMatchObject({ attempts: 1, ended: 'deadline', stopPauses: 0 })
  }, 30_000)

  // Retained usage before the last worker settled. Even if that worker returned all
  // 24,000 tokens, the other two actors had already spent 5,876 over the entire cap.
  it.each([
    ['tokens', 'interrupted'],
    ['resource', 'returned'],
  ] as const)(
    'settles an overdrawn %s pool with a live child after the drive %s',
    async (channel, outcome) => {
      const dir = await runDirectory()
      const runId = `unrecoverable-${channel}`
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      class LedgerJournal extends FileSpawnJournal {
        override async appendEvent(root: string, event: SpawnEvent): Promise<void> {
          await super.appendEvent(root, event)
          if (event.kind === 'driver-attempt' && event.id === runId) release.resolve()
          if (event.kind === 'paused')
            cancelRun(dir, 'unexpected-pause', { operator: 'test', reason: 'refund cannot pay' })
        }
      }
      const journal = new LedgerJournal(join(dir, 'spawn-journal.jsonl'))
      const worker = driverChild(
        testAgentProfile('last-worker'),
        {
          name: 'last-worker',
          async act(task, scope) {
            started.resolve()
            await awaitAbortable(release.promise, scope.signal)
            return task
          },
        },
        journal,
      )
      const cap = (limit: number) =>
        channel === 'tokens'
          ? { maxTokens: limit }
          : { resources: { compute: { unit: 'units', limit } } }
      let beforeRefund: number | undefined
      const result = (await supervise(
        testAgentProfile('spent-root', {
          harness: 'codex',
          tools: runtimeToolDeclarations('spawn_worker'),
        }),
        'Deliver the word done.',
        {
          runDir: dir,
          runId,
          journal,
          budget: { ...cap(1_200_000), maxIterations: 100, deadlineMs: 30_000 },
          perWorker: { ...cap(24_000), maxIterations: 10 },
          makeWorkerAgent: noWorkers,
          driveHarness: async ({ scope }) => {
            const child = scope.spawn(worker, 'finish', {
              key: 'last',
              label: 'last worker',
              budget: { ...cap(24_000), maxIterations: 10 },
            })
            if (!child.ok) throw new Error('expected child admission')
            await awaitAbortable(started.promise, scope.signal)
            const amount = 1_173_293 + 32_583
            const charge = scope.meter({
              iterations: 1,
              tokens: { input: channel === 'tokens' ? amount : 0, output: 0 },
              ...(channel === 'resource' && {
                resources: { compute: { unit: 'units', amount, known: true } },
              }),
              usd: 0,
              ms: 1,
            })
            // An owner overdraw reports the named resource fault after recording the debit.
            if (channel === 'resource')
              await expect(charge).rejects.toThrow('resource compute: exceeded root limit')
            else await charge
            const b = scope.budget
            beforeRefund = b.resources?.compute?.remaining ?? b.tokensLeft
            if (outcome === 'interrupted')
              throw new BackendTransportError('bridge', 'execution cancelled', { status: 503 })
          },
          driverRetry: { pauseRootStops: true, initialBackoffMs: 1, maxBackoffMs: 1 },
          deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
          continuation: openContinuation(),
        },
      ).finally(() => release.resolve())) as SupervisedResult<unknown>
      const events = (await journal.loadTree(runId)) ?? []
      expect(beforeRefund).toBe(-29_876)
      expect(events.filter((event) => event.kind === 'paused')).toEqual([])
      const attempts = events.filter((e) => e.kind === 'driver-attempt' && e.id === runId)
      const record =
        outcome === 'interrupted'
          ? { stop: 'budget-exhausted' }
          : { stop: 'completed', repromptRefusedBy: 'budget-exhausted' }
      expect(attempts).toMatchObject([{ record }])
      expect(result).not.toMatchObject({ reason: 'cancelled' })
      expect(result.continuation).toMatchObject({ stopPauses: 0 })
    },
    45_000,
  )

  // Discovery circuit-method-transfer-gi-20261120a: a root with no workers spent its 60,000-token
  // pool, paused 5 then 10 minutes on a budget nothing could refund, and settled only on a cancel.
  it.each([
    ['returns with its contract unmet', 'unmet'],
    ['fails after its turn spent the pool', 'failed'],
  ] as const)(
    'settles a root whose spent pool nothing can refund when it %s',
    async (_label, shape) => {
      const dir = await runDirectory()
      const runId = `spent-pool-${shape}`
      const rows: Paused[] = []
      const journal = pacedJournal(dir, (row) => {
        rows.push(row)
        cancelRun(dir, 'unexpected-pause', { operator: 'test', reason: 'nothing can refund it' })
      })
      const result = (await supervise(
        testAgentProfile('spent-root', {
          harness: 'codex',
          tools: runtimeToolDeclarations('submit_result'),
        }),
        'Deliver the word done.',
        {
          runDir: dir,
          runId,
          journal,
          budget: { maxIterations: 100, maxTokens: 1_000, deadlineMs: 3_600_000 },
          makeWorkerAgent: noWorkers,
          driveHarness: async ({ scope }) => {
            await scope.meter({
              iterations: 1,
              tokens: { input: scope.budget.tokensLeft, output: 0 },
              usd: 0,
              ms: 1,
            })
            if (shape === 'failed')
              throw new BackendTransportError('bridge', 'HTTP 503 unavailable', { status: 503 })
          },
          driverRetry: { pauseRootStops: true, initialBackoffMs: 1, maxBackoffMs: 1 },
          deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
          continuation: openContinuation(),
        },
      )) as SupervisedResult<unknown>
      const attempts = ((await journal.loadTree(runId)) ?? []).filter(
        (event) => event.kind === 'driver-attempt',
      )
      expect(rows).toEqual([])
      expect(JSON.stringify(attempts.at(-1))).toContain('budget-exhausted')
      expect(result.kind).toBe('no-winner')
      expect(result).not.toMatchObject({ reason: 'cancelled' })
      expect(result.continuation).toMatchObject({ stopPauses: 0 })
    },
    30_000,
  )

  it('keeps today’s stop for a root that does not opt in', async () => {
    const dir = await runDirectory()
    const rows: Paused[] = []
    const journal = pacedJournal(dir, (row) => rows.push(row))
    const result = (await supervise(
      testAgentProfile('plain-root', {
        harness: 'codex',
        tools: runtimeToolDeclarations('submit_result'),
      }),
      'Deliver the word done.',
      {
        runDir: dir,
        runId: 'plain-stop',
        journal,
        budget: { maxIterations: 100, maxTokens: 10_000 },
        makeWorkerAgent: noWorkers,
        driveHarness: async () => {
          throw new BackendTransportError('bridge', 'HTTP 401 unauthorized', { status: 401 })
        },
        deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
        continuation: openContinuation(),
      },
    )) as SupervisedResult<unknown>
    expect(result).toMatchObject({ kind: 'no-winner', reason: 'driver-failed' })
    expect(result.continuation).toMatchObject({ ended: 'terminal-error', stopPauses: 0 })
    expect(rows).toEqual([])
  }, 30_000)
})

describe('a stop names its operator', () => {
  it('refuses a new cancel request with no operator and writes nothing', async () => {
    const dir = await runDirectory()
    expect(() => cancelRun(dir, 'anonymous', { reason: 'stop' })).toThrow(/operator/u)
    expect(() => cancelRun(dir, 'blank', { operator: '  ' })).toThrow(/operator/u)
    expect(existsSync(runCancelRequestFile(dir))).toBe(false)
  })

  it('replays a request and an acknowledgement written before the operator was required', async () => {
    const dir = await runDirectory()
    await mkdir(join(dir, 'cancellations'), { recursive: true })
    const at = '2026-10-20T00:00:00.000Z'
    writeFileSync(
      runCancelRequestFile(dir),
      JSON.stringify({
        operationId: 'legacy',
        at,
        source: 'discovery-lab/operator',
        reason: 'old',
      }),
    )
    expect(
      cancelRun(dir, 'legacy', { source: 'discovery-lab/operator', reason: 'old' }),
    ).toMatchObject({ operationId: 'legacy', effect: 'unknown' })
    const acknowledgement = {
      operationId: 'legacy',
      effect: 'cancelled' as const,
      requestedAt: at,
      observedAt: at,
      reason: 'old',
    }
    writeFileSync(join(dir, 'cancellations', 'run.json'), JSON.stringify(acknowledgement))
    expect(cancelRun(dir, 'legacy', { source: 'discovery-lab/operator', reason: 'old' })).toEqual(
      acknowledgement,
    )
  })
})
