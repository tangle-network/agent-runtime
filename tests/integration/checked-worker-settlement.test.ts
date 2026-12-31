import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
 * A worker with a product tool of its own runs as a driver on its own machine, and the check of its
 * assignment wraps that driver. Its harness calls every result valid here; its check refuses it.
 */
it.each(['finishes', 'finishes after a restart'] as const)(
  'a checked worker with its own machine %s: its check decides, and the machine is gone',
  async (end) => {
    const directory = await mkdtemp(join(tmpdir(), 'checked-worker-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'checked-worker'
    const publicOrigin = 'https://coordination.example.test'
    const { secrets, pin } = grantedSecrets()
    let stopping = end === 'finishes after a restart'
    let saveFails = false
    let port = 0
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const local = url.startsWith(publicOrigin)
      return realFetch(
        local ? `http://127.0.0.1:${port}${url.slice(publicOrigin.length)}` : input,
        init,
      )
    })
    onTestFinished(() => vi.unstubAllGlobals())
    const machines = async () => {
      const state = JSON.parse(await readFile(join(directory, 'provider.json'), 'utf8'))
      return Object.keys(state.environments).length
    }

    let turnOpen!: () => void
    const opened = new Promise<void>((resolve) => {
      turnOpen = resolve
    })
    // The worker's turn stays open until the first process has stopped.
    const held = async (signal?: AbortSignal) => {
      if (!stopping) return
      turnOpen()
      await new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    const native = nativeSeatProvider(directory, { recordOutput: true })
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      session: (id, options) => {
        const session = environment.session!(id, options)
        return {
          ...session,
          async *events(eventOptions) {
            await held(eventOptions?.signal)
            yield* session.events!(eventOptions)
          },
          result: async (resultOptions) => {
            await held(resultOptions?.signal)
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
        return wrap(environment)
      },
      get: async (id, options) => {
        const environment = await native.get!(id, options)
        return environment && wrap(environment)
      },
    }

    const machinesAtCheck: number[] = []
    const openRun = () => createFileRunContext(join(directory, 'run'), { withDriver: true })
    const run = () => {
      const { journal: saved, blobs } = openRun()
      const journal: SpawnJournal = {
        beginTree: saved.beginTree.bind(saved),
        loadTree: saved.loadTree.bind(saved),
        appendEvent: async (root, event) => {
          if (saveFails) throw new Error('ENOSPC: no space left on device')
          await saved.appendEvent(root, event)
        },
      }
      const spawn = (key: string) => ({
        toolCalls: [
          {
            name: 'spawn_worker',
            arguments: {
              key,
              label: key,
              profile: testAgentProfile(key, { tools: runtimeToolDeclarations('lookup') }),
              task: 'Answer from the plan.',
            },
          },
        ],
      })
      // After the restart the same key takes the recovered worker back instead of starting another.
      const script = scriptedDriverBrain([
        spawn('worker'),
        ...(stopping ? [spawn('unsaved')] : []),
        { content: 'Waiting for the worker.' },
      ])
      let turns = 0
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
          blobs,
          budget: { maxIterations: 40, maxTokens: 4000 },
          perWorker: { maxIterations: 4, maxTokens: 200 },
          inheritSpawnRights: false,
          // A later process may continue the run, so only a settlement releases a machine.
          retainedAtSettlement: 'keep',
          backend: {
            backend: 'provider',
            provider,
            validator: { validate: async () => ({ valid: true, score: 1 }) },
          },
          resolveDeliverable: () => ({
            check: async () => {
              machinesAtCheck.push(await machines())
              return false
            },
          }),
          resolveSupervisorTools: ({ depth }) =>
            depth === 0
              ? []
              : [
                  {
                    name: 'lookup',
                    description: 'Read the assigned plan.',
                    inputSchema: { type: 'object' },
                    handler: async () => 'the plan',
                  },
                ],
          driverRetry: { initialBackoffMs: 1, maxBackoffMs: 5 },
          teardownConfirmMs: 0,
          coordination: {
            authentication: {
              signingKeys: {
                activeKeyId: 'integration',
                keys: { integration: 'integration-secret-'.repeat(4) },
              },
            },
            publicUrl: (address) => {
              port = address.port
              return `${publicOrigin}/worker`
            },
          },
          brain: async (...args) => {
            turns += 1
            if (stopping && turns === 2) {
              await opened
              saveFails = true
            }
            return script(...args)
          },
        },
      )
    }

    if (stopping) {
      await expect(run()).rejects.toThrow('durable state unavailable')
      expect({ checks: machinesAtCheck, machines: await machines() }).toEqual({
        checks: [],
        machines: 1,
      })
      stopping = false
      saveFails = false
    }
    const result = await run()
    const events = (await openRun().journal.loadTree(runId)) ?? []
    expect({
      kind: result.kind,
      workers: events.flatMap((event) =>
        event.kind === 'settled' ? [{ status: event.status, valid: event.verdict?.valid }] : [],
      ),
      machinesAtCheck,
      machines: await machines(),
    }).toEqual({
      kind: 'no-winner',
      workers: [{ status: 'done', valid: false }],
      machinesAtCheck: [1],
      machines: 0,
    })
  },
  60_000,
)
