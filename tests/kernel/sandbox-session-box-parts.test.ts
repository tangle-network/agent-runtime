import type { CreateSandboxOptions, SandboxEvent, SandboxInstance } from '@tangle-network/sandbox'
import { describe, expect, it } from 'vitest'
import { createInbox } from '../../src/runtime/supervise/inbox'
import { createSteerableSandboxSession } from '../../src/runtime/supervise/sandbox-session'
import type { SandboxClient } from '../../src/runtime/types'
import { testAgentProfile } from './test-agent-profile'

/** The canonical ToolPart a box publishes for any harness, as its `streamPrompt` frames it. */
const toolFrame = (
  callID: string,
  tool: string,
  status: 'running' | 'completed' | 'failed',
  type = 'part',
): SandboxEvent =>
  ({
    type,
    data: {
      part: {
        id: callID,
        type: 'tool',
        callID,
        tool,
        state: { status, input: { command: 'pwd' }, output: '/home/agent' },
      },
    },
  }) as unknown as SandboxEvent

const resultFrame = (text: string): SandboxEvent =>
  ({
    type: 'result',
    data: { finalText: text, usage: { inputTokens: 12, outputTokens: 4 } },
  }) as unknown as SandboxEvent

function boxClient(frames: ReadonlyArray<SandboxEvent>): SandboxClient {
  return {
    async create(_options?: CreateSandboxOptions): Promise<SandboxInstance> {
      return {
        id: 'box-1',
        async *streamPrompt(): AsyncGenerator<SandboxEvent> {
          for (const frame of frames) yield frame
        },
        async delete() {},
      } as unknown as SandboxInstance
    },
  }
}

describe('a steerable sandbox session reads the tool calls a claude-code box streams', () => {
  it('records one span per canonical tool part under harness claude-code', async () => {
    const session = createSteerableSandboxSession({
      controller: new AbortController(),
      profile: testAgentProfile('worker', { harness: 'claude-code' }),
      harness: 'claude-code',
      sandboxClient: boxClient([
        toolFrame('toolu_01', 'Bash', 'completed'),
        toolFrame('toolu_01', 'Bash', 'completed'),
        toolFrame('toolu_02', 'Read', 'failed'),
        resultFrame('done'),
      ]),
      inbox: createInbox(),
      taskToPrompt: (task) => String(task),
      contentRef: (prefix) => `${prefix}:ref`,
    })
    for await (const _event of session.stream('do the work', new AbortController().signal)) {
    }
    const spans = await session.traceSource().collect()
    expect(spans.map((s) => s.toolName)).toEqual(['Bash', 'Read'])
    expect(spans.map((s) => s.status)).toEqual(['ok', 'error'])
  })

  it('counts a call of the next turn that has the id of a call the last turn ended or left open', async () => {
    const inbox = createInbox()
    const bash = (id: string, status: 'running' | 'completed') =>
      toolFrame(id, 'bash', status, 'message.part.updated')
    const turns = [
      [bash('item_0', 'completed'), bash('item_1', 'running'), resultFrame('cut')],
      [bash('item_0', 'completed'), bash('item_1', 'completed'), resultFrame('done')],
    ]
    const sandboxClient: SandboxClient = {
      create: async () =>
        ({
          id: 'box-1',
          async *streamPrompt(): AsyncGenerator<SandboxEvent> {
            // The steer arrives during the first turn, so a second one follows.
            if (turns.length === 2) inbox.deliver({ steer: 'go on' })
            yield* turns.shift()!
          },
          async delete() {},
        }) as unknown as SandboxInstance,
    }
    const session = createSteerableSandboxSession({
      controller: new AbortController(),
      profile: testAgentProfile('worker', { harness: 'codex' }),
      harness: 'codex',
      sandboxClient,
      inbox,
      taskToPrompt: (task) => String(task),
      contentRef: (prefix) => `${prefix}:ref`,
    })
    for await (const _event of session.stream('do the work', new AbortController().signal)) {
    }
    const { toolCalls } = session.output() as { toolCalls: { id?: string }[] }
    expect(toolCalls.map(({ id }) => id)).toEqual(['item_0', 'item_1', 'item_0', 'item_1'])
    // The call that was left open has no outcome, so it is no span.
    expect(await session.traceSource().collect()).toHaveLength(3)
  })
})
