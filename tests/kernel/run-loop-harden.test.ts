import type { SandboxEvent, SandboxInstance } from '@tangle-network/sandbox'
import { describe, expect, it } from 'vitest'
import {
  type AgentRunSpec,
  type LoopTraceEmitter,
  type LoopTraceEvent,
  type OutputAdapter,
  runAgentRounds,
} from '../../src/runtime'
import { type ScriptedMove, type ScriptedPlanner, scriptedDriver } from './refine-driver'

interface Task {
  goal: string
}
interface Out {
  ok: boolean
}

const output: OutputAdapter<Out> = {
  parse(events) {
    const last = events.at(-1)
    return { ok: Boolean((last?.data as { ok?: boolean } | undefined)?.ok) }
  },
}

function spec(name: string, taskToPrompt = (t: Task) => JSON.stringify(t)): AgentRunSpec<Task> {
  return {
    profile: {
      name,
      harness: 'opencode',
      model: { provider: 'offline', default: 'offline-test-model' },
    },
    name,
    taskToPrompt,
  }
}

describe('runAgentRounds — abort short-circuits before launching a fresh batch', () => {
  it('an abort during plan() prevents the next round of workers from dispatching', async () => {
    const ctrl = new AbortController()
    let created = 0
    const client = {
      async create(): Promise<SandboxInstance> {
        created += 1
        return {
          async *streamPrompt() {
            yield { type: 'result', data: { ok: true } } satisfies SandboxEvent
          },
          async delete() {},
        } as unknown as SandboxInstance
      },
    }
    // The planner aborts the loop during its own (async) plan() call. The kernel
    // must observe the abort right after plan() returns and NOT reserve+dispatch.
    const planner: ScriptedPlanner<Task, Out> = async () => {
      ctrl.abort()
      return { kind: 'refine', task: { goal: 'x' } }
    }
    await expect(
      runAgentRounds({
        driver: scriptedDriver<Task, Out>({ planner }),
        agentRun: spec('w'),
        output,
        task: { goal: 'x' },
        ctx: { sandboxClient: client, signal: ctrl.signal },
      }),
    ).rejects.toThrow(/aborted/)
    expect(created).toBe(0)
  })
})

// A box whose stream aborts the loop and then throws an AbortError on its first
// pull — exercises the kernel's catch -> rethrow-on-abort fail-loud path.
function abortingBox(ctrl: AbortController): SandboxInstance {
  return {
    async *streamPrompt() {
      ctrl.abort()
      const err = new Error('aborted')
      err.name = 'AbortError'
      yield await Promise.reject(err)
    },
    async delete() {},
  } as unknown as SandboxInstance
}

describe('runAgentRounds — fail-loud on abort mid-iteration (no soft-failure masking)', () => {
  it('an AbortError thrown during streamPrompt rejects the loop, not a recorded empty iteration', async () => {
    const ctrl = new AbortController()
    const client = { create: async () => abortingBox(ctrl) }
    const planner: ScriptedPlanner<Task, Out> = () => ({ kind: 'refine', task: { goal: 'x' } })
    await expect(
      runAgentRounds({
        driver: scriptedDriver<Task, Out>({ planner }),
        agentRun: spec('w'),
        output,
        task: { goal: 'x' },
        ctx: { sandboxClient: client, signal: ctrl.signal },
      }),
    ).rejects.toThrow(/aborted/)
  })
})

describe('runAgentRounds — cost of a failed iteration', () => {
  it('is unknown once the prompt was sent, and nothing when no box started', async () => {
    const moves: ScriptedMove<Task>[] = [
      { kind: 'refine', task: { goal: 'no box' } },
      { kind: 'refine', task: { goal: 'silent' } },
      { kind: 'stop' },
    ]
    let round = 0
    let created = 0
    const client = {
      async create(): Promise<SandboxInstance> {
        created += 1
        if (created === 1) throw new Error('no box')
        return {
          async *streamPrompt() {
            yield await Promise.reject(new Error('connection lost'))
          },
          async delete() {},
        } as unknown as SandboxInstance
      },
    }
    const result = await runAgentRounds({
      driver: scriptedDriver<Task, Out>({ planner: () => moves[round++]! }),
      agentRun: spec('w'),
      output,
      task: { goal: 'g' },
      ctx: { sandboxClient: client },
    })
    expect(
      result.iterations.map((iteration) => [iteration.error?.message, iteration.costUsdKnown]),
    ).toEqual([
      [expect.stringContaining('no box'), undefined],
      ['connection lost', false],
    ])
    expect(result).toMatchObject({ costUsdKnown: false, tokenUsage: { tokensKnown: false } })
  })
})

describe('runAgentRounds — teardown observability + parallelism', () => {
  it('emits loop.teardown.failed when a kept-alive worker box delete throws', async () => {
    const moves: ScriptedMove<Task>[] = [{ kind: 'refine', task: { goal: 'g' } }, { kind: 'stop' }]
    let round = 0
    const planner: ScriptedPlanner<Task, Out> = () => moves[round++]!
    const client = {
      async create(): Promise<SandboxInstance> {
        return {
          id: 'box-1',
          async *streamPrompt() {
            yield { type: 'result', data: { ok: true } } satisfies SandboxEvent
          },
          async delete() {
            throw new Error('auth expired')
          },
        } as unknown as SandboxInstance
      },
    }
    const events: LoopTraceEvent[] = []
    const traceEmitter: LoopTraceEmitter = { emit: (e) => void events.push(e) }
    // onWorkerBox keeps the box alive across plan(); teardown runs at loop end,
    // and the throwing delete must surface as a loop.teardown.failed span.
    await runAgentRounds({
      driver: scriptedDriver<Task, Out>({ planner }),
      agentRun: spec('w'),
      output,
      task: { goal: 'g' },
      ctx: { sandboxClient: client, traceEmitter },
      onWorkerBox: () => {},
    })
    const failed = events.filter((e) => e.kind === 'loop.teardown.failed')
    expect(failed).toHaveLength(1)
    if (failed[0]?.kind === 'loop.teardown.failed') {
      expect(failed[0].payload.sandboxId).toBe('box-1')
      expect(failed[0].payload.reason).toBe('delete threw')
    }
  })

  it('tears down all kept-alive boxes even when one delete throws', async () => {
    const deleted: string[] = []
    let n = 0
    const moves: ScriptedMove<Task>[] = [
      {
        kind: 'fanout',
        tasks: [{ goal: 'a' }, { goal: 'b' }, { goal: 'c' }],
      },
      { kind: 'stop' },
    ]
    let round = 0
    const planner: ScriptedPlanner<Task, Out> = () => moves[round++]!
    const client = {
      async create(): Promise<SandboxInstance> {
        const id = `box-${n++}`
        return {
          id,
          async *streamPrompt() {
            yield { type: 'result', data: { ok: true } } satisfies SandboxEvent
          },
          async delete() {
            if (id === 'box-1') throw new Error('flaky delete')
            deleted.push(id)
          },
        } as unknown as SandboxInstance
      },
    }
    await runAgentRounds({
      driver: scriptedDriver<Task, Out>({ planner, maxFanout: 3 }),
      agentRuns: [spec('a'), spec('b'), spec('c')],
      output,
      task: { goal: 'a' },
      ctx: { sandboxClient: client },
      onWorkerBox: () => {},
    })
    // box-1's delete threw but the other two were still deleted (parallel, allSettled).
    expect(deleted.sort()).toEqual(['box-0', 'box-2'])
  })
})
