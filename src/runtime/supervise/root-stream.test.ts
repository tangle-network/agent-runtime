import { appendFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSandboxToolPartState, sandboxProgressEvents } from '../sandbox-executor-output'
import {
  createRootStreamSink,
  ROOT_STREAM_FILE,
  readRootStream,
  readRootStreamReceipt,
} from './root-stream'
import { rootStreamToolSpans } from './run-traces'

describe('root stream sink', () => {
  let dir: string
  let tick = 0
  const now = () => Date.UTC(2026, 8, 15, 0, 0, tick++)

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'root-stream-'))
    tick = 0
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('continues seq and attempt across a second process and drops a torn tail once', async () => {
    const first = createRootStreamSink(dir, now)
    await first.beginAttempt()
    first.append({ kind: 'reasoning_delta', text: 'first process' })
    first.append({ kind: 'text_delta', text: 'still first' })
    expect(await first.close()).toEqual({ ref: expect.stringMatching(/^sha256:/), events: 2 })
    // The process died mid-write: half a record with no newline. It is not a record, and the
    // reader says so before the next process appends anything after it.
    appendFileSync(join(dir, ROOT_STREAM_FILE), '{"seq":99,"at":"torn')
    expect((await readRootStreamReceipt(dir))?.events).toBe(2)
    expect((await readRootStream(dir))?.map((line) => line.seq)).toEqual([1, 2])

    const second = createRootStreamSink(dir, now)
    await second.beginAttempt()
    second.append({ kind: 'text_delta', text: 'second process' })
    // A driver retry inside the same process is the next attempt of the same file.
    await second.beginAttempt()
    second.append({ kind: 'tool_call', toolName: 'note', args: { after: 'retry' } })
    const receipt = await second.close()

    const lines = (await readRootStream(dir)) ?? []
    expect(lines.map((line) => [line.seq, line.attempt])).toEqual([
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 2],
    ])
    expect(lines.map((line) => ('event' in line ? line.event.kind : 'dropped'))).toEqual([
      'reasoning_delta',
      'text_delta',
      'text_delta',
      'tool_call',
    ])
    // The torn bytes are gone, so the file is exactly its committed lines and the receipt is
    // the content address of those bytes.
    const bytes = await readFile(join(dir, ROOT_STREAM_FILE), 'utf8')
    expect(bytes.endsWith('\n')).toBe(true)
    expect(bytes).not.toContain('"seq":99')
    expect(receipt).toEqual(await readRootStreamReceipt(dir))
    expect(receipt?.events).toBe(4)
  })

  it('shows a call that ran across a restart once, and leaves a call that was cut without an outcome', async () => {
    const part = (callID: string, state: object) => ({
      type: 'message.part.updated',
      data: { part: { id: callID, type: 'tool', tool: 'bash', callID, state } },
    })
    const input = { command: 'make' }
    const running = (callID: string) => part(callID, { status: 'running', input })
    /** One process that reads a worker's turn, from its provider's frames to the stream file. */
    const read = async (recovers: boolean, frames: ReturnType<typeof part>[]) => {
      const sink = createRootStreamSink(dir, now, ROOT_STREAM_FILE, { continueAttempts: true })
      await sink.beginAttempt({ recovers })
      const state = createSandboxToolPartState()
      for (const frame of frames)
        for (const event of sandboxProgressEvents(frame, state)) sink.append(event)
      await sink.close()
    }
    // A Sandbox whose sidecar restarts names the running call a second time.
    await read(false, [running('call-1'), running('call-1')])
    const completed = part('call-1', { status: 'completed', input, output: 'built' })
    await read(true, [running('call-1'), completed])
    // The next turn is stopped while its tool runs, so nothing says how that call ended.
    await read(false, [running('call-2')])
    // Codex counts its ids from one in each process: a cut call and a later one share an id.
    await read(false, [running('item_1')])
    const again = part('item_1', { status: 'completed', input, output: 'built again' })
    await read(false, [running('item_1'), again])

    const spans = rootStreamToolSpans((await readRootStream(dir)) ?? [], 'worker')
    expect(spans.map(({ args, result, status }) => [args, result, status])).toEqual([
      [input, 'built', 'ok'],
      [input, undefined, undefined],
      [input, undefined, undefined],
      [input, 'built again', 'ok'],
    ])
  })

  it('keeps the calls of a recovered turn that repeat a call of an earlier turn', async () => {
    const sink = createRootStreamSink(dir, now)
    const call = { kind: 'tool_call', toolName: 'bash', toolCallId: 'item_1', args: {} } as const
    await sink.beginAttempt()
    sink.append(call)
    // The next turn loses its connection before its first call, and is read again from its start.
    await sink.beginAttempt()
    await sink.beginAttempt({ recovers: true })
    sink.append(call)
    expect(await sink.close()).toMatchObject({ events: 2 })
  })

  it('records a line JSON cannot encode as dropped instead of failing the turn', async () => {
    const sink = createRootStreamSink(dir, now)
    await sink.beginAttempt()
    sink.append({ kind: 'tool_result', toolName: 'count', result: { total: 1n } })
    sink.append({ kind: 'text_delta', text: 'after the gap' })
    expect(await sink.close()).toMatchObject({ events: 2 })
    const lines = (await readRootStream(dir)) ?? []
    expect(lines[0]).toMatchObject({
      seq: 1,
      attempt: 1,
      dropped: { kind: 'tool_result', reason: expect.stringMatching(/BigInt/) },
    })
    expect(lines[1]).toMatchObject({ seq: 2, event: { kind: 'text_delta', text: 'after the gap' } })
  })

  it('records subagent sessions the task tool results name, across processes', async () => {
    const first = createRootStreamSink(dir, now)
    await first.beginAttempt()
    first.append({
      kind: 'tool_call',
      toolName: 'task',
      toolCallId: 'prt_1',
      args: { prompt: 'go' },
    })
    first.append({
      kind: 'tool_result',
      toolName: 'task',
      toolCallId: 'prt_1',
      result: '<task id="ses_first" state="completed">\n<task_result>done</task_result>\n</task>',
    })
    expect((await first.close())?.subagentSessionIds).toEqual(['ses_first'])

    const second = createRootStreamSink(dir, now)
    await second.beginAttempt()
    second.append({
      kind: 'tool_result',
      toolName: 'task',
      toolCallId: 'prt_2',
      status: 'error',
      error: { type: 'tool', message: 'task_id: ses_first closed early' },
    })
    second.append({ kind: 'tool_result', toolName: 'other', result: '<task id="ses_no" />' })
    second.append({
      kind: 'tool_result',
      toolName: 'task',
      toolCallId: 'prt_3',
      result: '<task id="ses_second" state="completed">',
    })
    const receipt = await second.close()
    // The whole file, both processes, is re-read; only `task` results count and ids dedupe.
    expect(receipt?.subagentSessionIds).toEqual(['ses_first', 'ses_second'])
    expect(receipt?.events).toBe(5)
  })
})
