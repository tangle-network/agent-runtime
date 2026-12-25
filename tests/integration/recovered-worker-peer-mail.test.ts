import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import type { SpawnJournal } from '../../src/runtime/supervise/types'
import { grantedSecrets } from '../helpers/granted-secrets'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

/**
 * Workers that write to each other keep their turns, and their mail, when the run's process is
 * replaced.
 *
 * Record: a Discovery team play of 24 December 2026. Runtime was restarted under it twice, and
 * each time every helper with an open turn failed its replay with "retained run intent conflicts
 * with replay material". Each helper's mail address was a random path the lost process had made up,
 * and the address was part of the request a replay must match. Two helpers met the same conflict 19
 * and 21 times over the next hour.
 */
async function restartedTeam(resumedDefaults?: { env: Record<string, string> }) {
  const directory = await mkdtemp(join(tmpdir(), 'recovered-worker-mail-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const publicOrigin = 'https://coordination.example.test'
  const { secrets, pin, presented } = grantedSecrets()
  let phase: 'first' | 'resumed' = 'first'
  let saveFails = false

  const realFetch = globalThis.fetch
  // The root and each worker serve coordination on a port of their own, behind one public origin.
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

  /** Each box holds the one address its create gave it. */
  const addresses = new Map<string, string>()
  const call = async (
    url: string,
    tool: string,
    args: Record<string, unknown> = {},
    headers: Readonly<Record<string, string>> = {},
  ) => {
    const response = await realFetch(local(url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: tool,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
    })
    const body = await response.text()
    if (response.status !== 200) return { status: response.status, value: undefined }
    return { status: 200, value: JSON.parse(JSON.parse(body).result.content[0].text) }
  }

  // Both turns are open when the first process stops, and end only in the second one.
  let open = 0
  let bothOpen!: () => void
  const opened = new Promise<void>((resolve) => {
    bothOpen = resolve
  })
  const read: Array<{ status: number; peers: string[] }> = []
  const hired: Array<Awaited<ReturnType<typeof call>>> = []
  // The root hires both on its first turn, then the record of a third hire cannot be saved.
  const rootTurn = async (environmentId: string) => {
    if (phase === 'resumed') return
    const hire = (key: string) =>
      call(
        `${publicOrigin}/${[...ports.keys()][0]}`,
        'spawn_worker',
        {
          key,
          label: key,
          profile: testAgentProfile(key, {
            harness: 'opencode',
            tools: runtimeToolDeclarations('read_journal'),
          }),
          task: `Do part ${key}.`,
          resources: { cpu: 2 },
        },
        { Authorization: `Bearer ${presented(environmentId)}` },
      )
    for (const key of ['north', 'south']) hired.push(await hire(key))
    await opened
    saveFails = true
    await hire('unsaved').catch(() => undefined)
    await new Promise(() => {})
  }
  const turn = async (environmentId: string) => {
    if (!addresses.has(environmentId)) return rootTurn(environmentId)
    if (phase === 'first') {
      open += 1
      if (open === 2) bothOpen()
      await new Promise(() => {})
    }
    const readout = await call(addresses.get(environmentId)!, 'read_mail')
    read.push({
      status: readout.status,
      peers: (readout.value?.peers ?? []).map((peer: { label: string }) => peer.label),
    })
  }
  const native = nativeSeatProvider(directory, { recordOutput: true })
  const turns = new Map<string, Promise<void>>()
  // Nothing confirms that a changed worker's first turn stopped, so nothing may start it again.
  const unreachable = (id: string) =>
    phase === 'resumed' && resumedDefaults !== undefined && addresses.has(id)
  const refuse = () => Promise.reject(new Error('fetch failed'))
  const told: string[] = []
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    dispatch: async (input) => {
      if (phase === 'resumed' && !addresses.has(environment.id)) told.push(JSON.stringify(input))
      return environment.dispatch!(input)
    },
    ...(unreachable(environment.id) ? { destroy: refuse } : {}),
    session: (id, options) => {
      const session = environment.session!(id, options)
      const watched = async (signal?: AbortSignal) => {
        const key = `${phase}:${environment.id}`
        const running = turns.get(key) ?? turn(environment.id)
        turns.set(key, running)
        const left = new Promise<never>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
        await Promise.race([running, left])
      }
      return {
        ...session,
        ...(unreachable(environment.id) ? { cancel: refuse, cancelRun: refuse } : {}),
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
      const servers = input.runtimeAttachments?.mcp as Record<string, { url: string }>
      const mail = servers['agent-runtime-peer-mail']
      if (mail !== undefined) addresses.set(environment.id, mail.url)
      sizes.push(input.resources)
      return wrap(environment)
    },
    get: async (id, options) => {
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }

  const sizes: unknown[] = []
  const ended: string[] = []
  const attempts: DriverAttemptRecord[] = []
  const run = () => {
    const context = createFileRunContext(join(directory, 'run'), { withDriver: true })
    const journal: SpawnJournal = {
      beginTree: context.journal.beginTree.bind(context.journal),
      loadTree: context.journal.loadTree.bind(context.journal),
      appendEvent: async (root, event) => {
        if (saveFails) throw new Error('ENOSPC: no space left on device')
        if (event.kind === 'settled' && event.status === 'down') ended.push(event.reason ?? '')
        await context.journal.appendEvent(root, event)
      },
    }
    return supervise(
      testAgentProfile('root', {
        harness: 'opencode',
        tools: runtimeToolDeclarations('spawn_worker'),
      }),
      'Delegate.',
      {
        runId: 'recovered-worker-mail',
        runDir: join(directory, 'run'),
        journal,
        blobs: context.blobs,
        budget: { maxIterations: 40, maxTokens: 4000 },
        perWorker: { maxIterations: 4, maxTokens: 200 },
        maxDepth: 2,
        peerMail: true,
        backend: {
          backend: 'provider',
          provider,
          maxWorkerResources: { cpu: 4 },
          ...(phase === 'resumed' && resumedDefaults ? { defaults: resumedDefaults } : {}),
        },
        driverRetry: { initialBackoffMs: 1, maxBackoffMs: 5 },
        onDriverAttempt: (record) => {
          attempts.push(record)
        },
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
      },
    )
  }

  await expect(run()).rejects.toThrow('durable state unavailable')
  expect(hired).toMatchObject([{ status: 200 }, { status: 200 }])
  expect(addresses.size, JSON.stringify(hired)).toBe(2)

  phase = 'resumed'
  saveFails = false
  const resumed = await run()
  const dispatched = (await readFile(join(directory, 'dispatches.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).environmentId as string)
  return {
    resumed,
    ended,
    attempts,
    read,
    sizes,
    told,
    workers: [...addresses.keys()].sort(),
    turns: dispatched.filter((id) => addresses.has(id)).sort(),
  }
}

it('workers with mail keep their turns and their addresses across a restart', async () => {
  const { resumed, ended, read, sizes, workers, turns } = await restartedTeam()
  expect(ended).toEqual([])
  expect(turns).toEqual(workers)
  expect(sizes).toEqual([undefined, { cpu: 2 }, { cpu: 2 }])
  expect(read.map(({ status }) => status)).toEqual([200, 200])
  expect(read.flatMap(({ peers }) => peers)).toContain('south')
  expect(resumed.kind, JSON.stringify(resumed)).toBe('winner')
}, 60_000)

it('a worker whose request changed ends after three tries, and its lead reads which part', async () => {
  const { attempts, turns, workers, told } = await restartedTeam({
    env: { CHANGED: 'a-value-nobody-should-read' },
  })
  // The first turns may still run, so neither worker's turn was started again.
  expect(turns).toEqual(workers)
  const ends = attempts.filter((record) => record.stop === 'pending-unresolved')
  expect(ends.map((record) => record.attempt)).toEqual([3, 3])
  const settled = told.at(-1)!
  for (const key of ['north', 'south']) expect(settled).toContain(`key:${key}`)
  expect(settled).toContain('conflicts with replay material: create.environmentVariableNames')
  expect(JSON.stringify({ told, attempts })).not.toContain('a-value-nobody-should-read')
}, 60_000)
