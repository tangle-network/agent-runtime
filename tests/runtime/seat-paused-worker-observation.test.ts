/**
 * agent-runtime#3215: a worker held at the seat gate showed its manager as an ordinary `queued`
 * worker, so the manager steered a worker that could not act in the run. The journal fold must keep
 * the gate and its `resumeAt` (even across the `reconciled` floor the seat pause writes), and the
 * observation must say the worker will not run when the seat reopens after its own deadline.
 */
import { describe, expect, it } from 'vitest'
import { materializeTreeView } from '../../src/durable/spawn-journal/tree-view'
import { admissionWaitReport } from '../../src/mcp/tools/coordination-worker-observation'
import type { Budget, SpawnEvent, Spend } from '../../src/runtime/supervise/types'

const budget: Budget = { maxTokens: 10_000, maxIterations: 8 }
const spent: Spend = { iterations: 0, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 }

describe('a worker held at the seat gate', () => {
  it('keeps its gate, resumeAt and deadline through the reconciled floor', () => {
    const events: SpawnEvent[] = [
      {
        kind: 'spawned',
        id: 'run:s0',
        label: 'referee',
        budget,
        runtime: 'router',
        seq: 0,
        at: '2026-12-15T04:07:40Z',
      },
      {
        kind: 'admission-granted',
        id: 'run:s0',
        attemptId: 'attempt-1',
        deadlineArmedAt: '2026-12-15T04:07:40Z',
        deadlineAt: '2026-12-15T06:12:40Z',
        seq: 0,
        at: '2026-12-15T04:07:40Z',
      },
      {
        kind: 'admission-queued',
        id: 'run:s0',
        attemptId: 'attempt-1',
        gate: 'seat',
        resumeAt: '2026-12-16T20:00:00Z',
        seq: 1,
        at: '2026-12-15T04:14:32Z',
      },
      // The seat pause's accounting floor: it must not erase the wait it is accounting for.
      {
        kind: 'reconciled',
        id: 'run:s0',
        spent,
        seq: 0,
        at: '2026-12-15T04:14:32Z',
      },
    ]
    const node = materializeTreeView(events).nodes.find((candidate) => candidate.id === 'run:s0')
    expect(node).toMatchObject({
      gate: 'seat',
      resumeAt: '2026-12-16T20:00:00Z',
      deadlineAt: Date.parse('2026-12-15T06:12:40Z'),
    })
  })

  it('drops the gate and note once a seat-paused worker is cancelled', () => {
    const events: SpawnEvent[] = [
      {
        kind: 'spawned',
        id: 'run:s0',
        label: 'referee',
        budget,
        runtime: 'router',
        seq: 0,
        at: '2026-12-15T04:07:40Z',
      },
      {
        kind: 'admission-granted',
        id: 'run:s0',
        attemptId: 'attempt-1',
        deadlineArmedAt: '2026-12-15T04:07:40Z',
        deadlineAt: '2026-12-15T06:12:40Z',
        seq: 0,
        at: '2026-12-15T04:07:40Z',
      },
      {
        kind: 'admission-queued',
        id: 'run:s0',
        attemptId: 'attempt-1',
        gate: 'seat',
        resumeAt: '2026-12-16T20:00:00Z',
        seq: 1,
        at: '2026-12-15T04:14:32Z',
      },
      {
        kind: 'seat-paused',
        id: 'run:s0',
        resumeAt: '2026-12-16T20:00:00Z',
        seq: 0,
        at: '2026-12-15T04:15:46Z',
      },
      {
        kind: 'cancelled',
        id: 'run:s0',
        reason: 'cancelled while waiting on the seat gate',
        seq: 0,
        at: '2026-12-15T06:18:00Z',
      },
    ]
    const node = materializeTreeView(events).nodes.find((candidate) => candidate.id === 'run:s0')
    expect(node?.status).toBe('cancelled')
    // A settled node keeps no admission clock: no gate and no wait note, so `observe_agent`
    // never tells the manager to cancel a worker that has already ended.
    expect(node?.gate).toBeUndefined()
    expect(node?.resumeAt).toBeUndefined()
    expect(admissionWaitReport(node ?? {})).toEqual({})
  })

  it('says the worker will not run when the seat reopens after its deadline', () => {
    expect(
      admissionWaitReport({
        gate: 'seat',
        resumeAt: '2026-12-16T20:00:00Z',
        deadlineAt: Date.parse('2026-12-15T06:12:40Z'),
      }),
    ).toMatchObject({
      gate: 'seat',
      resumeAt: '2026-12-16T20:00:00Z',
      willRunInThisRun: false,
      waitNote: expect.stringContaining('will not run in this run'),
    })
  })

  it('says the worker will run when the seat reopens before its deadline', () => {
    expect(
      admissionWaitReport({
        gate: 'seat',
        resumeAt: '2026-12-15T06:00:00Z',
        deadlineAt: Date.parse('2026-12-15T06:12:40Z'),
      }),
    ).toMatchObject({ gate: 'seat', willRunInThisRun: true })
  })

  it('names a slot gate without inventing a reopen time', () => {
    expect(admissionWaitReport({ gate: 'slot' })).toEqual({ gate: 'slot' })
  })
})
