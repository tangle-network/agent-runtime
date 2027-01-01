import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished, vi } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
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
