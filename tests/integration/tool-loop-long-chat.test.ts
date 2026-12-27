import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it, onTestFinished, vi } from 'vitest'
import { streamRouterChatWithTools } from '../../src/runtime/router-client'
import type { ToolSpec } from '../../src/runtime/router-request-body'
import {
  type HistoryShortened,
  runToolLoop,
  streamToolLoop,
  type ToolLoopEvent,
  type ToolLoopMessage,
} from '../../src/tool-loop'

// A long product chat against a loopback OpenAI-compatible server that, like a provider, refuses a
// request past its context window and rejects tool history whose calls and results do not pair.
// It refuses in Tangle Router's words, not the provider's.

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

/**
 * What Tangle Router's `classifyUpstreamError` (tangle-router `lib/upstream-error-triage.ts` at
 * 611fb162) and `finalizeFailoverResponse` return for each provider's context-window refusal: a 400
 * whose code is always `invalid_request`, so the provider's message is the only signal left.
 */
const routerReplies: Record<string, string> = {
  'OpenAI chat':
    "This model's maximum context length is 128000 tokens. However, your messages resulted in 137564 tokens. Please reduce the length of the messages.",
  'OpenAI responses':
    'Your input exceeds the context window of this model. Please adjust your input and try again.',
  Anthropic: 'prompt is too long: 213462 tokens > 200000 maximum',
  Gemini: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).',
  xAI: "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
  Moonshot: 'Invalid request: Your request exceeded model token limit: 262144 (requested: 281000)',
  Groq: 'Please reduce the length of the messages or completion.',
  Mistral:
    '{"object":"error","message":"Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length","type":"invalid_request_error","code":3051}',
  Together: "The input (140000 tokens) is longer than the model's context length (131072 tokens).",
}
const refusedBy = (message: string) => ({
  status: 400,
  error: { message, type: 'invalid_request_error', code: 'invalid_request', generationId: 'gen_1' },
})
/** The Router's reply when it hides the reason, as it does today for Z.ai's code 1261. */
const hiddenRefusal = {
  status: 503,
  error: {
    message:
      'Inference temporarily unavailable. Our team has been notified — please retry shortly.',
    type: 'server_error',
    code: 'upstream_unavailable',
    generationId: 'gen_1',
  },
}

/** A model that reads `files` files, one per turn, then answers, behind a `windowChars` limit. */
async function serveModel(
  files: number,
  windowChars: number,
  refusal: { status: number; error: object } = refusedBy(routerReplies['OpenAI chat']!),
) {
  const requests: Array<{ messages: ToolLoopMessage[]; refused: boolean }> = []
  let served = 0
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { messages } = JSON.parse(body) as { messages: ToolLoopMessage[] }
    const refused = JSON.stringify(messages).length > windowChars
    requests.push({ messages, refused })
    if (refused || !pairsToolHistory(messages)) {
      const reply = refused ? refusal : refusedBy('tool_calls must be followed by tool messages')
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: reply.error }))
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
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const { port } = server.address() as AddressInfo
  const cfg = {
    routerBaseUrl: `http://127.0.0.1:${port}/v1`,
    routerKey: 'k',
    model: 'loopback',
    retry: { maxAttempts: 1 },
  }
  const options = {
    systemPrompt,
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
  return { options, requests }
}

type StreamOptions = Partial<Parameters<typeof streamToolLoop<ToolLoopEvent>>[0]> &
  Awaited<ReturnType<typeof serveModel>>['options']

/** Drain the streaming loop as a product does: text, shortenings, and the deadline checkpoint. */
async function drain(options: StreamOptions) {
  let text = ''
  const historyShortened: HistoryShortened[] = []
  let checkpoint: ToolLoopMessage[] | undefined
  for await (const step of streamToolLoop<ToolLoopEvent>({
    ...options,
    extractText: (event) => (event.type === 'text' ? event.text : ''),
    extractToolCall: (event) => (event.type === 'tool_call' ? event.call : null),
  })) {
    if (step.kind === 'capped') checkpoint = step.messages
    if (step.kind !== 'event') continue
    if (step.event.type === 'text') text += step.event.text
    historyShortened.push(...(step.historyShortened ?? []))
  }
  return { text, historyShortened, checkpoint }
}

async function chat(loop: 'runToolLoop' | 'streamToolLoop', files: number, windowChars: number) {
  const { options, requests } = await serveModel(files, windowChars)
  const asked = { ...options, priorMessages, userMessage }
  if (loop === 'streamToolLoop') return { ...(await drain(asked)), requests }
  const { finalText: text, historyShortened } = await runToolLoop(asked)
  return { text, historyShortened, requests }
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
    const { text, requests, historyShortened } = await chat(loop, files, 24_000)
    expect(text).toBe('lease-12.txt breaks clause 4.')

    const refusals = requests.filter((request) => request.refused).length
    const sizes = requests.map((r) => `${r.messages.length}${r.refused ? ' refused' : ''}`)
    console.log(`${loop}: ${requests.length} requests, ${refusals} refused; messages ${sizes}`)
    expect(refusals).toBeGreaterThan(1)

    let done = 0
    const refusedTurns: HistoryShortened[] = []
    for (const [index, { messages, refused }] of requests.entries()) {
      // The first instruction, this turn's request, and the latest call with its result survive.
      expect(messages.slice(0, 2)).toEqual(opening.slice(0, 2))
      expect(messages.filter((message) => message.role === 'user').at(-1)).toEqual(opening.at(-1))
      if (done > 0) expect(messages.slice(-2)).toEqual(exchange(done))
      // Nothing is removed except straight after a refusal.
      const previous = requests[index - 1]
      if (previous && !previous.refused) {
        expect(messages.slice(0, previous.messages.length)).toEqual(previous.messages)
      }
      if (refused) {
        refusedTurns.push({
          turn: done + 1,
          messagesBefore: messages.length,
          messagesAfter: requests[index + 1]!.messages.length,
        })
      } else done++
    }
    // The caller is told of each shortening, and of nothing else.
    expect(historyShortened).toEqual(refusedTurns)
  })

  it(`${loop} sends a short chat's full history, word for word`, async () => {
    const { requests, historyShortened } = await chat(loop, 3, 24_000)
    expect(requests).toEqual(
      [0, 1, 2, 3].map((ran) => ({
        refused: false,
        messages: [...opening, ...[1, 2, 3].slice(0, ran).flatMap(exchange)],
      })),
    )
    expect(historyShortened ?? []).toEqual([])
  })
}

for (const [provider, message] of Object.entries(routerReplies)) {
  it(`recognizes the Router's reply to a refusal by ${provider}`, async () => {
    const { options, requests } = await serveModel(4, 12_000, refusedBy(message))
    const { finalText } = await runToolLoop({ ...options, userMessage })
    expect(finalText).toBe('lease-12.txt breaks clause 4.')
    expect(requests.some((request) => request.refused)).toBe(true)
  })
}

it('does not shorten a chat when the Router hides why the provider refused it', async () => {
  const { options, requests } = await serveModel(4, 12_000, hiddenRefusal)
  await expect(runToolLoop({ ...options, userMessage })).rejects.toThrow('router 503')
  expect(requests.filter((request) => request.refused)).toHaveLength(1)
})

it("a checkpoint saved after a shortening still ends with the person's own message", async () => {
  const { options, requests } = await serveModel(12, 24_000)
  // Only the clock is faked: the deadline passes while the ninth file is read.
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => void vi.useRealTimers())
  const executeToolCall: typeof options.executeToolCall = async (call) => {
    if (call.args.path === 'lease-9.txt') vi.setSystemTime(Date.now() + 7_200_000)
    return options.executeToolCall(call)
  }
  const deadlineMs = Date.now() + 3_600_000
  const cut = await drain({ ...options, executeToolCall, userMessage, deadlineMs })
  expect(cut.historyShortened.length).toBeGreaterThan(0)

  // agent-app's `runRouterTurn` stores the checkpoint, and reads the last user message of
  // `continueFrom.messages` back as the current one.
  const saved = JSON.parse(JSON.stringify(cut.checkpoint)) as ToolLoopMessage[]
  const lastUser = saved.filter((message) => message.role === 'user').at(-1)?.content
  expect(lastUser).toBe(userMessage)

  const before = requests.length
  const { text } = await drain({ ...options, priorMessages: saved })
  expect(text).toBe('lease-12.txt breaks clause 4.')
  for (const { messages } of requests.slice(before)) {
    const users = messages.filter((message) => message.role === 'user')
    expect(users.at(-1)?.content).toBe(userMessage)
    // One note stands in for everything dropped, however many times the chat was shortened.
    expect(users).toHaveLength(2)
  }
})
