/**
 * A provider can answer `unknown` for a run: its agent may still be running, or the provider could
 * not record how it ended. Runtime refused such a run's transcript before it asked the host, so the
 * records of a graph's ordinary agents were lost. The host's own evidence decides, and `unknown`
 * alone never releases the environment.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSessionStatus } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { createInMemoryRunContext, createSupervisor } from '../../src/runtime'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import {
  captureBoundHarnessTranscript,
  type HarnessTranscriptCapture,
} from '../../src/runtime/harness-transcript'
import type { BridgeSeam } from '../../src/runtime/supervise/bridge-config'
import type { Settled } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

type CaptureRequest = Parameters<NonNullable<BridgeSeam['harnessTranscript']>>[0]

/** The durable test provider, whose sessions answer `status` for every run. With `resultLost` a
 * turn never gets its result, so its environment is released when the run settles. */
function providerAnswering(
  stateFile: string,
  status: AgentSessionStatus,
  resultLost: boolean,
): AgentEnvironmentProvider {
  const base = durableRetainedProvider(stateFile)
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    session: (id, options) => {
      const session = environment.session!(id, options)
      return {
        ...session,
        status: async () => status,
        result: async () => {
          if (resultLost) throw new Error('provider result read lost')
          return session.result()
        },
      }
    },
  })
  return {
    ...base,
    create: async (input) => wrap(await base.create(input)),
    async get(id) {
      const environment = await base.get!(id)
      return environment && wrap(environment)
    },
  }
}

/** The host's bound copy of the native session, as a complete one. */
const nativeCopy = (request: CaptureRequest) =>
  captureBoundHarnessTranscript({
    harness: request.harness,
    nativeSessionId: 'native-session',
    binding: {
      kind: 'provider',
      controlRef: request.controlRef,
      sessionId: request.sessionId,
      nativeSessionId: 'native-session',
      profileDigest: request.profileDigest,
      node: request.node,
      runs: request.runs,
    },
    files: [{ path: 'native.json', nativeSessionId: 'native-session' }],
    read: async () => new TextEncoder().encode('{"id":"native-session"}'),
    parse: (text) => ({
      nativeSessionId: JSON.parse(text).id,
      children: [],
      integrity: { truncated: false, unparsedRecords: 0, gaps: [] },
    }),
    signal: request.signal,
  })

const isTranscript = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && 'harness' in value && 'files' in value

/** One worker runs to its result; its transcript receipt and what became of its environment. With
 * `saveFails` no transcript can be stored until the worker has settled. */
async function workerOn(
  status: AgentSessionStatus,
  host: (request: CaptureRequest) => Promise<HarnessTranscriptCapture>,
  { resultLost = false, saveFails = false } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'unknown-run-ending-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const provider = providerAnswering(join(directory, 'provider.json'), status, resultLost)
  const requests: CaptureRequest[] = []
  let settled: Settled<unknown> | undefined
  const context = createInMemoryRunContext()
  const put = context.blobs.put.bind(context.blobs)
  context.blobs.put = async (ref, value) => {
    if (saveFails && settled === undefined && isTranscript(value))
      throw new Error('transcript store is full')
    await put(ref, value)
  }
  await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        const worker = {
          name: 'worker',
          act: async () => 'unused',
          executorSpec: {
            profile: testAgentProfile('worker'),
            harness: null,
            executorFactory: providerAsExecutor(provider, {
              defaults: { workspace: { cwd: { base: 'host', path: directory } } },
              harnessTranscript: async (request) => {
                requests.push(request)
                return host(request)
              },
            }),
          },
        }
        const budget = { maxIterations: 1, maxTokens: 100 }
        expect(scope.spawn(worker, 'do the work', { budget }).ok).toBe(true)
        settled = (await scope.next()) ?? undefined
        return 'finished'
      },
    },
    null,
    {
      ...context,
      runId: 'unknown-ending',
      retainedAtSettlement: resultLost || saveFails ? 'release' : 'keep',
      budget: { maxIterations: 2, maxTokens: 200 },
    },
  )
  const events = (await context.journal.loadTree('unknown-ending')) ?? []
  const closed = events.flatMap((event) =>
    event.kind === 'settled' ? [event.harnessTranscript] : [],
  )
  const saved = await Promise.all(
    events.flatMap((event) =>
      event.kind === 'execution-evidence' ? [context.blobs.get(event.outRef)] : [],
    ),
  )
  return {
    settled,
    saved: saved.flatMap((record) => {
      const { kind, harnessTranscript } = record as { kind?: unknown; harnessTranscript?: unknown }
      return kind === 'harness-transcript' ? [harnessTranscript] : []
    }),
    receipt: settled?.harnessTranscript,
    closed,
    requests,
    kept: (await provider.list!()).length === 1,
  }
}

const UNKNOWN = expect.stringContaining('does not know how this run ended')

it('saves the whole record after an unknown ending when the host proves the agent stopped', async () => {
  const { receipt, requests, kept } = await workerOn('unknown', async (request) => {
    const copy = await nativeCopy(request)
    return copy.status === 'captured' ? { ...copy, agentStopped: true } : copy
  })
  expect(receipt).toMatchObject({ status: 'available', coverageComplete: true, missing: [] })
  expect(requests.map((request) => request.ending)).toEqual(['unknown'])
  expect(kept).toBe(false)
})

it('never saves a record as whole while the agent of an unknown ending may still run', async () => {
  const { receipt, kept } = await workerOn('unknown', nativeCopy)
  expect(receipt).toMatchObject({
    status: 'available',
    coverageComplete: false,
    missing: ['agent-stop-unproven'],
  })
  expect(kept).toBe(true)
})

it('closes the record with the whole copy that the release could read', async () => {
  let reads = 0
  const { receipt, closed, kept } = await workerOn(
    'unknown',
    async (request) => {
      const copy = await nativeCopy(request)
      reads += 1
      return copy.status === 'captured' && reads > 1 ? { ...copy, agentStopped: true } : copy
    },
    { resultLost: true },
  )
  expect(receipt).toMatchObject({ status: 'available', coverageComplete: false })
  expect(closed.at(-1)).toMatchObject({ status: 'available', coverageComplete: true })
  expect(kept).toBe(false)
})

it.each([
  [
    'answers that it has none',
    async (): Promise<HarnessTranscriptCapture> => ({
      status: 'unavailable',
      reason: 'capture-failed',
      skipped: [{ path: 'native', reason: 'the host has no copy' }],
    }),
    'the host has no copy',
  ],
  [
    'fails',
    async (): Promise<HarnessTranscriptCapture> => {
      throw new Error('private host text')
    },
    'Trusted provider native capture failed or exceeded its bound',
  ],
] as const)('says that the ending is unknown when the host %s', async (_how, host, reason) => {
  const { receipt, kept } = await workerOn('unknown', host)
  expect(receipt).toMatchObject({
    status: 'unavailable',
    skipped: [{ reason }, { reason: UNKNOWN }],
  })
  expect(kept).toBe(true)
})

it('does not ask the host while the provider says that the run is still going', async () => {
  const { receipt, requests, kept } = await workerOn('running', nativeCopy)
  expect(receipt).toMatchObject({
    status: 'unavailable',
    skipped: [{ reason: 'Native capture requires exact terminal provider proof' }],
  })
  expect(requests).toEqual([])
  expect(kept).toBe(true)
})

it('keeps the environment after a proven ending when the host says that the agent still runs', async () => {
  const { receipt, requests, kept } = await workerOn('completed', async (request) => {
    const copy = await nativeCopy(request)
    return copy.status === 'captured' ? { ...copy, agentStopped: false } : copy
  })
  expect(requests[0]).toBeDefined()
  expect(requests[0]?.ending).toBeUndefined()
  expect(receipt).toMatchObject({
    status: 'available',
    coverageComplete: false,
    missing: ['agent-stop-unproven'],
  })
  expect(kept).toBe(true)
})

it('finishes a worker whose transcript could not be saved, and saves the same copy again', async () => {
  let reads = 0
  const { settled, receipt, saved, kept } = await workerOn(
    'completed',
    async (request) => {
      const copy = await nativeCopy(request)
      reads += 1
      return copy.status === 'captured' && reads > 1
        ? { ...copy, coverageComplete: false, missing: ['child-session'] }
        : copy
    },
    { saveFails: true },
  )
  // The transcript is only evidence: its lead gets a finished worker, and pays for no other.
  expect(settled).toMatchObject({ kind: 'done' })
  expect(receipt).toMatchObject({ status: 'unavailable', reason: 'transcript-persistence-failed' })
  // Its environment was kept until the release had saved the copy. A later read was incomplete.
  expect(saved).toEqual([
    receipt,
    expect.objectContaining({ status: 'available', coverageComplete: true, missing: [] }),
  ])
  expect(reads).toBe(1)
  expect(kept).toBe(false)
})
