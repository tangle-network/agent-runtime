import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileDelegationStore } from '../../src/mcp/delegation-store'
import { capDelegationTrace, type DelegationTraceSpan } from '../../src/mcp/delegation-trace'
import { DelegationTaskQueue } from '../../src/mcp/task-queue'
import type { DelegateCodeArgs } from '../../src/mcp/types'
import type { LoopTraceEvent } from '../../src/runtime/types'

const codeArgs: DelegateCodeArgs = { goal: 'fix bug', repoRoot: '/repo' }

function coderOutput() {
  return {
    branch: 'b',
    patch: 'diff',
    testResult: { passed: true, output: '' },
    typecheckResult: { passed: true, output: '' },
    diffStats: { filesChanged: 1, insertions: 1, deletions: 0 },
  }
}

function loopEvents(runId = 'run-1'): LoopTraceEvent[] {
  return [
    {
      kind: 'loop.started',
      runId,
      timestamp: 1000,
      payload: {
        driver: 'single-shot',
        agentRunNames: ['coder'],
        maxIterations: 1,
        maxConcurrency: 1,
      },
    },
    {
      kind: 'loop.plan',
      runId,
      timestamp: 1001,
      payload: { roundIndex: 0, plannedCount: 1, moveKind: 'refine', childIndices: [0] },
    },
    {
      kind: 'loop.iteration.started',
      runId,
      timestamp: 1002,
      payload: { iterationIndex: 0, agentRunName: 'coder', taskHash: 'h' },
    },
    {
      kind: 'loop.iteration.dispatch',
      runId,
      timestamp: 1003,
      payload: {
        iterationIndex: 0,
        agentRunName: 'coder',
        placement: 'sibling',
        sandboxId: 'sbx-1',
      },
    },
    {
      kind: 'loop.iteration.ended',
      runId,
      timestamp: 2000,
      payload: { iterationIndex: 0, agentRunName: 'coder', costUsd: 0.5, durationMs: 998 },
    },
    {
      kind: 'loop.decision',
      runId,
      timestamp: 2001,
      payload: { decision: 'pick-winner', historyLength: 1 },
    },
    {
      kind: 'loop.ended',
      runId,
      timestamp: 2002,
      payload: { winnerIterationIndex: 0, totalCostUsd: 0.5, durationMs: 1002, iterations: 1 },
    },
  ]
}

function span(i: number, padBytes = 0): DelegationTraceSpan {
  return {
    spanId: `span-${i}`,
    name: 'loop.iteration',
    kind: 'branch',
    startMs: i,
    endMs: i + 1,
    ...(padBytes > 0 ? { meta: { pad: 'x'.repeat(padBytes) } } : {}),
  }
}

describe('capDelegationTrace', () => {
  it('drops oldest-first past the span cap and marks truncated', () => {
    const spans = Array.from({ length: 600 }, (_, i) => span(i))
    const { trace, truncated } = capDelegationTrace(spans)
    expect(trace).toHaveLength(512)
    expect(truncated).toBe(true)
    expect(trace[0]!.spanId).toBe('span-88')
    expect(trace[trace.length - 1]!.spanId).toBe('span-599')
  })
})

describe('DelegationTaskQueue trace tee', () => {
  let dir: string | undefined

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('journals the compact span tree onto the record at loop.ended', async () => {
    const store = new (await import('../../src/mcp/delegation-store')).InMemoryDelegationStore()
    const queue = await DelegationTaskQueue.restore({ store })
    const { taskId } = queue.submit<DelegateCodeArgs>({
      profile: 'coder',
      args: codeArgs,
      run: async (ctx) => {
        for (const event of loopEvents()) await ctx.traceEmitter?.emit(event)
        return coderOutput()
      },
    })
    await new Promise((r) => setImmediate(r))
    await queue.flush()
    expect(queue.status(taskId)?.status).toBe('completed')
    const persisted = (await store.loadAll()).find((r) => r.taskId === taskId)!
    expect(persisted.trace?.map((s) => s.kind).sort()).toEqual(['branch', 'loop', 'round'])
    expect(persisted.traceTruncated).toBeUndefined()
  })

  it('round-trips the trace through FileDelegationStore JSON persistence', async () => {
    dir = await mkdtemp(join(tmpdir(), 'dlg-trace-'))
    const filePath = join(dir, 'state.json')
    const first = await DelegationTaskQueue.restore({
      store: new FileDelegationStore({ filePath }),
    })
    const { taskId } = first.submit<DelegateCodeArgs>({
      profile: 'coder',
      args: codeArgs,
      run: async (ctx) => {
        for (const event of loopEvents()) await ctx.traceEmitter?.emit(event)
        return coderOutput()
      },
    })
    await new Promise((r) => setImmediate(r))
    await first.flush()

    const second = await DelegationTaskQueue.restore({
      store: new FileDelegationStore({ filePath }),
    })
    const status = second.status(taskId, { includeTrace: true })!
    expect(status.status).toBe('completed')
    expect(status.trace?.map((s) => s.kind).sort()).toEqual(['branch', 'loop', 'round'])
    const branch = status.trace!.find((s) => s.kind === 'branch')!
    expect(branch.meta?.['tangle.sandbox.id']).toBe('sbx-1')
  })
})

describe('DelegationTaskQueue trace identity', () => {
  let dir: string | undefined

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('persists the identity through the store and keeps it on restore under a NEW context', async () => {
    dir = await mkdtemp(join(tmpdir(), 'dlg-trace-id-'))
    const filePath = join(dir, 'state.json')
    const first = await DelegationTaskQueue.restore({
      store: new FileDelegationStore({ filePath }),
      traceContext: { traceId: 'trace-original' },
    })
    const { taskId } = first.submit<DelegateCodeArgs>({
      profile: 'coder',
      args: codeArgs,
      run: async () => coderOutput(),
    })
    await new Promise((r) => setImmediate(r))
    await first.flush()

    const second = await DelegationTaskQueue.restore({
      store: new FileDelegationStore({ filePath }),
      traceContext: { traceId: 'trace-after-restart' },
    })
    // restored records keep the identity they were submitted under
    expect(second.status(taskId)?.traceId).toBe('trace-original')
    const { taskId: fresh } = second.submit<DelegateCodeArgs>({
      profile: 'coder',
      args: { ...codeArgs, goal: 'new goal' },
      run: async () => coderOutput(),
    })
    expect(second.status(fresh)?.traceId).toBe('trace-after-restart')
    await new Promise((r) => setImmediate(r))
    await second.flush()
  })
})
