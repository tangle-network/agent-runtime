import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { parseErrorResponse } from '@tangle-network/sandbox'
import { expect, it, onTestFinished, vi } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { SpawnEvent, SpawnJournal } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { grantedSecrets } from '../helpers/granted-secrets'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

/** The Router's refusal as OpenCode journals it, whether the money is gone or only held. */
const HELD =
  "opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 402) (upstream code balance_below_useful_answer): This key's remaining budget, after other in-flight requests, is below $2.4076"
const coordination = {
  authentication: {
    signingKeys: {
      activeKeyId: 'integration',
      keys: { integration: 'integration-secret-'.repeat(4) },
    },
  },
  publicUrl: (address: { port: number }) => `http://127.0.0.1:${address.port}/manager`,
}
/** A provider whose turns are refused for money while `refusing()` is true. */
function moneyProvider(
  directory: string,
  options: { refusing: () => boolean; create?: () => void },
): AgentEnvironmentProvider {
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const refused = new Map<string, boolean>()
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session(id, sessionOptions) {
      const session = environment.session!(id, sessionOptions)
      const executionId = session.controlRef?.executionId ?? id
      const isRefused = () => {
        if (!refused.has(executionId)) refused.set(executionId, options.refusing())
        return refused.get(executionId)!
      }
      return {
        ...session,
        async *events(eventOptions) {
          yield* session.events!(eventOptions)
        },
        async result() {
          const settled = await session.result()
          if (!isRefused()) return settled
          return {
            ...settled,
            usage: { inputTokens: 0, outputTokens: 0 },
            success: false,
            error: HELD,
            failure: undefined,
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
    create: async (input) => {
      options.create?.()
      return wrap(await native.create(input))
    },
    get: async (id, getOptions) => {
      const environment = await native.get!(id, getOptions)
      return environment && wrap(environment)
    },
  }
}

it('waits for a computer the provider refused for money', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'held-money-box-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  let creates = 0
  const provider = moneyProvider(directory, {
    refusing: () => false,
    create: () => {
      creates += 1
      if (creates > 1) return
      throw parseErrorResponse(
        402,
        JSON.stringify({
          error: 'The key budget cannot cover this sandbox and other in-flight requests.',
          code: 'KEY_BUDGET_EXHAUSTED',
        }),
      )
    },
  })
  const backend = { backend: 'provider' as const, provider }
  const attempts: DriverAttemptRecord[] = []
  const { result } = await supervisePursuit(
    testAgentProfile('root', { harness: 'opencode' }),
    'Produce one checked result.',
    {
      pursuitId: 'box-refused',
      runId: 'box-refused',
      runDir: join(directory, 'run'),
      backend,
      driverBackend: backend,
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 15_000 },
      driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40, pauseRootStops: true },
      continuation: testContinuation(),
      maxDepth: 0,
      coordination,
      finalizer: () => 'done',
      deliverable: { check: async (value: unknown) => value === 'done' && creates > 1 },
      onDriverAttempt: (record) => {
        attempts.push(record)
      },
    },
  )
  expect(result.kind, JSON.stringify(attempts)).toBe('winner')
  expect(attempts[0]).toMatchObject({ replacesStop: 'budget-exhausted' })
}, 60_000)

it('goes on at the first reopen with money, however often it stopped without', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'held-money-reopen-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'reopened-with-money'
  const runDir = join(directory, 'run')
  let money = false
  let served = 0
  const refusals: number[] = []
  const segment = async (name: string, reopen: boolean) => {
    const provider = moneyProvider(directory, {
      refusing: () => {
        if (money) served += 1
        return !money
      },
    })
    const backend = { backend: 'provider' as const, provider }
    const attempts: DriverAttemptRecord[] = []
    const { result } = await supervisePursuit(
      testAgentProfile('root', { harness: 'opencode' }),
      'Produce one checked result.',
      {
        pursuitId: runId,
        runId,
        runDir,
        backend,
        driverBackend: backend,
        budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: 60_000 },
        driverRetry: { initialBackoffMs: 1, maxBackoffMs: 5 },
        continuation: testContinuation(),
        maxDepth: 0,
        coordination,
        finalizer: () => 'done',
        deliverable: { check: async (value: unknown) => value === 'done' && served > 0 },
        onDriverAttempt: (record) => {
          attempts.push(record)
        },
        ...(reopen ? { reopen: { operator: 'integration', reason: name, operationId: name } } : {}),
      },
    )
    refusals.push(attempts.filter((record) => record.error !== undefined).length)
    return result
  }
  expect((await segment('stopped-for-money', false)).kind).toBe('no-winner')
  expect((await segment('reopened-without-money', true)).kind).toBe('no-winner')
  money = true
  expect((await segment('reopened-with-money', true)).kind).toBe('winner')
  // A reopen reads the last refusal back, asks the provider again and stops on what it says now.
  expect(refusals).toEqual([3, 4, 1])
}, 90_000)

it.each([
  ['a lead refused while its agent holds the money waits for that agent', true],
  ['a lead refused again and again with nobody at work ends, and its own lead hears it', false],
])(
  '%s',
  async (_name, held) => {
    const directory = await mkdtemp(join(tmpdir(), 'held-money-lead-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const publicOrigin = 'https://coordination.example.test'
    const { secrets, pin, presented } = grantedSecrets()
    const realFetch = globalThis.fetch
    const ports = new Map<string, number>()
    const local = (url: string) => {
      const path = url.slice(publicOrigin.length)
      return `http://127.0.0.1:${ports.get(path.split('/')[1]!)}${path}`
    }
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return realFetch(url.startsWith(publicOrigin) ? local(url) : input, init)
    })
    onTestFinished(() => vi.unstubAllGlobals())
    const hire = async (environmentId: string, actor: number, key: string, tools: string[]) => {
      const response = await realFetch(local(`${publicOrigin}/${[...ports.keys()][actor]}`), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${presented(environmentId)}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: key,
          method: 'tools/call',
          params: {
            name: 'spawn_worker',
            arguments: {
              key,
              label: key,
              profile: testAgentProfile(key, {
                harness: 'opencode',
                tools: runtimeToolDeclarations(...tools),
              }),
              task: `Do part ${key}.`,
              budget:
                key === 'lead'
                  ? { maxIterations: 20, maxTokens: 1000 }
                  : { maxIterations: 2, maxTokens: 100 },
            },
          },
        }),
      })
      expect(response.status, await response.text()).toBe(200)
    }

    const names = new Map<string, string>()
    let handBusy!: () => void
    const handWorks = new Promise<void>((resolve) => {
      handBusy = resolve
    })
    const turnsOf = new Map<string, number>()
    const refusedExecutions = new Set<string>()
    const turn = async (environmentId: string, executionId: string) => {
      const name = names.get(environmentId)!
      const count = (turnsOf.get(name) ?? 0) + 1
      turnsOf.set(name, count)
      if (name === 'root' && count === 1) await hire(environmentId, 0, 'lead', ['spawn_worker'])
      if (name === 'lead' && !held) refusedExecutions.add(executionId)
      if (name === 'lead' && held && count === 1) {
        await hire(environmentId, 1, 'hand', [])
        await handWorks
        refusedExecutions.add(executionId)
        return
      }
      if (name === 'hand') {
        handBusy()
        await new Promise((resolve) => setTimeout(resolve, 3_000))
      }
    }
    const native = nativeSeatProvider(directory, { recordOutput: true })
    const running = new Map<string, Promise<void>>()
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      session: (id, options) => {
        const session = environment.session!(id, options)
        const executionId = session.controlRef?.executionId ?? id
        const watched = async (signal?: AbortSignal) => {
          const current = running.get(executionId) ?? turn(environment.id, executionId)
          running.set(executionId, current)
          const left = new Promise<never>((_, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
          await Promise.race([current, left])
        }
        return {
          ...session,
          async *events(eventOptions) {
            await watched(eventOptions?.signal)
            yield* session.events!(eventOptions)
          },
          result: async (resultOptions) => {
            await watched(resultOptions?.signal)
            const settled = await session.result(resultOptions)
            return refusedExecutions.has(executionId)
              ? {
                  ...settled,
                  usage: { inputTokens: 0, outputTokens: 0 },
                  success: false,
                  error: HELD,
                  failure: undefined,
                }
              : settled
          },
        }
      },
    })
    const provider: AgentEnvironmentProvider = {
      ...native,
      secrets,
      capabilities: async () => ({
        ...(await native.capabilities()),
        create: { runtimeAttachments: { mcp: true } },
      }),
      create: async (input) => {
        const environment = await native.create(input)
        pin(environment.id, input)
        names.set(environment.id, ['root', 'lead', 'hand'][names.size] ?? `extra-${names.size}`)
        return wrap(environment)
      },
      get: async (id, options) => {
        const environment = await native.get!(id, options)
        return environment && wrap(environment)
      },
    }
    const ended: Array<{ label?: string; status: string }> = []
    const attempts: Array<{ who: string; record: DriverAttemptRecord }> = []
    const labels = new Map<string, string>()
    const context = createFileRunContext(join(directory, 'run'), { withDriver: true })
    const journal: SpawnJournal = {
      beginTree: context.journal.beginTree.bind(context.journal),
      loadTree: context.journal.loadTree.bind(context.journal),
      appendEvent: async (rootId, event: SpawnEvent) => {
        if (event.kind === 'spawned') labels.set(event.id, event.label)
        if (event.kind === 'settled' || event.kind === 'cancelled')
          ended.push({
            label: labels.get(event.id),
            status: event.kind === 'settled' ? event.status : 'cancelled',
          })
        if (event.kind === 'driver-attempt')
          attempts.push({ who: labels.get(event.id) ?? 'root', record: event.record })
        await context.journal.appendEvent(rootId, event)
      },
    }
    const result = await supervise(
      testAgentProfile('root', {
        harness: 'opencode',
        tools: runtimeToolDeclarations('spawn_worker'),
      }),
      'Delegate.',
      {
        runId: 'held-money-lead',
        runDir: join(directory, 'run'),
        journal,
        blobs: context.blobs,
        budget: { maxIterations: 100, maxTokens: 10_000, deadlineMs: 40_000 },
        perWorker: { maxIterations: 20, maxTokens: 1000 },
        maxDepth: 3,
        backend: { backend: 'provider', provider },
        driverRetry: { initialBackoffMs: 500, maxBackoffMs: 2_000, pauseRootStops: held },
        teardownConfirmMs: 0,
        finalizer: () => 'done',
        coordination: {
          authentication: coordination.authentication,
          publicUrl: ({ port, actorId }) => {
            const actor = encodeURIComponent(actorId)
            ports.set(actor, port)
            return `${publicOrigin}/${actor}`
          },
        },
      },
    )
    expect(result.kind).toBe('winner')
    expect(ended).toEqual(
      held
        ? [
            { label: 'hand', status: 'done' },
            { label: 'lead', status: 'done' },
          ]
        : [{ label: 'lead', status: 'down' }],
    )
    const refused = attempts.filter((attempt) => attempt.record.error !== undefined)
    expect(refused.map(({ who, record }) => [who, record.unavailableSignal, record.stop])).toEqual(
      (held ? [undefined] : [undefined, undefined, 'budget-exhausted']).map((stop) => [
        'lead',
        'balance_below_useful_answer',
        stop,
      ]),
    )
  },
  90_000,
)
