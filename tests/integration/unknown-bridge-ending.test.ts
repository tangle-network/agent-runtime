/**
 * The Bridge can close a run as `unknown`: `terminal: true`, but no proof that its agent stopped.
 * Only a proven status may count as a stop, and the retry ends with a proof or with its window.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import { NATIVE_STOP_UNCONFIRMED } from '../../src/runtime/environment-close-answer'
import type { BridgeSeam } from '../../src/runtime/supervise/bridge-config'
import { bridgeExecutor } from '../../src/runtime/supervise/bridge-executor'
import { createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, AgentSpec, Scope, UsageEvent } from '../../src/runtime/supervise/types'
import {
  type FakeBridge,
  type FakeBridgeTurn,
  openTurn,
  startFakeBridge,
  streamTurn,
} from '../helpers/fake-cli-bridge'
import { testAgentProfile } from '../kernel/test-agent-profile'

let bridge: FakeBridge | undefined
afterEach(async () => {
  await bridge?.close()
  bridge = undefined
})

const profile = testAgentProfile('bridge-worker')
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

/** Supervise one Bridge worker, abort it during its turn, and settle the run. */
async function abortWorker(
  peer: Awaited<ReturnType<typeof openBridge>>,
  teardownConfirmMs: number,
): Promise<ReadonlyArray<{ detail?: string }>> {
  const worker = {
    name: 'bridge-worker',
    act: async () => undefined,
    executorSpec: {
      profile,
      harness: null,
      executorFactory: (_spec, ctx) =>
        bridgeExecutor(
          { profile, harness: null },
          {
            signal: ctx.signal,
            node: ctx.node,
            seams: { bridge: { bridgeUrl: peer.url, bridgeBearer: 'test' } },
          },
        ),
    },
  } as Agent<unknown, unknown> & { executorSpec: AgentSpec }
  const root: Agent<unknown, unknown> = {
    name: 'root',
    async act(_task, scope: Scope<unknown>) {
      const spawned = scope.spawn(worker, 'work', {
        label: 'bridge-worker',
        budget: { maxIterations: 4, maxTokens: 1_000 },
      })
      if (!spawned.ok) throw new Error(spawned.reason)
      await peer.started
      spawned.handle.abort('stopped by the test')
      await scope.next()
      return null
    },
  }
  const result = await createSupervisor<unknown, unknown>().run(root, 'root task', {
    budget: { maxIterations: 10, maxTokens: 10_000 },
    teardownConfirmMs,
    runId: 'unknown-bridge-ending',
    journal: new InMemorySpawnJournal(),
    blobs: new InMemoryResultBlobStore(),
    executors: createExecutorRegistry(),
  })
  return result.teardownUnconfirmed ?? []
}

describe('a Bridge run that ended as unknown', () => {
  it('stays unconfirmed when no proof comes, and the asking ends with its window', async () => {
    const peer = await openBridge(() => 'unknown')
    const unconfirmed = await abortWorker(peer, 600)
    expect(unconfirmed.map((node) => node.detail)).toEqual([
      expect.stringContaining(unproven(peer.turns[0]?.run_id)),
    ])
    expect(peer.asked.length).toBeGreaterThan(1)
    // A request sent as the window closed may still arrive; after it there are no more.
    await new Promise((resolve) => setTimeout(resolve, 200))
    const asks = peer.asked.length
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(peer.asked).toHaveLength(asks)
  })

  it('is confirmed by the first later answer with proof, and is not asked again', async () => {
    const peer = await openBridge((ask) => (ask < 3 ? 'unknown' : 'cancelled'))
    expect(await abortWorker(peer, 10_000)).toEqual([])
    expect(peer.asked).toHaveLength(3)
  })

  it('answers a cancel with unknown until the Bridge proves the stop', async () => {
    const peer = await openBridge((ask) => (ask === 1 ? 'unknown' : 'cancelled'))
    const { executor, ended } = await runOpenTurn(peer)
    const request = { operationId: 'op-1', reason: 'operator stopped the run' }
    expect(await executor.cancel?.(request)).toMatchObject({
      status: 'unknown',
      effect: 'unknown',
      detail: unproven(peer.turns[0]?.run_id),
    })
    expect(await executor.cancel?.(request)).toMatchObject({
      status: 'accepted',
      effect: 'cancelled',
    })
    expect(await executor.teardown('brutalKill')).toEqual({ destroyed: true })
    expect(peer.asked).toHaveLength(2)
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
  it.each([undefined, 'ended'])('does not take the status %s as proof', async (status) => {
    const peer = await openBridge(() => status)
    const { executor, ended } = await runOpenTurn(peer)
    expect(await executor.teardown('brutalKill')).toEqual({
      destroyed: false,
      detail: unproven(peer.turns[0]?.run_id),
    })
    await ended
  })

  it.each(['done', 'error', 'cancelled'])('is stopped after %s, asked once', async (status) => {
    const peer = await openBridge(() => status)
    expect(await abortWorker(peer, 10_000)).toEqual([])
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
