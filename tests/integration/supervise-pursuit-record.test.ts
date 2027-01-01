import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRuntimeSupervisorRun } from '@tangle-network/agent-eval/supervisor-run'
import { canonicalCandidateJson, sha256Bytes } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileObserverJournal } from '../../src/durable/observer-journal'
import { projectPursuit } from '../../src/durable/observer-projection'
import {
  acquireRunDirectoryLock,
  RUN_DIRECTORY_LOCK_FILE,
  RunDirectoryLockedError,
} from '../../src/durable/run-lock'
import { durableRunToolSpans } from '../../src/durable/run-tool-spans'
import {
  FAILURE_RECORD_FILE,
  readFailureRecord,
  readSettleRecord,
  SETTLE_RECORD_FILE,
  SettledRunDirectoryError,
  settleRecordDigest,
  settleRecordJson,
} from '../../src/durable/settle-record'
import { closesCursorSlot } from '../../src/durable/spawn-journal/event-index'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { SupervisePursuitError, supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { WorkerSpawnContext } from '../../src/mcp/tools/coordination-contracts'
import {
  createEventsTools,
  type McpEventRecord,
  rootStreamEventSource,
} from '../../src/mcp/tools/events'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { awaitAbortable } from '../../src/runtime/retained-run-binding'
import {
  type RetainedExecutorContext,
  retainedExecutorSeamKey,
} from '../../src/runtime/supervise/retained-executor'
import { cancelRun, readRunCancellation } from '../../src/runtime/supervise/run-cancellation'
import type {
  DriveHarness,
  DriveHarnessOwnerContext,
} from '../../src/runtime/supervise/supervisor-agent'
import type {
  Agent,
  AgentSpec,
  Budget,
  Executor,
  ExecutorResult,
  SpawnJournal,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import { loadTopSnapshot } from '../../src/tui/top-snapshot'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { waitForState } from '../helpers/observable-state'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

const budget: Budget = { maxIterations: 100, maxTokens: 100_000 }
const perWorker: Budget = { maxIterations: 4, maxTokens: 1_000 }

it.each([true, false])(
  'records durable cancellation while a director waits on its child with teardown confirmed=%s',
  async (destroyed) => {
    const dir = await mkdtemp(join(tmpdir(), 'cancel-after-director-'))
    const cleanup = new AbortController()
    let started!: () => void
    let ended!: () => void
    const directorEnded = new Promise<void>((resolve) => {
      ended = resolve
    })
    const childStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    let aborted = false
    const pending = run(dir, 'cancel-after-director', {
      signal: cleanup.signal,
      childSettleGraceMs: 5_000,
      // An unconfirmed leaf never confirms, so a short retry window ends where one attempt did.
      teardownConfirmMs: 30,
      makeWorkerAgent: () =>
        deliveringLeaf(
          'waiting-child',
          async (signal) => {
            started()
            await new Promise<void>((resolve) => {
              const stop = () => {
                aborted = true
                resolve()
              }
              if (signal.aborted) stop()
              else signal.addEventListener('abort', stop, { once: true })
            })
          },
          destroyed,
        ),
      // The director ends its turn with the child running, so Runtime waits for the child.
      driveHarness: async ({ coordinationMcpUrl }: Parameters<DriveHarness>[0]) => {
        await jsonRpc(coordinationMcpUrl, 'tools/call', {
          name: 'spawn_worker',
          arguments: { profile: testAgentProfile('worker'), task: 'wait', label: 'worker' },
        })
        ended()
      },
    })
    try {
      await childStarted
      await directorEnded
      await new Promise<void>((resolve) => setImmediate(resolve))
      cancelRun(dir, 'cancel-drain', {
        operator: 'test-operator',
        reason: 'operator',
        source: 'test',
      })
      await expect.poll(() => aborted).toBe(true)
      const settled = await pending
      expect(aborted).toBe(true)
      const cancellation = readRunCancellation(dir, 'cancel-drain')
      expect(cancellation?.effect).toBe(destroyed ? 'cancelled' : 'unknown')
      if (!destroyed) {
        expect(settled.result.teardownUnconfirmed).toHaveLength(1)
        expect(cancellation?.detail).toContain(settled.result.teardownUnconfirmed?.[0]?.id)
        expect(settled.result.tree.nodes).toHaveLength(1)
      }
    } finally {
      cleanup.abort()
      await pending
      await rm(dir, { recursive: true, force: true })
    }
  },
)

it('fences a nested driver retry when durable cancellation races a backend failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cancel-nested-retry-'))
  let attempts = 0
  try {
    const result = await run(dir, 'cancel-nested-retry', {
      driveHarness: undefined,
      makeWorkerAgent: undefined,
      backend: {
        backend: 'router',
        routerBaseUrl: 'http://unused.invalid',
        routerKey: 'unused',
        model: 'unused/model',
      },
      driverRetry: { initialBackoffMs: 0, maxBackoffMs: 0 },
      childSettleGraceMs: 5_000,
      resolveDriveHarness: (context: DriveHarnessOwnerContext): DriveHarness => {
        if (context.depth === 0) {
          let drives = 0
          return async ({ coordinationMcpUrl }) => {
            drives += 1
            if (drives > 1) return
            await jsonRpc(coordinationMcpUrl, 'tools/call', {
              name: 'spawn_worker',
              arguments: {
                profile: testAgentProfile('manager', { tools: runtimeToolDeclarations('stop') }),
                task: 'work',
                label: 'manager',
              },
            })
          }
        }
        return async () => {
          attempts += 1
          cancelRun(dir, 'retry-race', {
            operator: 'test-operator',
            reason: 'operator',
            source: 'test',
          })
          throw new Error('bridge execution cancelled')
        }
      },
    })
    expect(attempts, JSON.stringify(result.result)).toBe(1)
    expect(result.result.kind).toBe('no-winner')
    expect(readRunCancellation(dir, 'retry-race')?.effect).toBe('cancelled')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function deliveringLeaf(
  name: string,
  beforeExecute?: (signal: AbortSignal) => Promise<void>,
  destroyed = true,
): Agent<unknown, unknown> {
  const executor: Executor<unknown> = {
    runtime: 'record-test-worker',
    execute(_task, signal) {
      return (async function* () {
        await beforeExecute?.(signal)
        yield { kind: 'iteration' } as UsageEvent
        yield { kind: 'tokens', input: 5, output: 5 } as UsageEvent
        yield { kind: 'cost', usd: 0, usdKnown: true, provenance: 'provider-receipt' } as UsageEvent
      })()
    },
    teardown: () => Promise.resolve({ destroyed }),
    resultArtifact: (): ExecutorResult<unknown> => ({
      outRef: `record:${name}`,
      out: { worker: name },
      verdict: { valid: true, score: 1 },
      spent: { iterations: 1, tokens: { input: 5, output: 5 }, usd: 0, ms: 0 },
    }),
  }
  const spec: AgentSpec = { profile: testAgentProfile(name), harness: null, executor }
  return { name, act: async () => ({ worker: name }), executorSpec: spec } as Agent<
    unknown,
    unknown
  > & { executorSpec: AgentSpec }
}

async function jsonRpc(url: string, method: string, params: unknown): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok) throw new Error(`coordination MCP returned ${response.status}`)
  const body = await response.json()
  if (body.error || body.result?.isError) throw new Error(JSON.stringify(body))
}

/** Spawns one worker and ends its turn; the wake that carries its settlement stops. */
function delegateOnce(): DriveHarness {
  let drives = 0
  return async ({ coordinationMcpUrl }) => {
    drives += 1
    if (drives === 1) {
      await jsonRpc(coordinationMcpUrl, 'tools/call', {
        name: 'spawn_worker',
        arguments: { profile: testAgentProfile('worker'), task: 'deliver', label: 'worker' },
      })
      return
    }
    await jsonRpc(coordinationMcpUrl, 'tools/call', { name: 'stop', arguments: {} })
  }
}

function run(runDir: string, runId: string, overrides: Record<string, unknown> = {}) {
  return supervisePursuit(
    testAgentProfile('record-root', {
      prompt: { systemPrompt: 'Delegate once, wait, then stop.' },
      tools: runtimeToolDeclarations('spawn_worker', 'stop'),
    }),
    'record one settled run',
    {
      pursuitId: 'pursuit:record',
      runId,
      runDir,
      budget,
      perWorker,
      driveHarness: delegateOnce(),
      makeWorkerAgent: () => deliveringLeaf('worker'),
      ...overrides,
    },
  )
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  )
}

describe('supervisePursuit durable terminal records', () => {
  let runDir: string
  beforeEach(async () => {
    runDir = await mkdtemp(join(tmpdir(), 'pursuit-record-'))
  })
  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  it('writes result.json as the canonical bytes of the returned result and releases the lock', async () => {
    const runId = 'run:record:settle'
    const executed = await run(runDir, runId)

    expect(executed.result.kind).toBe('winner')
    expect(executed.result.usage?.requestedModel).toEqual({
      id: 'offline-test-model',
      harness: 'opencode',
      provider: 'offline',
    })
    expect(executed.settlePath).toBe(join(runDir, SETTLE_RECORD_FILE))
    const bytes = await readFile(executed.settlePath, 'utf8')
    expect(bytes).toBe(settleRecordJson(executed.result))
    expect(bytes).toBe(canonicalCandidateJson(JSON.parse(JSON.stringify(executed.result))))
    // Canonical bytes make the file's digest the result's candidate digest.
    expect(sha256Bytes(new TextEncoder().encode(bytes))).toBe(settleRecordDigest(executed.result))

    // Eval's reader needs `kind` and `tree.root`, and the root must be the journal root.
    const record = JSON.parse(bytes) as { kind: string; tree: { root: string } }
    expect(record.kind).toBe('winner')
    expect(record.tree.root).toBe(runId)
    expect(await readSettleRecord(runDir)).toEqual(record)
    expect(await readSettleRecord(runDir, { usage: true })).toEqual(record)
    const sources = await readRuntimeSupervisorRun(runDir)
    expect(sources.result).toBe(bytes)

    expect(await exists(join(runDir, FAILURE_RECORD_FILE))).toBe(false)
    expect(await exists(join(runDir, RUN_DIRECTORY_LOCK_FILE))).toBe(false)
    expect(executed.pursuit.runs).toEqual([
      expect.objectContaining({ runId, attemptIndex: 0, resumeCount: 0, status: 'done' }),
    ])
  })

  it('records a result whose text holds half a character', () => {
    const cut = { kind: 'no-winner', tree: { root: 'r' }, reason: 'could not delete \ud83c' }
    const whole = { ...cut, reason: 'could not delete \ufffd' }
    expect(settleRecordJson(cut)).toBe(canonicalCandidateJson(whole))
    expect(settleRecordDigest(cut)).toBe(settleRecordDigest(whole))
  })

  it('releases the environment a retained child holds before recording the settle', async () => {
    // The Discovery Lab path the leak was measured on (2026-09-11): a pursuit whose child failed with
    // its retained execution unreconciled settled `no-winner`, recorded result.json, and kept the
    // child's sandbox running for 19 to 37 hours, because the settle record refuses the resume
    // that would have reconciled or released it. 18 of a 60-slot fleet were held that way.
    const stateFile = join(runDir, 'provider.json')
    const provider = (): AgentEnvironmentProvider => {
      const base = durableRetainedProvider(stateFile)
      // The retained execution is admitted and dispatched durably; its result read is lost.
      const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
        ...environment,
        session: (id, options) => ({
          ...environment.session!(id, options),
          result: async () => {
            throw new Error('provider result read lost')
          },
        }),
      })
      return {
        ...base,
        create: async (input) => wrap(await base.create(input)),
        get: async (id) => {
          const environment = await base.get!(id)
          return environment ? wrap(environment) : null
        },
      }
    }
    const held = (): string[] =>
      existsSync(stateFile)
        ? Object.keys(
            (JSON.parse(readFileSync(stateFile, 'utf8')) as { environments: object }).environments,
          )
        : []
    const retainedWorker = (): Agent<unknown, unknown> =>
      Object.assign(
        { name: 'retained-worker', act: async () => 'unused' },
        {
          executorSpec: {
            profile: testAgentProfile('retained-worker'),
            harness: null,
            executorFactory: providerAsExecutor(provider()),
          },
        },
      )

    const settled = await run(runDir, 'retained-release', { makeWorkerAgent: retainedWorker })

    expect(held()).toEqual([])
    expect(settled.result.teardownUnconfirmed).toBeUndefined()
    const events =
      (await new FileSpawnJournal(join(runDir, 'spawn-journal.jsonl')).loadTree(
        'retained-release',
      )) ?? []
    const admitted = events.flatMap((event) =>
      event.kind === 'execution-admitted' && event.admission.phase === 'environment'
        ? [{ id: event.id, environmentId: event.admission.environmentId }]
        : [],
    )
    expect(admitted).toHaveLength(1)
    // One receipt, naming the node and the provider's own environment id.
    expect(events.filter((event) => event.kind === 'environment-teardown')).toMatchObject([
      {
        id: admitted[0]?.id,
        provider: 'durable-test',
        environmentId: admitted[0]?.environmentId,
        destroyed: true,
      },
    ])
    expect(events.some((event) => event.kind === 'teardown-unconfirmed')).toBe(false)
    // The release closed the slot: one terminal record after the receipt, marked released.
    const terminal = events.filter(
      (event) => event.id === admitted[0]?.id && closesCursorSlot(event),
    )
    expect(terminal).toMatchObject([
      { kind: 'settled', status: 'down', retainedExecution: 'released' },
    ])
    expect(events.indexOf(terminal[0]!)).toBeGreaterThan(
      events.findIndex((event) => event.kind === 'environment-teardown'),
    )
    // The settle record still lands, so the run stays final — and it carries the yield, the
    // released marker on the tree, and the gap as a floor rather than a ceiling.
    const result = await readSettleRecord(runDir)
    expect(result).toBeDefined()
    if (result === undefined) return
    expect(result.fleetYield).toMatchObject({ releasedUnrecovered: 1, neverSettled: 0 })
    expect(result.tree.nodes.find((node) => node.id === admitted[0]?.id)).toMatchObject({
      retainedExecution: 'released',
    })
    expect(result.spendGaps).toEqual([
      expect.objectContaining({ id: admitted[0]?.id, kind: 'unreported' }),
    ])
    expect(result.spendGaps?.some((gap) => gap.kind === 'never-settled')).toBe(false)
    // The operator's projection says the same thing off the observer journal.
    const projected = projectPursuit(
      await new FileObserverJournal(settled.observerPath, 'pursuit:record').read(),
    )
    expect(projected.nodes.find((node) => node.id === admitted[0]?.id)).toMatchObject({
      status: 'down',
      retainedExecution: 'released',
      releasedAt: expect.any(Number),
    })
  })

  it("refuses retainedAtSettlement 'keep', which a settle record would contradict", async () => {
    await expect(run(runDir, 'keep-refused', { retainedAtSettlement: 'keep' })).rejects.toThrow(
      /retainedAtSettlement 'keep' cannot hold/,
    )
    expect(await exists(join(runDir, SETTLE_RECORD_FILE))).toBe(false)
  })

  it('refuses to re-enter a directory that holds a settle record, before touching the journal', async () => {
    const runId = 'run:record:reentry'
    const executed = await run(runDir, runId)
    const journalBefore = await readFile(executed.observerPath, 'utf8')

    const sameRun = await run(runDir, runId).catch((error) => error)
    expect(sameRun).toBeInstanceOf(SettledRunDirectoryError)
    expect((sameRun as Error).message).toContain(executed.settlePath)
    expect((sameRun as Error).message).toContain(runId)

    const otherRun = await run(runDir, 'run:record:other').catch((error) => error)
    expect(otherRun).toBeInstanceOf(SettledRunDirectoryError)
    expect((otherRun as Error).message).toContain('needs its own runDir')

    expect(await readFile(executed.observerPath, 'utf8')).toBe(journalBefore)
    expect(await readFile(executed.settlePath, 'utf8')).toBe(settleRecordJson(executed.result))
    expect(await exists(join(runDir, RUN_DIRECTORY_LOCK_FILE))).toBe(false)
  })

  it('shows the provider request trace on the inspected terminal outcome', async () => {
    const runId = 'run:record:trace'
    const traceId = 'ed764427c95548e4b72d66225d7af080'
    await run(runDir, runId, {
      driverRetry: { enabled: false },
      driveHarness: async () => {
        throw Object.assign(new Error('upstream timed out'), { traceId })
      },
    })
    const snapshot = await loadTopSnapshot(runDir, { runDir })
    expect(snapshot.supervisors.find((row) => row.id === runId)?.outcome).toMatchObject({
      kind: 'no-winner',
      reason: 'driver-failed',
      providerTraceId: traceId,
    })
  })

  it.each([
    { lead: 'threw', reason: 'driver-failed' },
    { lead: 'ended its turn', reason: 'all-children-down' },
  ])('records $reason when every worker is down and the lead $lead', async ({ lead, reason }) => {
    let drives = 0
    const { settlePath } = await run(runDir, 'run:record:workers-down', {
      driverRetry: { enabled: false },
      makeWorkerAgent: () =>
        deliveringLeaf('worker', async () => {
          throw new Error('worker crashed')
        }),
      // The second drive is the wake that carries the only worker's failure.
      driveHarness: (async ({ coordinationMcpUrl }) => {
        drives += 1
        if (drives === 1) {
          await jsonRpc(coordinationMcpUrl, 'tools/call', {
            name: 'spawn_worker',
            arguments: { profile: testAgentProfile('worker'), task: 'fail', label: 'worker' },
          })
        } else if (lead === 'threw') throw new Error('lead crashed')
        else await jsonRpc(coordinationMcpUrl, 'tools/call', { name: 'stop', arguments: {} })
      }) as DriveHarness,
    })
    expect(drives).toBe(2)
    const settled = JSON.parse(await readFile(settlePath, 'utf8'))
    expect(settled).toMatchObject({
      kind: 'no-winner',
      reason,
      fleetYield: { spawned: 1, down: 1 },
    })
    if (lead === 'threw') expect(settled.error.message).toContain('lead crashed')
    else expect(settled).not.toHaveProperty('error')
  })

  it('records a throw in failure.json, lets a corrected call re-enter, and keeps the attempts apart', async () => {
    const runId = 'run:record:retry'
    // r1's first attempt: the budget refused before any spawn, then the corrected input resumed.
    const failed = await run(runDir, runId, {
      budget: { ...budget, deadlineMs: Number.NaN },
    }).catch((error) => error)
    expect(failed).toBeInstanceOf(SupervisePursuitError)
    expect((failed as SupervisePursuitError).failurePath).toBe(join(runDir, FAILURE_RECORD_FILE))
    const failure = await readFailureRecord(runDir)
    expect(failure).toMatchObject({
      runId,
      pursuitId: 'pursuit:record',
      error: { name: 'Error', message: expect.stringMatching(/deadlineMs/) },
    })
    expect(Number.isFinite(Date.parse(failure?.at ?? ''))).toBe(true)
    expect(await exists(join(runDir, SETTLE_RECORD_FILE))).toBe(false)
    expect(await exists(join(runDir, RUN_DIRECTORY_LOCK_FILE))).toBe(false)
    expect((failed as SupervisePursuitError).pursuit.runs).toEqual([
      expect.objectContaining({ runId, attemptIndex: 0, status: 'down' }),
    ])

    const executed = await run(runDir, runId)
    expect(executed.result.kind).toBe('winner')
    expect(await readFile(executed.settlePath, 'utf8')).toBe(settleRecordJson(executed.result))
    // The failure record stays as history; the settle record is the terminal state.
    expect(await readFailureRecord(runDir)).toEqual(failure)

    const replayed = projectPursuit(
      await new FileObserverJournal(executed.observerPath, 'pursuit:record').read(),
    )
    expect(replayed).toEqual(executed.pursuit)
    expect(
      replayed.runs.map((row) => [row.attemptIndex, row.status, row.error !== undefined]),
    ).toEqual([
      [0, 'down', true],
      [1, 'done', false],
    ])
    expect(replayed.runs[0]?.error).toMatch(/deadlineMs/)
  })

  it('names the Runtime failure and the observer refusal when the failure cannot be journaled', async () => {
    // claim-cycle-count-gcd-20261117a, 2026-11-17: a durable write on the run's storage timed out, and
    // 16 of the 21 supervisors that exited that night printed only "Runtime failed and durable
    // observer completeness could not be proven", which names neither failure.
    const runId = 'run:record:observer-refused'
    const observerPath = join(runDir, 'observer.jsonl')
    let armed = false
    let refused = false
    const file = new FileSpawnJournal(join(runDir, 'spawn-journal.jsonl'))
    const journal: SpawnJournal = {
      beginTree: file.beginTree.bind(file),
      appendEvent: file.appendEvent.bind(file),
      loadTree: async (root) => {
        if (!armed) return file.loadTree(root)
        // The run fails at settlement, and the observer journal's path stops taking appends.
        if (!refused) {
          refused = true
          rmSync(observerPath)
          mkdirSync(observerPath)
        }
        throw new Error(
          'durable writer did not answer closeStreamFile within 180000 ms; the writer is still running',
        )
      },
    }
    const failed = await run(runDir, runId, {
      journal,
      finalizer: () => {
        armed = true
        return undefined
      },
    }).catch((error) => error)
    expect(failed).toBeInstanceOf(Error)
    const message = (failed as Error).message
    expect(message).toMatch(/durable observer completeness could not be proven/)
    expect(message).toMatch(/durable writer did not answer closeStreamFile within 180000 ms/)
    expect(message).toMatch(/EISDIR/)
  })

  it('leaves a queued cancel to the live holder: a second entry is refused before it settles anything', async () => {
    const held = await acquireRunDirectoryLock(runDir, 'run:record:holder')
    try {
      cancelRun(runDir, 'held-cancel', {
        operator: 'test-operator',
        reason: 'operator',
        source: 'test',
      })
      const refused = await run(runDir, 'run:record:holder').catch((error) => error)
      expect(refused).toBeInstanceOf(RunDirectoryLockedError)
      // Only the holder applies the cancel: the refused entry wrote no acknowledgement or record.
      expect(readRunCancellation(runDir, 'held-cancel')).toBeUndefined()
      expect(await exists(join(runDir, SETTLE_RECORD_FILE))).toBe(false)
    } finally {
      await held.release()
    }
  })

  it('refuses a call while another process holds the directory, naming the holder', async () => {
    const held = await acquireRunDirectoryLock(runDir, 'run:record:holder')
    try {
      const refused = await run(runDir, 'run:record:second').catch((error) => error)
      expect(refused).toBeInstanceOf(RunDirectoryLockedError)
      expect((refused as RunDirectoryLockedError).holder).toMatchObject({
        pid: process.pid,
        runId: 'run:record:holder',
      })
      expect(await exists(join(runDir, 'observer.jsonl'))).toBe(false)
      expect(await exists(join(runDir, FAILURE_RECORD_FILE))).toBe(false)
    } finally {
      await held.release()
    }

    const executed = await run(runDir, 'run:record:second')
    expect(executed.result.kind).toBe('winner')
  })
})

/**
 * agent-runtime#1233: the ROOT's provider stream is retained nowhere Runtime owns. A child's
 * full event stream lives in its `outRef` blob (28k to 76k reasoning characters per child on
 * real runs); the root's is discarded at the drain loop, so a root that dies leaves a 600-byte
 * failure.json and nothing it thought. These tests drive a provider-placed root whose fake
 * environment emits reasoning, text, and tool parts, and hold three things: the lines are on
 * disk WHILE the turn is still streaming, result.json references the stream after settlement,
 * and failure.json references the partial stream when the run throws after the root streamed.
 */
describe('supervisePursuit root stream', () => {
  let runDir: string
  let fixtureStop: AbortController
  const streamPath = () => join(runDir, 'root-stream.jsonl')
  const rootParts: AgentEnvironmentEvent[] = [
    {
      id: 'root-reasoning',
      type: 'message.part.updated',
      data: { part: { type: 'reasoning', text: 'the root thinks' }, delta: 'the root thinks' },
    },
    {
      id: 'root-text',
      type: 'message.part.updated',
      data: { part: { type: 'text', text: 'the root says' }, delta: 'the root says' },
    },
    {
      id: 'root-tool',
      type: 'message.part.updated',
      data: {
        part: {
          type: 'tool',
          tool: 'read',
          callID: 'call-1',
          state: { status: 'completed', input: { path: 'notes.md' }, output: 'notes' },
        },
      },
    },
  ]
  /** The progress events those three parts project to, in the order the root streamed them. */
  const rootProgress = [
    { kind: 'reasoning_delta', text: 'the root thinks' },
    { kind: 'text_delta', text: 'the root says' },
    { kind: 'tool_call', toolName: 'read', toolCallId: 'call-1', args: { path: 'notes.md' } },
    {
      kind: 'tool_result',
      toolName: 'read',
      toolCallId: 'call-1',
      result: 'notes',
      status: 'ok',
    },
  ]

  beforeEach(async () => {
    fixtureStop = new AbortController()
    runDir = await mkdtemp(join(tmpdir(), 'pursuit-root-stream-'))
  })
  afterEach(async () => {
    fixtureStop.abort('root stream fixture cleanup')
    await rm(runDir, { recursive: true, force: true })
  })

  const readStreamLines = async () =>
    (await readFile(streamPath(), 'utf8'))
      .split('\n')
      .filter((line) => line.length > 0)
      .map(
        (line) =>
          JSON.parse(line) as { seq: number; at: string; attempt: number; event: { kind: string } },
      )

  /**
   * The durable test provider, advertising the coordination attachment a provider-placed root
   * needs, with the root's session prepending the three parts to its retained events. After the
   * parts are committed to Runtime's stream, the observer captures them before any session reader
   * continues to native events. Repeated observations share that same capture barrier.
   */
  function rootProvider(seen?: {
    duringTurn?: number
    midTurn?: () => Promise<void>
  }): AgentEnvironmentProvider {
    const directory = runDir
    const signal = fixtureStop.signal
    const base = durableRetainedProvider(join(directory, 'provider.json'))
    const stream = rootStreamEventSource(directory, { pursuitId: 'pursuit:root-stream' })
    let observed: Promise<void> | undefined
    const capture = () => {
      if (!seen) return Promise.resolve()
      if (observed === undefined) {
        observed = (async () => {
          await waitForState(
            directory,
            async () => {
              seen.duringTurn = (await stream.read()).length
              return seen.duringTurn >= rootProgress.length
            },
            signal,
          )
          await seen.midTurn?.()
        })()
      }
      return observed
    }
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      session: (id, options) => {
        const session = environment.session!(id, options)
        return {
          ...session,
          async *events(eventOptions) {
            for (const part of rootParts) yield structuredClone(part)
            if (seen) await awaitAbortable(capture(), eventOptions?.signal)
            yield* session.events(eventOptions)
          },
          async result() {
            if (seen) await awaitAbortable(capture(), signal)
            return session.result()
          },
        }
      },
    })
    return {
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
  }

  function providerRootRun(runId: string, overrides: Record<string, unknown> = {}) {
    return supervisePursuit(
      testAgentProfile('stream-root', {
        harness: 'codex',
        tools: runtimeToolDeclarations('stop'),
      }),
      'Think, say, read, then finish.',
      {
        pursuitId: 'pursuit:root-stream',
        runId,
        runDir,
        budget: { maxIterations: 8, maxTokens: 100_000 },
        perWorker: { maxIterations: 1, maxTokens: 10 },
        driverRetry: { enabled: false },
        coordination: {
          authentication: {
            signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
          },
          publicUrl: (address: { port: number }) => `http://127.0.0.1:${address.port}/manager`,
        },
        ...overrides,
      },
    )
  }

  it('keeps reading retained frames after a slow consumer persists progress', async () => {
    const signal = new AbortController().signal
    const admissions = join(runDir, 'admissions.jsonl')
    const accepted = join(runDir, 'accepted.json')
    const retention: RetainedExecutorContext = {
      executionId: 'slow-consumer',
      admissions: [],
      onAdmission: async (admission) => {
        await appendFile(admissions, `${JSON.stringify(admission)}\n`)
      },
      onResult: async (result) => {
        await writeFile(accepted, JSON.stringify(result))
      },
    }
    const executor = providerAsExecutor(rootProvider(), { requireTerminalEvent: false })(
      { profile: testAgentProfile('slow-consumer', { harness: 'codex' }), harness: 'codex' },
      { signal, seams: { [retainedExecutorSeamKey]: retention } },
    )
    const progress: string[] = []
    for await (const event of executor.execute(
      'read and ask',
      signal,
    ) as AsyncIterable<UsageEvent>) {
      if (event.kind !== 'progress') continue
      progress.push(event.progress.kind)
      if (event.progress.kind === 'tool_result') {
        // A downstream consumer can take longer than the provider's 100 ms tail window.
        await appendFile(join(runDir, 'consumed.jsonl'), `${JSON.stringify(event.progress)}\n`)
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }
    expect(progress).toEqual([...rootProgress.map((event) => event.kind), 'interaction'])
    expect(JSON.parse(await readFile(accepted, 'utf8')).out.content).toBe('durable result')
    expect(
      (await readFile(admissions, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).phase),
    ).toEqual(['intent', 'environment', 'dispatched'])
  })

  it('journals the root stream as it arrives and references it from result.json apart from outRef', async () => {
    const seen: { duringTurn?: number } = {}
    const executed = await providerRootRun('root-stream-settle', {
      backend: { backend: 'provider', provider: rootProvider(seen) },
    })

    // Every part is committed before the native turn continues: a root killed at that
    // checkpoint keeps what it thought, said, and called.
    expect(seen.duringTurn).toBe(rootProgress.length)

    const lines = await readStreamLines()
    expect(lines.slice(0, rootProgress.length).map((line) => line.event)).toEqual(rootProgress)
    // The retained provider's own interaction request rides the same stream after the parts.
    expect(lines.map((line) => line.event.kind)).toEqual([
      'reasoning_delta',
      'text_delta',
      'tool_call',
      'tool_result',
      'interaction',
    ])
    expect(lines.map((line) => line.seq)).toEqual([1, 2, 3, 4, 5])
    expect(lines.every((line) => line.attempt === 1)).toBe(true)

    const bytes = await readFile(streamPath())
    const receipt = { ref: sha256Bytes(bytes), events: lines.length }
    expect(executed.result.rootStream).toEqual(receipt)
    const record = JSON.parse(await readFile(executed.settlePath, 'utf8')) as {
      rootStream?: unknown
      outRef?: unknown
    }
    expect(record.rootStream).toEqual(receipt)
    // No child delivered, so there is no winner outRef; the root stream never stands in for one.
    expect(executed.result.kind).toBe('no-winner')
    expect(record.outRef).toBeUndefined()
    // Eval's supervisor-run reader consumes the settle record with the additive key unchanged.
    const sources = await readRuntimeSupervisorRun(runDir)
    expect(sources.result).toBe(await readFile(executed.settlePath, 'utf8'))
    // The same directory read back as tool spans: the root's text, reasoning and tool call, one trace.
    const spans = await durableRunToolSpans(runDir)
    expect(spans.map((span) => [span.runId, span.toolName, span.result])).toEqual([
      ['root-stream-settle', 'assistant_reasoning', 'the root thinks'],
      ['root-stream-settle', 'assistant_text', 'the root says'],
      ['root-stream-settle', 'read', 'notes'],
    ])
  })

  // #1565: an observer reads the root's committed batches over `events_*` while the turn runs,
  // acks, and after the run gets only what is new; a resubscribe keeps its cursor, an unacked
  // page is redelivered, and a torn tail is never served.
  it('serves the committed root stream as events while the root runs, from an acked cursor', async () => {
    const tools = createEventsTools({
      eventSource: rootStreamEventSource(runDir, { pursuitId: 'pursuit:root-stream' }),
    })
    type Page = { records: McpEventRecord[]; highWatermark: number }
    const { subscriptionId } = (await tools.subscribeTool.handler({ key: 'lab' })) as {
      subscriptionId: string
    }
    const fetchPage = async () => (await tools.fetchTool.handler({ subscriptionId })) as Page
    let midTurn: Page | undefined
    await providerRootRun('root-stream-events', {
      backend: {
        backend: 'provider',
        provider: rootProvider({
          midTurn: async () => {
            midTurn = await fetchPage()
          },
        }),
      },
    })
    expect(midTurn?.records.map((r) => (r.payload as { event: unknown }).event)).toEqual(
      rootProgress,
    )
    const watermark = midTurn?.records.at(-1)
    await tools.ackTool.handler({ subscriptionId, sequence: watermark?.sequence })
    await appendFile(streamPath(), '{"seq":6,"at":"torn')
    const after = await fetchPage()
    expect(
      after.records.map((r) => [r.sequence, (r.payload as { attempt: number }).attempt]),
    ).toEqual([[5, 1]])
    expect(after.highWatermark).toBe(5)
    const reread = await rootStreamEventSource(runDir, { pursuitId: 'pursuit:root-stream' }).read()
    expect(reread[rootProgress.length - 1]?.digest).toBe(watermark?.digest)
    expect((await fetchPage()).records.map((r) => r.sequence)).toEqual([5])
    const again = (await tools.subscribeTool.handler({ key: 'lab' })) as {
      subscriptionId: string
      cursor: number
    }
    expect(again).toMatchObject({ subscriptionId, cursor: rootProgress.length })
  })

  it('references the partial root stream from failure.json when the run throws after the root streamed', async () => {
    const seen: { duringTurn?: number } = {}
    // The root drives to completion, then the settlement's journal read fails: the shape of a
    // root that ran and whose run died at its barrier (fourier-e, 2026-09-14: 63 children, a
    // 607-byte failure.json, and nothing of the root).
    const traceId = '96cb9bb5d45a462a9e037563b18ed72d'
    let armed = false
    const journalPath = join(runDir, 'spawn-journal.jsonl')
    const file = new FileSpawnJournal(journalPath)
    const journal: SpawnJournal = {
      beginTree: file.beginTree.bind(file),
      appendEvent: file.appendEvent.bind(file),
      loadTree: async (root) => {
        if (armed)
          throw Object.assign(new Error('spawn journal unreadable at settlement'), { traceId })
        return file.loadTree(root)
      },
    }
    const failed = await providerRootRun('root-stream-failure', {
      backend: { backend: 'provider', provider: rootProvider(seen) },
      journal,
      finalizer: () => {
        armed = true
        return undefined
      },
    }).catch((error) => error)
    expect(failed).toBeInstanceOf(SupervisePursuitError)
    expect((failed as Error).message).toMatch(/spawn journal unreadable/)

    expect(seen.duringTurn).toBe(rootProgress.length)
    const lines = await readStreamLines()
    expect(lines.slice(0, rootProgress.length).map((line) => line.event)).toEqual(rootProgress)
    const bytes = await readFile(streamPath())
    const failure = await readFailureRecord(runDir)
    expect(failure?.error.providerTraceId).toBe(traceId)
    const snapshot = await loadTopSnapshot(runDir, { runDir })
    expect(
      snapshot.supervisors.find((row) => row.id === 'root-stream-failure')?.outcome,
    ).toMatchObject({
      kind: 'failed',
      providerTraceId: traceId,
    })
    expect(failure?.rootStream).toEqual({ ref: sha256Bytes(bytes), events: lines.length })
    expect(await exists(join(runDir, SETTLE_RECORD_FILE))).toBe(false)
  })
})

/** One coordination tool call, returning its structured reply (refusals included). */
async function callTool(
  url: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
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
  const reply = (await response.json()) as {
    result?: { structuredContent?: Record<string, unknown> }
  }
  if (!reply.result?.structuredContent) throw new Error(`${name}: ${JSON.stringify(reply)}`)
  return reply.result.structuredContent
}

describe('supervisePursuit successor record', () => {
  let runDir: string
  beforeEach(async () => {
    runDir = await mkdtemp(join(tmpdir(), 'pursuit-successor-'))
  })
  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  it('records the worker a successor revises, live or settled, and refuses an unknown one', async () => {
    const runId = 'run:successor'
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const contexts = new Map<string, WorkerSpawnContext | undefined>()
    const replies: Record<string, Record<string, unknown>> = {}
    let drives = 0
    const executed = await run(runDir, runId, {
      makeWorkerAgent: (profile: { name?: string }, context?: WorkerSpawnContext) => {
        const name = profile.name ?? 'worker'
        contexts.set(name, context)
        return deliveringLeaf(name, name === 'first' ? () => gate : undefined)
      },
      // Drive 1 spawns the predecessor, revises it while it still runs (a director replacing a
      // stalled worker, #1588), and is refused an unknown predecessor. Later drives stop.
      driveHarness: (async ({ coordinationMcpUrl: url }) => {
        drives += 1
        if (drives === 1) {
          const first = await callTool(url, 'spawn_worker', {
            profile: testAgentProfile('first'),
            task: 'attempt',
          })
          replies.successor = await callTool(url, 'spawn_worker', {
            profile: testAgentProfile('second'),
            task: 'replace',
            successorOf: first.workerId,
          })
          replies.unknown = await callTool(url, 'spawn_worker', {
            profile: testAgentProfile('second'),
            task: 'replace',
            successorOf: `${runId}:s99`,
          })
          release()
        } else {
          await callTool(url, 'stop')
        }
      }) as DriveHarness,
    })

    expect(executed.result.kind).toBe('winner')
    expect(replies.unknown).toMatchObject({ error: 'successor-unknown' })
    const predecessor = `${runId}:s0`
    expect(replies.successor).toMatchObject({ successorOf: predecessor })
    const successor = replies.successor?.workerId as string
    // The executor seam, the spawn journal, and the observer projection name the same predecessor.
    expect(contexts.get('second')?.successorOf).toBe(predecessor)
    expect(contexts.get('first')?.successorOf).toBeUndefined()
    const events =
      (await new FileSpawnJournal(join(runDir, 'spawn-journal.jsonl')).loadTree(runId)) ?? []
    const spawned = events.filter((event) => event.kind === 'spawned' && event.id !== runId)
    expect(
      spawned.map((event) => [event.id, 'successorOf' in event ? event.successorOf : undefined]),
    ).toEqual([
      [predecessor, undefined],
      [successor, predecessor],
    ])
    const nodes = new Map(executed.pursuit.nodes.map((node) => [node.id, node]))
    expect(nodes.get(successor)?.successorOf).toBe(predecessor)
    expect(nodes.get(predecessor)?.successorOf).toBeUndefined()
  })
})
