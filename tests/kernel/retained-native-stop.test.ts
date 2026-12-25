import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentExactRunControlRefSchema,
  type AgentRunCancellationRequest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, describe, expect, it } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import {
  RunCancellationReason,
  reconnectRetainedRun,
  startRetainedRun,
} from '../../src/runtime/index'
import { driverChild } from '../../src/runtime/supervise/driver-executor'
import {
  bindScopeRetainedOwnerProvider,
  prepareScopeRetainedOwnerTask,
  scopeRetainedOwnerContext,
} from '../../src/runtime/supervise/retained-scope-owner'
import { cancelRun } from '../../src/runtime/supervise/run-cancellation'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { observeSubscriptionUsage } from '../../src/runtime/supervise/subscription-usage'
import { supervise } from '../../src/runtime/supervise/supervise'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, SpawnEvent, UsageEvent } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { coordinationProxy } from '../helpers/coordination-proxy'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { HANG_BOUND_MS, HANG_TEST_TIMEOUT_MS, within } from '../helpers/observable-state'
import { runtimeToolDeclarations, testAgentProfile } from './test-agent-profile'

const directories: string[] = []
const harnesses: ChildProcess[] = []
const proxies: Awaited<ReturnType<typeof coordinationProxy>>[] = []
afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    if (harness.exitCode === null && harness.signalCode === null) killGroup(harness, 'SIGKILL')
  }
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()))
  await Promise.all(
    directories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
      ),
  )
})

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid!, signal)
  } catch {
    // Already gone.
  }
}

function exited(child: ChildProcess): Promise<void> {
  return child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => child.once('exit', () => resolve()))
}

/** Whether a native harness process is still running: not exited, not merely unobserved. */
function running(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

const lateCases = ['full', 'prefix', 'mismatch', 'held', 'missing', 'invalid', 'observer'] as const

/** A real detached process group survives observation loss; only exact provider stop ends it. */
function liveProcessProvider(
  stateFile: string,
  options: {
    /** Acknowledge a stop as `cancel_requested` and end the process this much later, the way an
     *  asynchronous provider does. Its status reads `running` until the process exits, then
     *  `stopped`. */
    readonly asynchronousStopMs?: number
    /** The provider closes this receipt only once the native process has exited. */
    readonly lateUsage?: (typeof lateCases)[number]
    readonly stopUnavailable?: boolean
    readonly unavailableDuringRestart?: boolean
    readonly restart?: 'before-acceptance' | 'after-acceptance'
    readonly lostConnection?: boolean
  } = {},
) {
  const processes = new Map<string, ChildProcess>()
  const stoppedAt = new Map<string, number>()
  const cancelRequests: AgentRunCancellationRequest[] = []
  const destroyedWhileRunning: string[] = []
  const requestedAt: number[] = []
  const retryAfterMs = 1_600
  const restarting = () =>
    Object.assign(new Error('Sandbox host is restarting'), {
      status: 503,
      code: 'HOST_AGENT_RESTARTING',
      retryAfterMs,
    })
  let observing!: () => void
  const observation = new Promise<void>((resolve) => {
    observing = resolve
  })
  const base = durableRetainedProvider(stateFile)
  let creates = 0
  let destroys = 0
  let dispatches = 0
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    dispatch: async (turn) => {
      dispatches += 1
      const dispatched = await environment.dispatch!(turn)
      const executionId = dispatched.controlRef!.executionId!
      if (!processes.has(executionId)) {
        // A parent shell with a child: the stop must reach the whole group, not one pid.
        const harness = spawn('/bin/sh', ['-c', 'sleep 300 & wait'], {
          detached: true,
          stdio: 'ignore',
        })
        harnesses.push(harness)
        harness.once('exit', () => stoppedAt.set(executionId, Date.now()))
        processes.set(executionId, harness)
      }
      return dispatched
    },
    session: (id, sessionOptions) => {
      const session = environment.session!(id, sessionOptions)
      const executionId = sessionOptions?.controlRef?.executionId ?? ''
      const harness = (): ChildProcess => {
        const child = processes.get(executionId)
        if (child === undefined) throw new Error(`no native process for ${executionId}`)
        return child
      }
      return {
        ...session,
        async *events(): AsyncIterable<AgentEnvironmentEvent> {
          observing()
          yield {
            id: 'event-0',
            type: 'status',
            data: { sequence: 0, occurredAt: new Date().toISOString() },
            normalized: { type: 'status', status: 'started' },
          }
          if (options.lateUsage === 'prefix' || options.lateUsage === 'observer') {
            yield {
              id: 'event-1',
              type: 'usage',
              data: { sequence: 1, occurredAt: new Date().toISOString() },
              usage: { inputTokens: 4, outputTokens: 1 },
              usageMode: 'delta',
            }
          } else if (options.lateUsage === 'held') {
            yield {
              id: 'event-1',
              type: 'raw',
              data: {
                sequence: 1,
                occurredAt: new Date().toISOString(),
                type: 'turn.completed',
                usage: {
                  input_tokens: 12,
                  cached_input_tokens: 3,
                  output_tokens: 6,
                  reasoning_output_tokens: 0,
                },
              },
            }
          }
          await exited(harness())
        },
        result: async () => {
          await exited(harness())
          const result = await session.result()
          const report = options.lateUsage
          if (!report || report === 'held' || report === 'missing')
            return { ...result, success: false, error: 'native process stopped' }
          return {
            ...result,
            ...(report === 'mismatch' ? { sessionId: 'another-session' } : {}),
            usage:
              report === 'invalid'
                ? { inputTokens: -1, outputTokens: -1 }
                : { inputTokens: 12, outputTokens: 6, cacheReadInputTokens: 3 },
          }
        },
        status: async (statusOptions) => {
          if (cancelRequests.length && options.stopUnavailable) return 'unknown'
          if (running(harness())) return 'running'
          if (options.restart === 'after-acceptance') return 'stopped'
          return options.asynchronousStopMs === undefined
            ? await session.status(statusOptions)
            : 'stopped'
        },
        cancelRun: async (request, cancelOptions) => {
          requestedAt.push(performance.now())
          cancelRequests.push(structuredClone(request))
          const first = cancelRequests.length === 1
          if (first && options.restart === 'before-acceptance') throw restarting()
          if (options.stopUnavailable) {
            if (options.unavailableDuringRestart) throw restarting()
            throw new Error('native stop transport unavailable')
          }
          const child = harness()
          if (options.asynchronousStopMs !== undefined) {
            const acknowledgement = await session.cancelRun!(request, cancelOptions)
            setTimeout(() => killGroup(child, 'SIGTERM'), options.asynchronousStopMs)
            return { ...acknowledgement, effect: 'cancel_requested' }
          }
          if (running(child)) {
            killGroup(child, 'SIGTERM')
            await exited(child)
          }
          const ack = await session.cancelRun!(request, cancelOptions)
          if (first && options.restart === 'after-acceptance') {
            if (options.lostConnection) throw new Error('connection reset before acknowledgement')
            throw restarting()
          }
          return ack
        },
      }
    },
    destroy: async () => {
      destroys += 1
      // Destroying a box ends every process in it.
      for (const [executionId, harness] of processes) {
        if (running(harness)) destroyedWhileRunning.push(executionId)
        killGroup(harness, 'SIGKILL')
      }
      await environment.destroy?.()
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    capabilities: async () => ({
      ...(await base.capabilities()),
      create: { runtimeAttachments: { mcp: true } },
    }),
    create: async (input) => {
      creates += 1
      return wrap(await base.create(input))
    },
    get: async (id) => {
      const environment = await base.get!(id)
      return environment ? wrap(environment) : null
    },
  }
  return {
    provider,
    processes,
    stoppedAt,
    cancelRequests,
    destroyedWhileRunning,
    requestedAt,
    retryAfterMs,
    observed: () => within(observation, HANG_BOUND_MS, 'observation of the native process'),
    creates: () => creates,
    destroys: () => destroys,
    dispatches: () => dispatches,
  }
}

function ofKind<K extends SpawnEvent['kind']>(
  events: readonly SpawnEvent[],
  kind: K,
): Array<Extract<SpawnEvent, { kind: K }>> {
  return events.filter((event): event is Extract<SpawnEvent, { kind: K }> => event.kind === kind)
}

/** A retained provider execution using native custody, without a client capture writer. */
function retainedLeaf(
  provider: AgentEnvironmentProvider,
  factory = providerAsExecutor(provider),
  profile = testAgentProfile('leaf'),
): Agent<unknown, string> {
  return Object.assign(
    { name: 'leaf', act: async () => 'unused' },
    {
      executorSpec: {
        profile,
        harness: profile.harness,
        executorFactory: factory,
      },
    },
  )
}

function childRunContext(runDir: string) {
  return {
    ...createFileRunContext(runDir),
    runId: 'root',
    budget: { maxIterations: 10, maxTokens: 100 },
    rootIdentity: {
      profileDigest: canonicalCandidateDigest({ name: 'root-profile' }),
      taskDigest: canonicalCandidateDigest('root-task'),
    },
    retainedAtSettlement: 'release' as const,
  }
}

async function scratch(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

/** How long this host takes from spawning a retained leaf until Runtime observes its native
 *  process: a cancelled run of the same supervisor, provider and leaf, measured to the event. */
async function nativeSetupMs(): Promise<number> {
  const directory = await scratch('native-stop-setup-')
  const live = liveProcessProvider(join(directory, 'provider.json'))
  let setupMs: number | undefined
  const result = await createSupervisor<string, string>().run(
    {
      name: 'root',
      act: async (_task, scope) => {
        const spawnedAt = Date.now()
        const spawned = scope.spawn(retainedLeaf(live.provider), 'setup probe', {
          key: 'probe',
          budget: { maxIterations: 1, maxTokens: 100 },
        })
        if (!spawned.ok) throw new Error(`spawn refused: ${spawned.reason}`)
        await live.observed()
        setupMs = Date.now() - spawnedAt
        spawned.handle.abort('the native setup is measured')
        await scope.next()
        return 'measured'
      },
    },
    'root-task',
    childRunContext(join(directory, 'run')),
  )
  if (setupMs === undefined) throw new Error(`native setup probe failed: ${JSON.stringify(result)}`)
  return setupMs
}

describe('native custody when a retained run is cancelled', () => {
  it.each(['available', 'restarting', 'recovers'] as const)(
    'releases the root source with stop transport %s',
    async (transport) => {
      const directory = await scratch('native-stop-owner-')
      const proxy = await coordinationProxy()
      proxies.push(proxy)
      const runDir = join(directory, 'run')
      const runId = 'native-stop-owner'
      const context = createFileRunContext(runDir)
      const restarting = transport === 'restarting'
      const recovers = transport === 'recovers'
      const transportState = {
        stopUnavailable: restarting || recovers,
        unavailableDuringRestart: restarting,
      }
      const live = liveProcessProvider(join(directory, 'provider.json'), transportState)
      const backend = { backend: 'provider' as const, provider: live.provider }

      const settling = supervise(
        testAgentProfile('root', { tools: runtimeToolDeclarations('submit_result') }),
        'Produce the answer.',
        {
          runDir,
          runId,
          journal: context.journal,
          blobs: context.blobs,
          backend,
          driverBackend: backend,
          budget: { maxIterations: 20, maxTokens: 1_000, deadlineMs: 60_000 },
          driverRetry: { enabled: false },
          retainedAtSettlement: 'release',
          teardownConfirmMs: restarting ? 1_000 : HANG_BOUND_MS,
          deliverable: { describe: 'never submitted', check: () => false },
          continuation: testContinuation(),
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
      )
      await live.observed()
      const [harness] = [...live.processes.values()]
      expect(running(harness!)).toBe(true)

      cancelRun(runDir, 'operator-cancel', {
        operator: 'test-operator',
        source: 'operator',
        reason: 'no subscription spend',
      })
      if (recovers) {
        // Recover only after the first release committed its unknown stop. A retry inside
        // the original cancellation cannot satisfy the settlement sweep's obligation.
        await expect
          .poll(async () => {
            const events = (await context.journal.loadTree(runId)) ?? []
            return ofKind(events, 'environment-teardown').some(
              (event) => event.id === runId && !event.destroyed,
            )
          })
          .toBe(true)
        expect(running(harness!)).toBe(true)
        expect(live.destroys()).toBe(0)
        expect(await live.provider.get!(live.cancelRequests[0]!.run.environmentId)).toBeTruthy()
        transportState.stopUnavailable = false
      }
      const result = await settling

      expect(result).toMatchObject({ kind: 'no-winner', reason: 'cancelled' })
      const events = (await context.journal.loadTree(runId)) ?? []
      const admission = ofKind(events, 'execution-admitted').find(
        (event) => event.id === runId && event.admission.phase === 'dispatched',
      )?.admission
      if (admission?.phase !== 'dispatched') throw new Error('missing exact root dispatch')
      const { controlRef } = admission
      const teardown = ofKind(events, 'environment-teardown').filter((event) => event.id === runId)
      expect(teardown.at(-1)).toMatchObject({
        environmentId: controlRef.environmentId,
        destroyed: !restarting,
      })
      if (recovers) {
        expect(teardown[0]).toMatchObject({
          environmentId: controlRef.environmentId,
          destroyed: false,
        })
        expect(teardown[0]?.detail).toContain(controlRef.executionId)
        const [first, ...retries] = live.cancelRequests
        expect(first?.run).toEqual(controlRef)
        expect(retries.length).toBeGreaterThan(0)
        for (const retry of retries) expect(retry).toEqual(first)
      }
      expect(live.destroyedWhileRunning).toEqual([])
      expect(live.destroys()).toBe(restarting ? 0 : 1)
      expect(running(harness!)).toBe(restarting)
      if (restarting) {
        expect(
          live.cancelRequests.some(
            (request) =>
              request.run.executionId === controlRef.executionId &&
              request.run.environmentId === controlRef.environmentId,
          ),
        ).toBe(true)
        expect(await live.provider.get!(controlRef.environmentId)).toBeTruthy()
        expect(teardown.at(-1)?.detail).toContain(controlRef.executionId)
        expect(result.teardownUnconfirmed).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: runId,
              kept: expect.arrayContaining([
                {
                  provider: live.provider.name,
                  environmentId: controlRef.environmentId,
                  keptFor: 'evidence',
                },
              ]),
            }),
          ]),
        )
      } else {
        expect(result.teardownUnconfirmed).toBeUndefined()
      }
    },
  )

  it('retries a settled nested manager’s native stop from the root sweep', async () => {
    const directory = await scratch('native-stop-nested-owner-')
    const runDir = join(directory, 'run')
    const context = createFileRunContext(runDir, { withDriver: true })
    const transport = { stopUnavailable: true }
    const live = liveProcessProvider(join(directory, 'provider.json'), transport)
    const profile = testAgentProfile('manager')
    const manager = driverChild(
      profile,
      {
        name: 'manager',
        async act(task, scope) {
          bindScopeRetainedOwnerProvider(scope, live.provider)
          await prepareScopeRetainedOwnerTask(scope, task)
          const owner = scopeRetainedOwnerContext(scope)!
          await startRetainedRun({
            provider: live.provider,
            environment: { profile, idempotencyKey: owner.executionId },
            turn: { prompt: 'work until stopped', turnId: 'manager-turn' },
            identity: { executionId: owner.executionId, sessionId: 'manager-session' },
            journalRoot: directory,
            onAdmission: owner.onAdmission,
          })
          return 'manager finished'
        },
      },
      context.journal,
    )
    const result = await createSupervisor<string, string>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const spawned = scope.spawn(manager, 'manage', {
            budget: { maxIterations: 2, maxTokens: 20 },
          })
          if (!spawned.ok) throw new Error('manager spawn refused')
          expect((await scope.next())?.kind).toBe('done')
          expect(scope.workerCapacity.unconfirmed).toHaveLength(0)
          return 'root finished'
        },
      },
      'root-task',
      {
        ...childRunContext(runDir),
        executors: context.executors,
        teardownConfirmMs: HANG_BOUND_MS,
        journal: {
          beginTree: context.journal.beginTree.bind(context.journal),
          loadTree: context.journal.loadTree.bind(context.journal),
          appendEvent: async (root, event) => {
            await context.journal.appendEvent(root, event)
            // Only the root's confirmation sweep can restore transport. The completed child
            // has no cleanup debt of its own to trigger that sweep.
            if (root === 'root' && event.kind === 'teardown-pending') {
              expect(event).toMatchObject({ id: 'root:s0', label: 'scope owner' })
              const first = live.cancelRequests[0]!
              expect(running(live.processes.get(first.run.executionId)!)).toBe(true)
              expect(await live.provider.get!(first.run.environmentId)).toBeTruthy()
              expect(live.destroys()).toBe(0)
              transport.stopUnavailable = false
            }
          },
        },
      },
    )
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(result.teardownUnconfirmed).toBeUndefined()
    const rootEvents = (await context.journal.loadTree('root')) ?? []
    expect(ofKind(rootEvents, 'teardown-pending').map((event) => event.id)).toEqual(['root:s0'])
    expect(ofKind(rootEvents, 'teardown-confirmed').map((event) => event.id)).toEqual(['root:s0'])
    const ownerEvents = (await context.journal.loadTree('root/root:s0')) ?? []
    const admission = ofKind(ownerEvents, 'execution-admitted').find(
      (event) => event.admission.phase === 'dispatched',
    )?.admission
    if (admission?.phase !== 'dispatched') throw new Error('missing dispatched nested owner')
    const receipts = ofKind(ownerEvents, 'environment-teardown')
    const { environmentId, executionId } = admission.controlRef
    expect(receipts[0]).toMatchObject({ destroyed: false, environmentId })
    expect(receipts.at(-1)).toMatchObject({ destroyed: true, environmentId })
    const [first, ...retries] = live.cancelRequests
    expect(first?.run).toEqual(admission.controlRef)
    expect(retries.length).toBeGreaterThan(0)
    for (const retry of retries) expect(retry).toEqual(first)
    expect(live.destroyedWhileRunning).toEqual([])
    expect(live.destroys()).toBe(1)
    expect(running(live.processes.get(executionId)!)).toBe(false)
  })

  it.each([undefined, 1_500])(
    'stops each child before settlement (async stop: %s)',
    async (asynchronousStopMs) => {
      const directory = await scratch('native-stop-child-')
      const runDir = join(directory, 'run')
      const live = liveProcessProvider(join(directory, 'provider.json'), { asynchronousStopMs })
      const worker = retainedLeaf(live.provider)
      const cancel = new AbortController()
      const settling = createSupervisor<string, string>().run(
        {
          name: 'root',
          act: async (_task, scope) => {
            scope.spawn(worker, 'child task', {
              key: 'work',
              budget: { maxIterations: 1, maxTokens: 100 },
            })
            await scope.next()
            return 'root done'
          },
        },
        'root-task',
        {
          ...childRunContext(runDir),
          signal: cancel.signal,
        },
      )
      await live.observed()
      const [harness] = [...live.processes.values()]
      expect(running(harness!)).toBe(true)

      cancel.abort('operator cancelled the run')
      const result = await settling

      expect(result).toMatchObject({ kind: 'no-winner', reason: 'cancelled' })
      expect(live.destroys()).toBe(1)
      expect(running(harness!)).toBe(false)
      const events = (await createFileRunContext(runDir).journal.loadTree('root')) ?? []
      const teardown = ofKind(events, 'environment-teardown').filter(
        (event) => event.id === 'root:s0',
      )
      expect(teardown.at(-1)).toMatchObject({
        destroyed: true,
      })
    },
  )

  it('stops a worker the root aborts while the run is still live', async () => {
    const directory = await scratch('native-stop-worker-')
    const runDir = join(directory, 'run')
    const live = liveProcessProvider(join(directory, 'provider.json'))
    // Whether the worker's process had exited by the time its cancellation settled, read while the
    // root still runs, so no root release can be what stopped it.
    let stoppedWhileLive: boolean | undefined
    const result = await createSupervisor<string, string>().run(
      {
        name: 'root',
        act: async (_task, scope) => {
          const spawned = scope.spawn(retainedLeaf(live.provider), 'child task', {
            key: 'work',
            budget: { maxIterations: 1, maxTokens: 100 },
          })
          await live.observed()
          const [harness] = [...live.processes.values()]
          expect(running(harness!)).toBe(true)
          if (!spawned.ok) throw new Error(`spawn refused: ${spawned.reason}`)
          spawned.handle.abort('the director stopped this worker')
          expect((await scope.next())?.kind).toBe('down')
          // The exit itself, awaited inside the root's act: a stop that came only from the
          // root's release could not happen while this waits, and the bound names that hang.
          stoppedWhileLive = await within(exited(harness!)).then(
            () => true,
            () => false,
          )
          return 'root done'
        },
      },
      'root-task',
      {
        ...childRunContext(runDir),
      },
    )
    expect(stoppedWhileLive).toBe(true)
    expect(result.kind).toBe('winner')
    expect(live.destroys()).toBe(1)
  })
})

it.each([false, true])(
  'keeps the operation acknowledgement unknown after a lost reply (connection reset: %s)',
  async (lostConnection) => {
    const directory = await scratch('native-stop-lost-ack-')
    const live = liveProcessProvider(join(directory, 'provider.json'), {
      restart: 'after-acceptance',
      lostConnection,
    })
    const dispatchFile = join(directory, 'dispatched.json')
    const run = await startRetainedRun({
      provider: live.provider,
      environment: { profile: testAgentProfile('worker'), idempotencyKey: 'original-environment' },
      turn: { prompt: 'run until stopped', turnId: 'original-turn' },
      onAdmission: async (admission) => {
        if (admission.phase === 'dispatched') {
          await writeFile(dispatchFile, JSON.stringify(admission.controlRef))
        }
      },
    })
    const reconnected = await reconnectRetainedRun({
      provider: live.provider,
      controlRef: AgentExactRunControlRefSchema.parse(
        JSON.parse(await readFile(dispatchFile, 'utf8')),
      ),
    })
    if (!reconnected) throw new Error('dispatched execution missing on reconnect')
    const request = {
      operationId: 'director-stop',
      reason: 'director accepted a result',
      signal: AbortSignal.timeout(HANG_BOUND_MS),
    }
    const answer = await reconnected.cancel(request)
    expect(answer).toMatchObject({
      operationId: request.operationId,
      reason: request.reason,
      status: 'unknown',
      effect: 'cancelled',
      snapshot: { controlRef: run.controlRef, status: 'stopped', effect: 'cancelled' },
    })
    expect(live.cancelRequests).toHaveLength(1)
    const harness = live.processes.get(run.controlRef.executionId)!
    expect(running(harness)).toBe(false)
    expect(live.destroys()).toBe(0)
  },
)

describe('a deadline that ends a retained turn', () => {
  it.each(lateCases)(
    'keeps only bound usage after stopping the physical process (%s)',
    async (lateUsage) => {
      const directory = await scratch('native-stop-deadline-')
      const runDir = join(directory, 'run')
      const live = liveProcessProvider(join(directory, 'provider.json'), {
        asynchronousStopMs: lateUsage === 'prefix' ? 1_500 : undefined,
        lateUsage,
      })
      const profile =
        lateUsage === 'held'
          ? testAgentProfile('leaf', { harness: 'codex' })
          : testAgentProfile('leaf', {
              model: {
                provider: 'offline',
                default: 'offline-test-model',
                metadata: { credentialSource: 'subscription' },
              },
            })
      // The deadline arms at admission, before the provider creates and dispatches the process,
      // so it has to outlast that setup for the turn it ends to hold a running process. A fixed
      // 1.5 s lost that race on a loaded gate host (11-20, load 24); ten times this host's own
      // setup keeps the deadline after the process is running, inside the hang bound.
      const deadlineMs = Math.min(HANG_BOUND_MS, Math.max(1_500, 10 * (await nativeSetupMs())))
      const dispatch = () =>
        createSupervisor<string, string>().run(
          {
            name: 'root',
            act: async (_task, scope) => {
              scope.spawn(retainedLeaf(live.provider, undefined, profile), 'child task', {
                key: 'work',
                budget: { maxIterations: 1, maxTokens: 100, deadlineMs },
              })
              await live.observed()
              expect([...live.processes.values()].some(running)).toBe(true)
              expect(await scope.next()).toMatchObject({
                kind: 'down',
                reason: 'child deadline exceeded',
              })
              expect([...live.processes.values()].some(running)).toBe(false)
              return 'root done'
            },
          },
          'root-task',
          childRunContext(runDir),
        )
      let observed = 0
      const result =
        lateUsage === 'observer'
          ? await observeSubscriptionUsage(() => {
              if (++observed === 2) throw new Error('subscription observer unavailable')
            }, dispatch)
          : await dispatch()
      expect(observed).toBe(lateUsage === 'observer' ? 2 : 0)
      expect(result.kind, JSON.stringify(result)).toBe('winner')
      expect(live.stoppedAt.size).toBe(1)
      const stoppedAt = [...live.stoppedAt.values()][0]!
      const events = (await createFileRunContext(runDir).journal.loadTree('root')) ?? []
      const settlements = events.filter(
        (event) =>
          event.id === 'root:s0' && (event.kind === 'settled' || event.kind === 'reconciled'),
      )
      expect(settlements.length).toBeGreaterThan(0)
      for (const event of settlements)
        expect(Date.parse(event.at)).toBeGreaterThanOrEqual(stoppedAt)
      // The exact result arrives after the deadline. Its usage is a lower bound, never a
      // second charge for the streamed prefix or permission to commit the late answer.
      expect(ofKind(events, 'execution-result').some((row) => row.id === 'root:s0')).toBe(false)
      const spent = result.spentTotal
      const turns = spent.subscriptionTurns ?? []
      const measured = turns.filter((turn) => turn.failed !== true)
      // What the cut-off turn did not report is one receipt without a price, on a subscription.
      expect(turns.length - measured.length).toBe(lateUsage === 'held' ? 0 : 1)
      expect(spent.tokensKnown).toBe(false)
      expect(spent.usdKnown).toBe(false)
      expect(spent.usd).toBe(0)
      if (lateUsage === 'full' || lateUsage === 'prefix') {
        expect(spent.tokens).toMatchObject({ input: 12, output: 6, cacheRead: 3 })
        expect(turns.reduce((sum, turn) => sum + turn.tokens.input + turn.tokens.output, 0)).toBe(
          18,
        )
      } else if (lateUsage === 'observer') {
        // Pricing the late delta failed. Keep the stream's prefix and the original deadline.
        expect(spent.tokens).toMatchObject({ input: 4, output: 1 })
        expect(measured).toHaveLength(1)
      } else {
        expect(measured).toHaveLength(0)
        if (lateUsage === 'held')
          expect(spent.tokens).toMatchObject({ input: 12, output: 6, cacheRead: 3 })
        else expect(spent.tokens).toMatchObject({ input: 0, output: 0 })
      }
      expect(live.destroys()).toBe(1)
      expect(
        ofKind(events, 'execution-input').every((event) => event.workspaceRetention !== true),
      ).toBe(true)
    },
    HANG_TEST_TIMEOUT_MS,
  )
})

describe('terminal recovery of a previously admitted native process', () => {
  it.each([
    'deadline',
    'cancelled',
    'unknown',
    'undispatched',
    'retry-stop',
    'before-acceptance',
    'after-acceptance',
  ] as const)(
    'stops only the exact original process on %s recovery and releases only confirmed custody',
    async (ending) => {
      const directory = await scratch('native-stop-terminal-resume-')
      const runDir = join(directory, 'run')
      const context = createFileRunContext(runDir)
      const restart =
        ending === 'before-acceptance' || ending === 'after-acceptance' ? ending : undefined
      const availability = {
        stopUnavailable: ending === 'unknown' || ending === 'retry-stop',
        unavailableDuringRestart: ending === 'retry-stop',
        ...(restart ? { restart } : {}),
      }
      const live = liveProcessProvider(join(directory, 'provider.json'), availability)
      const factory = providerAsExecutor(live.provider)
      const worker = retainedLeaf(live.provider)
      let clock = Date.now()
      const common = {
        ...childRunContext(runDir),
        budget: { maxIterations: 10, maxTokens: 100, deadlineMs: 60_000 },
        now: () => clock,
      }
      let interrupted = false
      await expect(
        createSupervisor<string, string>().run(
          {
            name: 'root',
            act: async (_task, scope) => {
              scope.spawn(worker, 'child task', {
                key: 'work',
                budget: { maxIterations: 1, maxTokens: 100 },
              })
              await scope.next()
              return 'unreachable'
            },
          },
          'root-task',
          {
            ...common,
            journal: {
              beginTree: context.journal.beginTree.bind(context.journal),
              loadTree: context.journal.loadTree.bind(context.journal),
              appendEvent: async (root, event) => {
                if (
                  ending === 'undispatched' &&
                  event.kind === 'execution-admitted' &&
                  event.admission.phase === 'dispatched'
                ) {
                  interrupted = true
                  throw new Error('lost dispatch before its journal commit')
                }
                await context.journal.appendEvent(root, event)
                if (
                  !interrupted &&
                  event.kind === 'execution-admitted' &&
                  event.admission.phase === 'dispatched'
                ) {
                  interrupted = true
                  throw new Error('lost local dispatch acknowledgement')
                }
              },
            },
          },
        ),
      ).rejects.toThrow('durable state unavailable')
      expect(interrupted).toBe(true)
      const [harness] = [...live.processes.values()]
      expect(running(harness!)).toBe(true)
      const before = { creates: live.creates(), dispatches: live.dispatches() }
      expect(before).toEqual({ creates: 1, dispatches: 1 })
      // An unrelated process group must never be affected by cleanup of this admission.
      const canary = spawn('/bin/sh', ['-c', 'sleep 300 & wait'], {
        detached: true,
        stdio: 'ignore',
      })
      harnesses.push(canary)
      const cancel = new AbortController()
      if (ending !== 'cancelled') clock += 120_000
      else cancel.abort(new RunCancellationReason('operator', 'cancelled before resume'))
      let recovered: ReturnType<typeof factory> | undefined
      const result = await createSupervisor<string, string>().run(
        {
          name: 'root',
          act: async () => {
            throw new Error('terminal root acted')
          },
        },
        'root-task',
        {
          ...common,
          recoverExecutor: (spec, context) => {
            recovered = factory(spec, context)
            return recovered
          },
          retainedAtSettlement: 'release',
          signal: cancel.signal,
          teardownConfirmMs: restart === undefined ? 1_000 : HANG_BOUND_MS,
        },
      )
      expect(result).toMatchObject({
        kind: 'no-winner',
        reason: ending === 'cancelled' ? 'cancelled' : 'deadline',
      })
      const unresolved = ['unknown', 'undispatched', 'retry-stop'].includes(ending)
      expect(running(harness!)).toBe(unresolved)
      expect(running(canary)).toBe(true)
      expect({ creates: live.creates(), dispatches: live.dispatches() }).toEqual(before)
      expect(live.destroys()).toBe(unresolved ? 0 : 1)
      if (unresolved) expect(result.teardownUnconfirmed?.length).toBeGreaterThan(0)
      else expect(result.teardownUnconfirmed).toBeUndefined()
      const events = (await context.journal.loadTree('root')) ?? []
      const admission = ofKind(events, 'execution-admitted').find(
        (event) =>
          event.admission.phase === (ending === 'undispatched' ? 'environment' : 'dispatched'),
      )!
      const original =
        admission.admission.phase === 'dispatched'
          ? admission.admission.controlRef
          : admission.admission.phase === 'environment'
            ? admission.admission
            : undefined
      expect(ofKind(events, 'environment-teardown').at(-1)).toMatchObject({
        id: admission.id,
        environmentId: original?.environmentId,
        destroyed: !unresolved,
      })
      if (restart !== undefined) {
        // The provider can delete a box and kill the process as a side effect. Only an exact
        // stop confirmed before that delete establishes what happened to the native execution.
        expect(live.destroyedWhileRunning).toEqual([])
        expect(live.cancelRequests.length).toBeGreaterThanOrEqual(
          restart === 'before-acceptance' ? 2 : 1,
        )
        if (restart === 'before-acceptance') {
          // Node timers round to milliseconds. Reject an immediate retry of the same 503.
          expect(live.requestedAt[1]! - live.requestedAt[0]!).toBeGreaterThanOrEqual(
            live.retryAfterMs - 1,
          )
        }
        expect(result.spentTotal.tokensKnown).toBe(false)
      }
      if (ending === 'retry-stop') {
        // The native status is unreadable and the execution has supplied no usage receipt.
        // Teardown and a separate release attempt must both preserve the original source.
        expect(result.spentTotal.tokensKnown).toBe(false)
        expect(await recovered!.teardown('brutalKill')).toMatchObject({ destroyed: false })
        expect(await recovered!.releaseRetained!(AbortSignal.timeout(1_000))).toMatchObject([
          { environmentId: original?.environmentId, destroyed: false },
        ])
        expect(live.destroys()).toBe(0)
        expect(running(harness!)).toBe(true)
        availability.stopUnavailable = false
        const receipts = await recovered!.releaseRetained!(AbortSignal.timeout(HANG_BOUND_MS))
        expect(running(harness!)).toBe(false)
        expect(running(canary)).toBe(true)
        expect(receipts).toMatchObject([
          { environmentId: original?.environmentId, destroyed: true },
        ])
        expect(live.destroys()).toBe(1)
        expect({ creates: live.creates(), dispatches: live.dispatches() }).toEqual(before)
        expect(live.cancelRequests.length).toBeGreaterThanOrEqual(2)
        expect(live.destroyedWhileRunning).toEqual([])
      }
      if (restart !== undefined || ending === 'retry-stop') {
        const first = live.cancelRequests[0]!
        expect(first.operationId).toEqual(expect.any(String))
        expect(first.reason).toMatch(/\S/)
        expect(first.run).toEqual(original)
        for (const request of live.cancelRequests) expect(request).toEqual(first)
      }
    },
    HANG_TEST_TIMEOUT_MS,
  )
})

it('releases warm native custody after an unknown stop later receives an exact stop ACK', async () => {
  const directory = await scratch('native-stop-warm-retry-')
  const availability = { stopUnavailable: true }
  const live = liveProcessProvider(join(directory, 'provider.json'), availability)
  const factory = providerAsExecutor(live.provider)
  let executor: ReturnType<typeof factory> | undefined
  let finishTurn!: () => void
  const turnEnded = new Promise<void>((resolve) => {
    finishTurn = resolve
  })
  const worker = retainedLeaf(live.provider, (spec, context) => {
    executor = factory(spec, context)
    const execute = executor.execute.bind(executor)
    executor.execute = async function* (task, signal) {
      try {
        yield* execute(task, signal) as AsyncIterable<UsageEvent>
      } finally {
        finishTurn()
      }
    }
    return executor
  })
  let first: readonly { environmentId: string; destroyed: boolean }[] | undefined
  let second: typeof first
  let firstAlive: boolean | undefined
  let firstDestroys: number | undefined
  let secondAlive: boolean | undefined
  await createSupervisor<string, string>().run(
    {
      name: 'root',
      act: async (_task, scope) => {
        const spawned = scope.spawn(worker, 'child task', {
          key: 'work',
          budget: { maxIterations: 1, maxTokens: 100 },
        })
        if (!spawned.ok) throw new Error(`spawn refused: ${spawned.reason}`)
        await live.observed()
        spawned.handle.abort('the director stopped this worker')
        await turnEnded
        const [harness] = [...live.processes.values()]
        first = await executor!.releaseRetained!(AbortSignal.timeout(HANG_BOUND_MS))
        firstAlive = running(harness!)
        firstDestroys = live.destroys()
        availability.stopUnavailable = false
        second = await executor!.releaseRetained!(AbortSignal.timeout(HANG_BOUND_MS))
        secondAlive = running(harness!)
        return 'root done'
      },
    },
    'root-task',
    childRunContext(join(directory, 'run')),
  )
  expect(first).toMatchObject([{ destroyed: false }])
  expect(firstAlive).toBe(true)
  expect(firstDestroys).toBe(0)
  expect(secondAlive).toBe(false)
  expect(second).toMatchObject([{ environmentId: first![0]!.environmentId, destroyed: true }])
  expect(live.destroys()).toBe(1)
  expect({ creates: live.creates(), dispatches: live.dispatches() }).toEqual({
    creates: 1,
    dispatches: 1,
  })
})
