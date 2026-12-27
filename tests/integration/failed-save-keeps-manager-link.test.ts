import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { SpawnJournal } from '../../src/runtime/supervise/types'
import { grantedSecrets } from '../helpers/granted-secrets'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { scriptedDriverBrain } from '../kernel/scripted-brain'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

/**
 * A manager whose run stopped because its records could not be saved reaches its coordinator again
 * once the run resumes.
 *
 * Record: three Discovery runs of 24 December 2026 stopped when a result was too large to save.
 * Their six managers' boxes and turns stayed, as they should, but each manager's drive took the
 * stop for a cancellation and deleted the stored secret its box reaches the coordinator with. A
 * grant is pinned to its secret's id, so no later process could give those boxes a bearer again:
 * they could finish a turn, and neither hand in nor hire.
 */
it('a manager interrupted by a failed save still reaches its coordinator after the restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'failed-save-manager-link-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runId = 'failed-save-manager-link'
  const publicOrigin = 'https://coordination.example.test'
  const { secrets, pin, presented } = grantedSecrets()
  let phase: 'first' | 'resumed' = 'first'
  let saveFails = false

  // Each manager's coordinator keeps its public URL across processes, as a stable funnel gives it.
  const ports = new Map<string, number>()
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith(publicOrigin)) return realFetch(input, init)
    const [, actor, ...rest] = url.slice(publicOrigin.length).split('/')
    return realFetch(`http://127.0.0.1:${ports.get(actor!)}/${[actor, ...rest].join('/')}`, init)
  })
  onTestFinished(() => vi.unstubAllGlobals())

  const boxes = new Map<string, string>()
  const calls: Array<{ phase: string; tool: string; status: number }> = []
  const call = async (environmentId: string, tool: string, args: Record<string, unknown>) => {
    const actor = boxes.get(environmentId)!
    const response = await realFetch(`http://127.0.0.1:${ports.get(actor)}/${actor}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${presented(environmentId)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `${tool}-${calls.length}`,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
    })
    await response.text()
    calls.push({ phase, tool, status: response.status })
  }

  const native = nativeSeatProvider(directory, { recordOutput: true })
  // The manager's one native turn. It hires, the hire cannot be saved, and the turn goes on past
  // the process that watched it; the next process finds it still running, and it calls again.
  const turns = new Map<string, Promise<void>>()
  const turn = (environmentId: string) => {
    const key = `${phase}:${environmentId}`
    const started =
      turns.get(key) ??
      (async () => {
        if (phase === 'resumed') {
          await call(environmentId, 'read_journal', {})
          return
        }
        await call(environmentId, 'read_journal', {})
        saveFails = true
        await call(environmentId, 'spawn_worker', {
          key: 'hire',
          profile: testAgentProfile('hire', { harness: 'opencode' }),
          task: 'Do the part that is left.',
        }).catch(() => undefined)
        await new Promise(() => {})
      })()
    turns.set(key, started)
    return started
  }
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session: (id, options) => {
      const session = environment.session!(id, options)
      const watched = async (signal?: AbortSignal) => {
        const left = new Promise<never>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        await Promise.race([turn(environment.id), left])
      }
      return {
        ...session,
        async *events(eventOptions) {
          await watched(eventOptions?.signal)
          yield* session.events!(eventOptions)
        },
        result: async (resultOptions) => {
          await watched(resultOptions?.signal)
          return session.result(resultOptions)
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
      boxes.set(environment.id, [...ports.keys()].at(-1)!)
      return wrap(environment)
    },
    get: async (id, options) => {
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }

  const run = () => {
    const context = createFileRunContext(join(directory, 'run'), { withDriver: true })
    const journal: SpawnJournal = {
      beginTree: context.journal.beginTree.bind(context.journal),
      loadTree: context.journal.loadTree.bind(context.journal),
      appendEvent: async (root, event) => {
        if (saveFails) throw new Error('ENOSPC: no space left on device')
        await context.journal.appendEvent(root, event)
      },
    }
    return superviseForTest(
      testAgentProfile('root', {
        harness: 'cli-base',
        tools: runtimeToolDeclarations('spawn_worker'),
      }),
      'Delegate.',
      {
        runId,
        runDir: join(directory, 'run'),
        journal,
        blobs: context.blobs,
        budget: { maxIterations: 20, maxTokens: 1000 },
        perWorker: { maxIterations: 8, maxTokens: 200 },
        maxDepth: 2,
        backend: { backend: 'provider', provider },
        driverRetry: { enabled: false },
        teardownConfirmMs: 0,
        finalizer: () => 'done',
        coordination: {
          authentication: {
            signingKeys: {
              activeKeyId: 'integration',
              keys: { integration: 'integration-secret-'.repeat(4) },
            },
          },
          publicUrl: ({ port, actorId }) => {
            const actor = encodeURIComponent(actorId)
            ports.set(actor, port)
            return `${publicOrigin}/${actor}`
          },
        },
        brain: scriptedDriverBrain([
          {
            toolCalls: [
              {
                name: 'spawn_worker',
                arguments: {
                  key: 'manager',
                  profile: testAgentProfile('manager', {
                    harness: 'opencode',
                    tools: runtimeToolDeclarations('spawn_worker', 'read_journal'),
                  }),
                  task: 'Manage.',
                },
              },
            ],
          },
          { content: 'waiting for the manager' },
          { content: 'done' },
        ]),
      },
    )
  }

  await expect(run()).rejects.toThrow('durable state unavailable')
  expect(calls[0]).toEqual({ phase: 'first', tool: 'read_journal', status: 200 })
  expect(boxes.size).toBe(1)

  phase = 'resumed'
  saveFails = false
  const resumed = await run()
  expect(boxes.size).toBe(1)
  expect(calls.filter((made) => made.phase === 'resumed')).toEqual([
    { phase: 'resumed', tool: 'read_journal', status: 200 },
  ])
  expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
}, 120_000)
