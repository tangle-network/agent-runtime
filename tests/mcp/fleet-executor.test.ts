import type { CreateSandboxOptions, SandboxEvent, SandboxInstance } from '@tangle-network/sandbox'
import { describe, expect, it } from 'vitest'
import { createFleetWorkspaceExecutor, type FleetHandle } from '../../src/mcp/executor'
import {
  type AgentRunSpec,
  type LoopTraceEvent,
  type OutputAdapter,
  runAgentRounds,
} from '../../src/runtime'
import { testAgentProfile } from '../kernel/test-agent-profile'

const profile = testAgentProfile('stub')

interface SimpleTask {
  goal: string
}

interface SimpleOutput {
  prompt: string
  machineId?: string
}

function adapter(): OutputAdapter<SimpleOutput> {
  return {
    parse(events) {
      const last = events.at(-1)
      const data = (last?.data ?? {}) as { prompt?: string; machineId?: string }
      return { prompt: data.prompt ?? '', machineId: data.machineId }
    },
  }
}

function spec(name = 'agent'): AgentRunSpec<SimpleTask> {
  return {
    profile,
    name,
    taskToPrompt: (task) => task.goal,
  }
}

interface StubFleet extends FleetHandle {
  prompts: Array<{ machineId: string; message: string }>
  selections: string[]
}

function stubFleet(machineIds: string[], opts?: { failOnSandbox?: boolean }): StubFleet {
  const prompts: Array<{ machineId: string; message: string }> = []
  const selections: string[] = []
  const ids: ReadonlyArray<string> = [...machineIds]
  const handle: StubFleet = {
    fleetId: 'fl_test',
    ids,
    prompts,
    selections,
    async sandbox(machineId: string): Promise<SandboxInstance> {
      if (opts?.failOnSandbox) throw new Error('sandbox-resolution-failed')
      selections.push(machineId)
      const sandboxId = `box_${machineId}`
      const events: SandboxEvent[] = [
        { type: 'message.completed', data: { prompt: '', machineId, sandboxId } },
      ]
      return {
        id: sandboxId,
        async *streamPrompt(message: string) {
          prompts.push({ machineId, message })
          for (const e of events) {
            yield {
              ...e,
              data: { ...(e.data as Record<string, unknown>), prompt: message },
            }
          }
        },
      } as unknown as SandboxInstance
    },
  }
  return handle
}

describe('createFleetWorkspaceExecutor', () => {
  it('round-robins machine selection across iterations', async () => {
    const fleet = stubFleet(['coordinator', 'worker-1', 'worker-2'])
    const executor = createFleetWorkspaceExecutor({
      fleet,
      excludeMachineIds: ['coordinator'],
    })
    const events: LoopTraceEvent[] = []

    await runAgentRounds<SimpleTask, SimpleOutput, 'pick-winner' | 'fail'>({
      driver: {
        name: 'fanout-3',
        async plan(t, history) {
          return history.length === 0 ? [t, t, t] : []
        },
        decide(h) {
          return h.length > 0 ? 'pick-winner' : 'fail'
        },
      },
      agentRun: spec(),
      output: adapter(),
      task: { goal: 'land a diff' },
      maxIterations: 3,
      maxConcurrency: 1, // serial so round-robin order is deterministic
      ctx: {
        sandboxClient: executor.client,
        traceEmitter: {
          emit(e) {
            events.push(e)
          },
        },
      },
    })

    expect(fleet.selections).toEqual(['worker-1', 'worker-2', 'worker-1'])
    expect(fleet.prompts).toHaveLength(3)
    expect(fleet.prompts[0]?.machineId).toBe('worker-1')

    const dispatches = events.filter((e) => e.kind === 'loop.iteration.dispatch')
    expect(dispatches).toHaveLength(3)
    for (const d of dispatches) {
      expect(d.payload).toMatchObject({ placement: 'fleet', fleetId: 'fl_test' })
    }
    const machineSeq = dispatches.map((d) => (d.payload as { machineId?: string }).machineId)
    expect(machineSeq).toEqual(['worker-1', 'worker-2', 'worker-1'])
  })

  it('fails loud when every machine is excluded', async () => {
    const fleet = stubFleet(['coordinator'])
    const executor = createFleetWorkspaceExecutor({
      fleet,
      excludeMachineIds: ['coordinator'],
    })

    await expect(executor.client.create({} as CreateSandboxOptions)).rejects.toThrow(
      /no eligible worker machines/,
    )
  })
})
