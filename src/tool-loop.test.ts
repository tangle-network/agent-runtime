import { describe, expect, it, vi } from 'vitest'
import {
  runToolLoop,
  type StreamToolLoopYield,
  streamToolLoop,
  type ToolCallExecutor,
  type ToolLoopCall,
  type ToolLoopEvent,
  type ToolLoopMessage,
} from './tool-loop'

const isExec = (n: string) => n === 'submit_proposal' || n === 'schedule_followup'

describe('runToolLoop', () => {
  it('derives a stable tool_call_id from the tool name when the model omits one', async () => {
    const seen: ToolLoopMessage[][] = []
    const streamTurn = async function* (messages: ToolLoopMessage[]) {
      seen.push(messages)
      if (!messages.some((m) => m.role === 'tool')) {
        yield {
          type: 'tool_call',
          call: { toolName: 'submit_proposal', args: { title: 'A' } },
        } as ToolLoopEvent
        return
      }
      yield { type: 'text', text: 'ok' } as ToolLoopEvent
    }

    await runToolLoop({
      systemPrompt: 's',
      userMessage: 'u',
      streamTurn,
      executeToolCall: async () => ({ ok: true, result: {} }),
      isExecutableTool: isExec,
    })

    const second = seen[1] ?? []
    const assistant = second.find((m) => m.role === 'assistant' && m.tool_calls)
    const tool = second.find((m) => m.role === 'tool')
    // A tool-only turn carries null content and a name-derived id matching its result.
    expect(assistant?.content).toBeNull()
    expect(assistant?.tool_calls?.[0]?.id).toBe('call_submit_proposal')
    expect(tool?.tool_call_id).toBe('call_submit_proposal')
  })

  it('ignores non-executable tool calls', async () => {
    const stream = async function* () {
      yield { type: 'text', text: 'done' } as ToolLoopEvent
      yield { type: 'tool_call', call: { toolName: 'render_widget', args: {} } } as ToolLoopEvent
    }
    let executed = 0
    const r = await runToolLoop({
      systemPrompt: 's',
      userMessage: 'u',
      streamTurn: () => stream(),
      executeToolCall: async () => {
        executed++
        return { ok: true, result: {} }
      },
      isExecutableTool: isExec,
    })
    expect(executed).toBe(0)
    expect(r.turns).toBe(1)
  })

  it('stops with backstop stopReason when the model never stops', async () => {
    // Each turn emits a DIFFERENT args object so stuck-loop never fires; only
    // the backstop cap is hit.
    let seq = 0
    const streamTurn = async function* () {
      yield {
        type: 'tool_call',
        call: { toolName: 'schedule_followup', args: { seq: seq++ } },
      } as ToolLoopEvent
    }
    const r = await runToolLoop({
      systemPrompt: 's',
      userMessage: 'u',
      maxToolTurns: 3,
      streamTurn,
      executeToolCall: async () => ({ ok: true, result: {} }),
      isExecutableTool: isExec,
    })
    expect(r.stopReason).toBe('backstop')
    expect(r.cappedOut).toBe(true)
    expect(r.toolResults.length).toBe(3)
  })

  it('turns an executor throw into a failed outcome', async () => {
    const streamTurn = async function* (messages: ToolLoopMessage[]) {
      if (!messages.some((m) => m.role === 'tool')) {
        yield {
          type: 'tool_call',
          call: { toolName: 'submit_proposal', args: {} },
        } as ToolLoopEvent
        return
      }
      yield { type: 'text', text: 'noted' } as ToolLoopEvent
    }
    const r = await runToolLoop({
      systemPrompt: 's',
      userMessage: 'u',
      streamTurn,
      executeToolCall: async () => {
        throw new Error('db down')
      },
      isExecutableTool: isExec,
    })
    expect(r.toolResults[0]?.outcome).toEqual({
      ok: false,
      code: 'executor_error',
      message: 'db down',
    })
  })

  it('isolates general hook failures from the tool loop', async () => {
    const hookErrors: string[] = []
    const streamTurn = async function* () {
      yield { type: 'text', text: 'done' } as ToolLoopEvent
    }

    const r = await runToolLoop({
      systemPrompt: 's',
      userMessage: 'u',
      streamTurn,
      executeToolCall: async () => ({ ok: true, result: {} }),
      isExecutableTool: isExec,
      hooks: {
        onEvent: () => {
          throw new Error('event hook down')
        },
        onHookError: (error, context) => {
          hookErrors.push(`${context.hook}:${error.message}`)
        },
      },
    })

    expect(r.finalText).toBe('done')
    expect(hookErrors).toContain('onEvent:event hook down')
  })
})

type Raw =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; toolName: string; toolCallId?: string; args: Record<string, unknown> }

describe('streamToolLoop', () => {
  const seams = {
    extractText: (e: Raw) => (e.type === 'text_delta' ? e.text : ''),
    extractToolCall: (e: Raw): ToolLoopCall | null =>
      e.type === 'tool_call'
        ? { toolName: e.toolName, toolCallId: e.toolCallId, args: e.args }
        : null,
    isExecutableTool: (n: string) => n === 'submit_proposal',
  }

  it('echoes the provider fields a model attached to a call on its tool_calls entry', async () => {
    // Gemini 3 answers HTTP 400 when the next request drops a call's thought_signature.
    const extraContent = { google: { thought_signature: 'sig-abc' } }
    const seen: ToolLoopMessage[][] = []
    const streamTurn = async function* (messages: ToolLoopMessage[]): AsyncIterable<Raw> {
      seen.push(messages)
      if (!messages.some((m) => m.role === 'tool')) {
        yield { type: 'tool_call', toolName: 'submit_proposal', toolCallId: 'p1', args: { a: 1 } }
        return
      }
      yield { type: 'text_delta', text: 'Done.' }
    }
    for await (const _ of streamToolLoop<Raw>({
      systemPrompt: 's',
      userMessage: 'u',
      streamTurn,
      ...seams,
      extractToolCall: (e: Raw): ToolLoopCall | null =>
        e.type === 'tool_call'
          ? {
              toolName: e.toolName,
              toolCallId: e.toolCallId,
              args: e.args,
              providerFields: { extra_content: extraContent },
            }
          : null,
      executeToolCall: async () => ({ ok: true, result: {} }),
    })) {
      // drain
    }
    const assistant = seen[1]?.find((m) => m.role === 'assistant' && m.tool_calls)
    expect(assistant?.tool_calls).toEqual([
      {
        extra_content: extraContent,
        id: 'p1',
        type: 'function',
        function: { name: 'submit_proposal', arguments: '{"a":1}' },
      },
    ])
  })

  it('checkpoints the answered history at the deadline, and continues from it without a new user message', async () => {
    let now = 1_000
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const seen: ToolLoopMessage[][] = []
      const first = async function* (messages: ToolLoopMessage[]): AsyncIterable<Raw> {
        seen.push(messages)
        yield {
          type: 'tool_call',
          toolName: 'submit_proposal',
          args: { step: 1 },
          toolCallId: 'c1',
        }
      }
      const ys: StreamToolLoopYield<Raw>[] = []
      for await (const item of streamToolLoop<Raw>({
        systemPrompt: 's',
        userMessage: 'u',
        deadlineMs: 2_000,
        streamTurn: first,
        ...seams,
        executeToolCall: async () => {
          now = 3_000
          return { ok: true, result: { done: 1 } }
        },
      }))
        ys.push(item)
      const capped = ys.find((y) => y.kind === 'capped')
      expect(capped).toMatchObject({ stopReason: 'deadline', pending: 0 })
      const checkpoint = capped?.kind === 'capped' ? (capped.messages ?? []) : []
      expect(checkpoint.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
      expect(checkpoint[2]).toMatchObject({ tool_call_id: 'c1' })

      const resumed: ToolLoopMessage[][] = []
      const second = async function* (messages: ToolLoopMessage[]): AsyncIterable<Raw> {
        resumed.push(messages)
        yield { type: 'text_delta', text: 'finished' }
      }
      for await (const _ of streamToolLoop<Raw>({
        systemPrompt: 's',
        priorMessages: checkpoint,
        deadlineMs: 10_000,
        streamTurn: second,
        ...seams,
        executeToolCall: async () => ({ ok: true, result: {} }),
      })) {
        /* drain */
      }
      expect(resumed[0]!.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    } finally {
      clock.mockRestore()
    }
  })
})

describe('tool progress', () => {
  type Raw = { t: 'text'; text: string } | { t: 'call'; call: ToolLoopCall }
  const progressSeams = {
    extractText: (e: Raw) => (e.t === 'text' ? e.text : ''),
    extractToolCall: (e: Raw) => (e.t === 'call' ? e.call : null),
    isExecutableTool: (n: string) => n === 'build',
  }
  const progressTurn = async function* (messages: ToolLoopMessage[]): AsyncGenerator<Raw> {
    if (!messages.some((m) => m.role === 'tool')) {
      yield { t: 'call', call: { toolName: 'build', toolCallId: 'b1', args: {} } }
    } else {
      yield { t: 'text', text: 'built' }
    }
  }
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1))
  const reportingExecutor: ToolCallExecutor = async (_call, { progress }) => {
    // A burst of two before the first await, then one more later: order holds either way.
    progress({ message: 'resolving', progress: 1, total: 3 })
    progress({ message: 'compiling', progress: 2, total: 3 })
    await tick()
    progress({ message: 'linking', progress: 3, total: 3 })
    return { ok: true, result: { artifact: 'app' } }
  }

  it('yields each progress update in order, while the call runs, before its tool_result', async () => {
    const ys: StreamToolLoopYield<Raw>[] = []
    for await (const item of streamToolLoop<Raw>({
      systemPrompt: 's',
      userMessage: 'u',
      streamTurn: progressTurn,
      ...progressSeams,
      executeToolCall: reportingExecutor,
    }))
      ys.push(item)

    expect(ys.map((y) => y.kind)).toEqual([
      'event',
      'tool_progress',
      'tool_progress',
      'tool_progress',
      'tool_result',
      'event',
    ])
    expect(ys.filter((y) => y.kind === 'tool_progress')).toEqual(
      ['resolving', 'compiling', 'linking'].map((message, i) => ({
        kind: 'tool_progress',
        toolName: 'build',
        toolCallId: 'b1',
        update: { message, progress: i + 1, total: 3 },
      })),
    )
  })

  it('delivers an update while the call is still running, not after it settles', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const loop = streamToolLoop<Raw>({
      systemPrompt: 's',
      userMessage: 'u',
      streamTurn: progressTurn,
      ...progressSeams,
      executeToolCall: async (_call, { progress }) => {
        await tick()
        progress({ message: 'waiting on the box' })
        await gate
        return { ok: true, result: null }
      },
    })
    expect((await loop.next()).value).toMatchObject({ kind: 'event' })
    // The tool has not returned (the gate is shut), yet its update is already out.
    expect((await loop.next()).value).toMatchObject({
      kind: 'tool_progress',
      update: { message: 'waiting on the box' },
    })
    release()
    expect((await loop.next()).value).toMatchObject({ kind: 'tool_result' })
  })
})
