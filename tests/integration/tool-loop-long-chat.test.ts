import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it } from 'vitest'
import { streamRouterChatWithTools } from '../../src/runtime/router-client'
import type { ToolSpec } from '../../src/runtime/router-request-body'
import {
  runToolLoop,
  streamToolLoop,
  type ToolLoopEvent,
  type ToolLoopMessage,
} from '../../src/tool-loop'

// A long product chat against a loopback OpenAI-compatible server that, like a provider, refuses a
// request past its context window and rejects tool history whose calls and results do not pair.

const readFile: ToolSpec = {
  type: 'function',
  function: { name: 'read_file', parameters: { type: 'object' } },
}
const systemPrompt = 'You audit leases.'
const priorMessages: ToolLoopMessage[] = [
  { role: 'user', content: 'Never quote a rent figure without its clause number.' },
  { role: 'assistant', content: 'Understood.' },
]
const userMessage = 'Audit every file and name the one that breaks the rent cap.'
const fileText = (path: string, chars: number) => `${path}: ${'lease clause '.repeat(chars / 13)}`

/** Whether every tool call is answered by the tool messages right after it, and no other exists. */
function pairsToolHistory(messages: ToolLoopMessage[]): boolean {
  let open: string[] = []
  for (const message of messages) {
    if (message.role === 'tool') {
      if (open.shift() !== message.tool_call_id) return false
    } else {
      if (open.length > 0) return false
      open = message.tool_calls?.map((call) => call.id) ?? []
    }
  }
  return open.length === 0
}

/** A model that reads `files` files, one per turn, then answers, behind a `windowChars` limit. */
async function chat(loop: 'runToolLoop' | 'streamToolLoop', files: number, windowChars: number) {
  const requests: Array<{ messages: ToolLoopMessage[]; refused: boolean }> = []
  let served = 0
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages } = JSON.parse(body) as { messages: ToolLoopMessage[] }
    const refused = JSON.stringify(messages).length > windowChars
    requests.push({ messages, refused })
    if (refused || !pairsToolHistory(messages)) {
      const error = refused
        ? { code: 'context_length_exceeded', message: 'maximum context length is exceeded' }
        : { code: 'invalid_request_error', message: 'tool_calls must be followed by tool messages' }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error }))
      return
    }
    served++
    const call = {
      index: 0,
      id: `call_${served}`,
      type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: `lease-${served}.txt` }) },
    }
    const done = served > files
    const delta = done ? { content: 'lease-12.txt breaks clause 4.' } : { tool_calls: [call] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const chunk of [
      { choices: [{ index: 0, delta }] },
      { choices: [{ index: 0, delta: {}, finish_reason: done ? 'stop' : 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ]) {
      res.write(`data: ${JSON.stringify({ model: 'loopback', ...chunk })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const cfg = { routerBaseUrl: `http://127.0.0.1:${port}/v1`, routerKey: 'k', model: 'loopback' }
  const options = {
    systemPrompt,
    priorMessages,
    userMessage,
    isExecutableTool: (name: string) => name === 'read_file',
    executeToolCall: async (call: { args: Record<string, unknown> }) => ({
      ok: true as const,
      result: fileText(String(call.args.path), 3_900),
    }),
    async *streamTurn(messages: ToolLoopMessage[]): AsyncIterable<ToolLoopEvent> {
      const turn = await streamRouterChatWithTools(cfg, messages, [readFile])
      if (turn.content) yield { type: 'text', text: turn.content }
      for (const call of turn.toolCalls) {
        const args = JSON.parse(call.arguments)
        yield { type: 'tool_call', call: { toolCallId: call.id, toolName: call.name, args } }
      }
    },
  }
  let text = ''
  try {
    if (loop === 'runToolLoop') text = (await runToolLoop(options)).finalText
    else {
      for await (const step of streamToolLoop<ToolLoopEvent>({
        ...options,
        extractText: (event) => (event.type === 'text' ? event.text : ''),
        extractToolCall: (event) => (event.type === 'tool_call' ? event.call : null),
      })) {
        if (step.kind === 'event' && step.event.type === 'text') text += step.event.text
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return { text, requests }
}

/** The exchange that read file `n`, exactly as the loop records it. */
const exchange = (n: number): ToolLoopMessage[] => [
  {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: `call_${n}`,
        type: 'function',
        function: { name: 'read_file', arguments: `{"path":"lease-${n}.txt"}` },
      },
    ],
  },
  {
    role: 'tool',
    tool_call_id: `call_${n}`,
    content: `- read_file → ok: ${JSON.stringify(fileText(`lease-${n}.txt`, 3_900))}`,
  },
]
const opening: ToolLoopMessage[] = [
  { role: 'system', content: systemPrompt },
  ...priorMessages,
  { role: 'user', content: userMessage },
]

for (const loop of ['runToolLoop', 'streamToolLoop'] as const) {
  it(`${loop} finishes a chat longer than the context window, shortening only when refused`, async () => {
    const files = 12
    const { text, requests } = await chat(loop, files, 24_000)
    expect(text).toBe('lease-12.txt breaks clause 4.')

    const refusals = requests.filter((request) => request.refused).length
    const sizes = requests.map((r) => `${r.messages.length}${r.refused ? ' refused' : ''}`)
    console.log(`${loop}: ${requests.length} requests, ${refusals} refused; messages ${sizes}`)
    expect(refusals).toBeGreaterThan(1)

    let done = 0
    for (const [index, { messages, refused }] of requests.entries()) {
      // The first instruction, this turn's request, and the latest call with its result survive.
      expect(messages.slice(0, 2)).toEqual(opening.slice(0, 2))
      expect(messages).toContainEqual(opening.at(-1))
      if (done > 0) expect(messages.slice(-2)).toEqual(exchange(done))
      // Nothing is removed except straight after a refusal.
      const previous = requests[index - 1]
      if (previous && !previous.refused) {
        expect(messages.slice(0, previous.messages.length)).toEqual(previous.messages)
      }
      if (!refused) done++
    }
  })

  it(`${loop} sends a short chat's full history, word for word`, async () => {
    const { requests } = await chat(loop, 3, 24_000)
    expect(requests).toEqual(
      [0, 1, 2, 3].map((ran) => ({
        refused: false,
        messages: [...opening, ...[1, 2, 3].slice(0, ran).flatMap(exchange)],
      })),
    )
  })
}
