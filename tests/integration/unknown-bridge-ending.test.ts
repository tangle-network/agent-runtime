/**
 * The Bridge can close a run as `unknown`: `terminal: true`, but no proof that its agent stopped.
 * That is never a stop. It is also the Bridge's last word, so it is asked for once, and it takes
 * nothing from a turn that had completed.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { NATIVE_STOP_UNCONFIRMED } from '../../src/runtime/environment-close-answer'
import type { BridgeSeam } from '../../src/runtime/supervise/bridge-config'
import { bridgeExecutor } from '../../src/runtime/supervise/bridge-executor'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { driverChild } from '../../src/runtime/supervise/driver-executor'
import {
  createFileRunContext,
  createInMemoryRunContext,
} from '../../src/runtime/supervise/run-context'
import { supervise } from '../../src/runtime/supervise/supervise'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type {
  Agent,
  AgentSpec,
  Budget,
  HeldEnvironment,
  Scope,
  Settled,
  UsageEvent,
} from '../../src/runtime/supervise/types'
import {
  callCoordinationTool,
  type FakeBridge,
  type FakeBridgeTurn,
  openTurn,
  startFakeBridge,
  streamTurn,
} from '../helpers/fake-cli-bridge'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

let bridge: FakeBridge | undefined
afterEach(async () => {
  await bridge?.close()
  bridge = undefined
})

const profile = testAgentProfile('bridge-worker')
/** An agent on a plan: Runtime cancels its run once a usage message crosses its dollar limit. */
const planProfile = testAgentProfile('plan-agent', {
  harness: 'claude-code',
  model: {
    provider: 'anthropic',
    default: 'claude-opus-5-5',
    metadata: { credentialSource: 'subscription' },
  },
})
const CROSSED_BY_ONE_TURN = 0.000_01
const unproven = (runId: string | undefined) =>
  `the Bridge closed run ${runId} without proof that its agent stopped; ${NATIVE_STOP_UNCONFIRMED}`

/** A Bridge whose first turn stays open, and which answers later turns. */
async function openBridge(endingOf: (ask: number) => string | undefined) {
  const turns: FakeBridgeTurn[] = []
  let opened!: () => void
  const started = new Promise<void>((resolve) => {
    opened = resolve
  })
  bridge = await startFakeBridge((body, res) => {
    turns.push(body)
    if (turns.length > 1) {
      streamTurn(res, body, 'continued')
      return
    }
    openTurn(res, body)
    const frame = { choices: [{ delta: { content: 'working' } }] }
    res.write(`id: 1\ndata: ${JSON.stringify(frame)}\n\n`)
    opened()
  }, endingOf)
  return { url: bridge.url, asked: bridge.cancelled, turns, started }
}

function executorFor(bridgeUrl: string, seam: Partial<BridgeSeam> = {}) {
  return bridgeExecutor(
    { profile, harness: null },
    {
      signal: new AbortController().signal,
      seams: { bridge: { bridgeUrl, bridgeBearer: 'test', ...seam } },
    },
  )
}

async function drain(events: AsyncIterable<UsageEvent>): Promise<void> {
  for await (const _event of events) {
  }
}

/** Run one open turn and hand its failure to the test, so nothing rejects unobserved. */
async function runOpenTurn(
  peer: Awaited<ReturnType<typeof openBridge>>,
  seam: Partial<BridgeSeam> = {},
) {
  const executor = executorFor(peer.url, seam)
  const ended = drain(
    executor.execute('work', new AbortController().signal) as AsyncIterable<UsageEvent>,
  ).then(
    () => undefined,
    (error: unknown) => error,
  )
  await peer.started
  return { executor, ended }
}

interface WorkerCase {
  /** Abort the worker at this moment. */
  readonly stopWhen?: Promise<void>
  readonly maxUsd?: number
  /** An environment that the worker holds beside its Bridge run. */
  readonly holds?: HeldEnvironment
  /** How many managers stand between the root and the worker. */
  readonly managers?: number
}

/** Supervise one Bridge worker, or the managers above it, until the root's child settles. */
async function superviseWorker(
  bridgeUrl: string,
  workerProfile: AgentProfile,
  { stopWhen, maxUsd, holds, managers = 0 }: WorkerCase = {},
) {
  const context = createInMemoryRunContext({ withDriver: true })
  const worker = {
    name: 'bridge-worker',
    act: async () => undefined,
    executorSpec: {
      profile: workerProfile,
      harness: null,
      executorFactory: (_spec, ctx) =>
        Object.assign(
          bridgeExecutor(
            { profile: workerProfile, harness: null },
            {
              signal: ctx.signal,
              node: ctx.node,
              seams: { bridge: { bridgeUrl, bridgeBearer: 'test' } },
            },
          ),
          holds === undefined ? {} : { heldEnvironments: () => [holds] },
        ),
    },
  } as Agent<unknown, unknown> & { executorSpec: AgentSpec }
  let child: Agent<unknown, unknown> = worker
  let budget: Budget = {
    maxIterations: 4,
    maxTokens: 1_000,
    ...(maxUsd === undefined ? {} : { maxUsd }),
  }
  for (let level = 1; level <= managers; level += 1) {
    const name = `manager-${level}`
    const below = { agent: child, budget }
    const act = async (_task: unknown, scope: Scope<unknown>) => {
      const spawned = scope.spawn(below.agent, 'work', {
        label: below.agent.name,
        budget: below.budget,
      })
      if (!spawned.ok) throw new Error(spawned.reason)
      await scope.next()
      return 'led'
    }
    child = driverChild(testAgentProfile(name), { name, act }, context.journal)
    budget = { maxIterations: 4 + level, maxTokens: 1_000 * (level + 1), maxUsd: level / 10 }
  }
  let settled: Settled<unknown> | undefined
  const root: Agent<unknown, unknown> = {
    name: 'root',
    async act(_task, scope: Scope<unknown>) {
      const spawned = scope.spawn(child, 'work', { label: child.name, budget })
      if (!spawned.ok) throw new Error(spawned.reason)
      if (stopWhen !== undefined) {
        await stopWhen
        spawned.handle.abort('stopped by the test')
      }
      settled = (await scope.next()) ?? undefined
      return null
    },
  }
  const result = await createSupervisor<unknown, unknown>().run(root, 'root task', {
    budget: {
      maxIterations: 10,
      maxTokens: 10_000,
      ...(maxUsd === undefined ? {} : { maxUsd: 1 }),
    },
    teardownConfirmMs: 5_000,
    runId: 'unknown-bridge-ending',
    ...context,
  })
  return { settled, unconfirmed: result.teardownUnconfirmed ?? [] }
}

describe('a Bridge run that ended as unknown', () => {
  it('stays unconfirmed, and the Bridge is asked once', async () => {
    const peer = await openBridge((ask) => (ask === 1 ? 'unknown' : 'cancelled'))
    const { settled, unconfirmed } = await superviseWorker(peer.url, profile, {
      stopWhen: peer.started,
    })
    expect(settled?.kind).toBe('down')
    expect(unconfirmed.map((node) => node.detail)).toEqual([
      expect.stringContaining(unproven(peer.turns[0]?.run_id)),
    ])
    expect(peer.asked).toHaveLength(1)
  })

  it('leaves a worker its answer when its last message crossed the dollar limit', async () => {
    const turns: FakeBridgeTurn[] = []
    bridge = await startFakeBridge(
      (body, res) => {
        turns.push(body)
        streamTurn(res, body, 'RESULT=42')
      },
      () => 'unknown',
    )
    const { settled, unconfirmed } = await superviseWorker(bridge.url, planProfile, {
      maxUsd: CROSSED_BY_ONE_TURN,
    })
    expect(bridge.cancelled).toEqual([turns[0]?.run_id])
    expect(settled).toMatchObject({ kind: 'done', out: { content: 'RESULT=42' } })
    expect(unconfirmed).toMatchObject([
      { status: 'done', detail: expect.stringContaining(unproven(turns[0]?.run_id)) },
    ])
  })

  it('leaves a manager its turn when its last message crossed the dollar limit', async () => {
    const turns: FakeBridgeTurn[] = []
    bridge = await startFakeBridge(
      (body, res) => {
        turns.push(body)
        streamTurn(res, body, 'managed')
      },
      () => 'unknown',
    )
    const attempts: DriverAttemptRecord[] = []
    const result = await supervise(planProfile, 'Lead the work.', {
      backend: { backend: 'bridge', bridgeUrl: bridge.url, bridgeBearer: 'test' },
      budget: { maxIterations: 4, maxTokens: 10_000, maxUsd: CROSSED_BY_ONE_TURN },
      onDriverAttempt: (record) => void attempts.push(record),
    })
    expect(turns).toHaveLength(1)
    expect(bridge.cancelled).toEqual([turns[0]?.run_id])
    expect(attempts.length).toBeGreaterThan(0)
    expect(attempts.filter((record) => record.error !== undefined)).toEqual([])
    expect(result.teardownUnconfirmed).toMatchObject([
      { label: 'scope owner', detail: unproven(turns[0]?.run_id) },
    ])
  })

  it('leaves a nested manager its answer, and journals its unproven stop', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'unproven-lead-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runDir = join(directory, 'run')
    const lead = { ...planProfile, tools: runtimeToolDeclarations('spawn_worker') }
    const turns: FakeBridgeTurn[] = []
    bridge = await startFakeBridge(
      async (body, res) => {
        turns.push(body)
        if (turns.length === 1) {
          await callCoordinationTool(body, 'spawn_worker', {
            profile: lead,
            task: 'Lead one part.',
            label: 'lead',
            budget: { maxIterations: 4, maxTokens: 10_000, maxUsd: CROSSED_BY_ONE_TURN },
          })
        }
        streamTurn(res, body, 'managed')
      },
      () => 'unknown',
    )
    const result = await supervise({ ...lead, name: 'root' }, 'Lead the work.', {
      runDir,
      runId: 'unproven-lead',
      backend: { backend: 'bridge', bridgeUrl: bridge.url, bridgeBearer: 'test' },
      budget: { maxIterations: 20, maxTokens: 100_000, maxUsd: 1 },
      perWorker: { maxIterations: 4, maxTokens: 10_000 },
      maxDepth: 3,
    })
    const led = turns.filter((turn) => turn.agent_profile.name === lead.name)
    expect(led).toHaveLength(1)
    expect(bridge.cancelled).toEqual([led[0]?.run_id])
    expect(result.tree.nodes.filter((node) => node.label === 'lead')).toMatchObject([
      { status: 'done' },
    ])
    const row = {
      label: 'lead',
      status: 'done',
      stopUnproven: true,
      detail: expect.stringContaining(unproven(led[0]?.run_id)),
    }
    expect(result.teardownUnconfirmed).toMatchObject([row])
    // What a later process reads.
    const { journal } = createFileRunContext(runDir, { withDriver: true })
    const events = (await journal.loadTree('unproven-lead')) ?? []
    expect(events.filter((event) => event.kind === 'teardown-unconfirmed')).toMatchObject([row])
  })

  it('leaves two managers their answers when the row below names an environment', async () => {
    const turns: FakeBridgeTurn[] = []
    bridge = await startFakeBridge(
      (body, res) => {
        turns.push(body)
        streamTurn(res, body, 'RESULT=42')
      },
      () => 'unknown',
    )
    const holds = { provider: 'files', environmentId: 'kept-1', keptFor: 'evidence' } as const
    const { settled, unconfirmed } = await superviseWorker(bridge.url, planProfile, {
      maxUsd: CROSSED_BY_ONE_TURN,
      holds,
      managers: 2,
    })
    expect(settled).toMatchObject({ kind: 'done', out: 'led' })
    expect(unconfirmed.map((row) => row.label)).toEqual(['manager-2', 'manager-1', 'bridge-worker'])
    for (const row of unconfirmed) {
      expect(row).toMatchObject({ status: 'done', stopUnproven: true })
      expect(row.kept).toContainEqual(holds)
      expect(row.detail).toMatch(/^Look after the environments named here first\. The stop of/u)
      expect(row.detail).toContain(unproven(turns[0]?.run_id))
    }
  })

  it('answers every cancel with unknown', async () => {
    const peer = await openBridge((ask) => (ask === 1 ? 'unknown' : 'cancelled'))
    const { executor, ended } = await runOpenTurn(peer)
    const request = { operationId: 'op-1', reason: 'operator stopped the run' }
    const answer = {
      status: 'unknown',
      effect: 'unknown',
      detail: unproven(peer.turns[0]?.run_id),
    }
    expect(await executor.cancel?.(request)).toMatchObject(answer)
    expect(await executor.cancel?.(request)).toMatchObject(answer)
    expect(peer.asked).toHaveLength(1)
    expect(await ended).toBeInstanceOf(Error)
  })

  it('does not continue the session of an interrupted turn', async () => {
    const peer = await openBridge(() => 'unknown')
    const { executor, ended } = await runOpenTurn(peer)
    expect(executor.deliver?.({ steer: 'use the corrected plan', interrupt: true })).toBe(true)
    expect(String(await ended)).toContain('its session was not continued')
    expect(peer.turns).toHaveLength(1)
  })

  it('still asks the host for the record of the run', async () => {
    const peer = await openBridge(() => 'unknown')
    const captured: string[] = []
    const { executor, ended } = await runOpenTurn(peer, {
      harnessTranscript: async ({ runs }) => {
        captured.push(...runs.map((run) => run.runId))
        return { status: 'unavailable', reason: 'capture-did-not-run' }
      },
    })
    await executor.teardown('brutalKill')
    await ended
    await executor.harnessTranscriptSettled?.()
    expect(captured).toEqual([peer.turns[0]?.run_id])
  })
})

describe('a Bridge run with another ending', () => {
  it.each([undefined, 'ended'])('does not take the status %s as a stop', async (status) => {
    const peer = await openBridge(() => status)
    const { executor, ended } = await runOpenTurn(peer)
    expect(await executor.teardown('brutalKill')).toEqual({
      destroyed: false,
      detail: unproven(peer.turns[0]?.run_id),
      permanent: true,
      stopUnproven: true,
    })
    await ended
  })

  it.each(['done', 'error', 'cancelled'])('is stopped after %s, asked once', async (status) => {
    const peer = await openBridge(() => status)
    const { unconfirmed } = await superviseWorker(peer.url, profile, { stopWhen: peer.started })
    expect(unconfirmed).toEqual([])
    expect(peer.asked).toHaveLength(1)
  })

  it('needs no cancel after a completed turn', async () => {
    bridge = await startFakeBridge((body, res) => streamTurn(res, body, 'done'))
    const executor = executorFor(bridge.url)
    await drain(
      executor.execute('work', new AbortController().signal) as AsyncIterable<UsageEvent>,
    )
    expect(await executor.teardown('brutalKill')).toEqual({ destroyed: true })
    expect(bridge.cancelled).toEqual([])
  })
})
