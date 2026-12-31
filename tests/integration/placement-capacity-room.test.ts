import { rm } from 'node:fs/promises'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { it } from 'vitest'
import { createInMemoryRunContext, createSupervisor } from '../../src/runtime'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import type { Agent, Settled } from '../../src/runtime/supervise/types'
import { testAgentProfile } from '../kernel/test-agent-profile'
import { runPlacementCapacityRoot } from './fixtures/placement-capacity-root'
import { ProcessFixture, prepareExecutables } from './fixtures/uncertain-create-harness'
import { capacityTimeline } from './fixtures/uncertain-create-protocol'

// Each case starts its own service, provider and run directory; they wait out the same windows
// together rather than one after the other, each closing only its own fixture.
it.concurrent.for(['capacity', 'keyed', 'starting'] as const)(
  'waits out successive %s create refusals on one drive and completes when room returns',
  async (refusal, { expect, onTestFinished }) => {
    const { result, records, state } = await runPlacementCapacityRoot(
      'success',
      refusal,
      onTestFinished,
    )
    // The create waited inside the first drive: no attempt failed, paused or was charged.
    const timeline = JSON.stringify(capacityTimeline(state.requests))
    expect(records, timeline).toEqual([expect.objectContaining({ attempt: 1, stop: 'completed' })])
    expect(records[0]).not.toHaveProperty('error')
    expect(result.continuation).toMatchObject({
      ended: 'completed',
      attempts: 1,
      failureRetries: 0,
      unavailablePauses: 0,
    })
    expect(state.requests.filter((row) => row.kind === 'provision-admitted')).toHaveLength(1)
    expect(state.runs).toHaveLength(1)
    expect(state.runs[0]).toMatchObject({ status: 'completed', processResult: { exitCode: 0 } })
  },
  900_000,
)

// #3341: the service said once that no host had room, then answered nothing. The run ended although
// it had time left. The client here gives up on a silent create before Runtime's own limit does, as
// it does by default.
it.concurrent(
  'a worker refused for room waits on through two creates without an answer',
  async ({ expect, onTestFinished }) => {
    const { bundle, executables } = await prepareExecutables()
    onTestFinished(() => rm(bundle, { recursive: true, force: true }))
    const fixture = await ProcessFixture.start(
      'json-observation-long-create-capacity-success',
      executables,
      { coordinator: false, onTestFinished },
    )
    await fixture.control({
      finish: true,
      capacityOutage: {
        ms: 60_000,
        retryAfterSeconds: 1,
        phases: ['acquisition'],
        refusal: 'silent',
      },
    })
    const provider = createTangleProvider({
      readyTimeoutMs: 5_000,
      client: new Sandbox({
        apiKey: 'offline-not-a-secret',
        baseUrl: fixture.url,
        platformUrl: fixture.url,
        trustLocalCliAuth: false,
        directExec: false,
      }),
    })
    const worker: Agent<unknown, unknown> = Object.assign(
      { name: 'placed-late', act: async () => 'unused' },
      {
        executorSpec: {
          profile: testAgentProfile('placed-late', {
            model: { provider: 'openai', default: 'fixture-model' },
          }),
          harness: null,
          executorFactory: providerAsExecutor(provider),
        },
      },
    )
    // What its lead can read while it waits, one entry per announced next request.
    const waits = new Map<number, { status: string; refusals: number; reason?: string }>()
    let settled: Settled<unknown> | null = null
    await createSupervisor<unknown, unknown>().run(
      {
        name: 'root',
        async act(_task, scope) {
          const spawned = scope.spawn(worker, 'Report the offline native result.', {
            budget: { maxIterations: 1, maxTokens: 100 },
          })
          if (!spawned.ok) throw new Error(spawned.reason)
          const reading = setInterval(() => {
            const node = scope.view.nodes.find(({ id }) => id === spawned.handle.id)
            const wait = node?.machineWait
            if (node === undefined || wait?.nextAttemptAt === undefined) return
            const { refusals, reason } = wait
            waits.set(wait.nextAttemptAt, { status: node.status, refusals, reason })
          }, 50)
          try {
            settled = await scope.next()
          } finally {
            clearInterval(reading)
          }
          return 'finished'
        },
      },
      'task',
      {
        ...createInMemoryRunContext(),
        runId: 'placement-through-silence',
        budget: { maxIterations: 4, maxTokens: 1_000 },
        signal: AbortSignal.timeout(90_000),
      },
    )
    const { requests, provisions } = await fixture.state()
    const story = JSON.stringify([settled, [...waits], capacityTimeline(requests)])
    expect(settled, story).toMatchObject({ kind: 'done' })
    const creates = requests.filter(({ kind }) =>
      ['capacity-create-refused', 'capacity-create-unanswered', 'create'].includes(kind),
    )
    const kinds = creates.map(({ kind }) => kind)
    expect(kinds, story).toEqual([
      'capacity-create-refused',
      'capacity-create-unanswered',
      'capacity-create-unanswered',
      'create',
    ])
    expect(new Set(creates.map(({ key }) => key)).size, 'create keys').toBe(1)
    expect(provisions, 'machines').toHaveLength(1)
    // One wait after the refusal and one after the silence, both for the room it was refused.
    const wait = expect.objectContaining({
      status: 'acquiring',
      refusals: 1,
      reason: expect.stringContaining('No host has room'),
    })
    expect([...waits.values()], story).toEqual([wait, wait])
  },
  120_000,
)
