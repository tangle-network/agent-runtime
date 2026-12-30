import { createServer } from 'node:http'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished } from 'vitest'
import {
  type AgenticSurface,
  board,
  defineStrategy,
  relay,
  runAgentic,
  type Strategy,
  type StrategyShotResult,
} from '../../src/runtime'

const model = 'strategy-protocol-model'
const profile = {
  name: 'line-writer',
  harness: 'cli-base',
  model: {
    provider: 'tangle-router',
    default: model,
    metadata: { stream: false, maxTurns: 3 },
  },
  tools: { append_line: true },
  prompt: { systemPrompt: 'Append one line, then reply DONE.' },
} as AgentProfile

interface Message {
  role: string
  content?: string | null
}
interface Request {
  messages: Message[]
  tools?: unknown[]
}

/**
 * A loopback protocol fixture answers the worker and the analyst; fetch, the tool loop, the
 * artifacts, the scorer and the Supervisor run normally. `delayMs` decides which worker is slow.
 */
async function run(
  strategy: Strategy,
  budget: number,
  options: { delayMs?: (request: Request) => number; needed?: number } = {},
) {
  const requests: Request[] = []
  let answering = 0
  let mostAtOnce = 0
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request
    requests.push(body)
    const number = requests.length
    const worker = (body.tools?.length ?? 0) > 0
    answering += 1
    mostAtOnce = Math.max(mostAtOnce, answering)
    await new Promise((resolve) => setTimeout(resolve, options.delayMs?.(body) ?? 0))
    answering -= 1
    const message = !worker
      ? { role: 'assistant', content: `note ${number}` }
      : body.messages.at(-1)!.role === 'tool'
        ? { role: 'assistant', content: 'DONE' }
        : {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: `append-${number}`,
                type: 'function',
                function: { name: 'append_line', arguments: JSON.stringify({ line: number }) },
              },
            ],
          }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        model,
        choices: [
          { index: 0, message, finish_reason: message.content === null ? 'tool_calls' : 'stop' },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 3 },
      }),
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind')

  const artifacts: Array<{ lines: number[]; closed: boolean }> = []
  const surface: AgenticSurface = {
    name: 'lines',
    async open() {
      artifacts.push({ lines: [], closed: false })
      return { id: `artifact-${artifacts.length}`, surface: 'lines', ctx: artifacts.at(-1) }
    },
    async tools() {
      return [
        { type: 'function', function: { name: 'append_line', parameters: { type: 'object' } } },
      ]
    },
    async call(handle, _name, { line }) {
      ;(handle.ctx as { lines: number[] }).lines.push(line as number)
      return `appended ${line}`
    },
    async score(_task, handle) {
      const total = options.needed ?? 10
      const passes = Math.min(total, (handle.ctx as { lines: number[] }).lines.length)
      return { passes, total, errored: 0 }
    },
    async close(handle) {
      ;(handle.ctx as { closed: boolean }).closed = true
    },
  }
  const result = await runAgentic({
    routerBaseUrl: `http://127.0.0.1:${address.port}/v1`,
    routerKey: 'local-protocol-fixture',
    workerProfile: profile,
    strategy,
    budget,
    surface,
    task: { id: 'lines', userPrompt: 'Append lines.' },
  })
  const text = ({ messages }: Request) => messages.map(({ content }) => content ?? '').join('\n')
  /** The first request of each shot: the conversation a worker started or resumed with. */
  const starts = requests.filter(
    ({ messages, tools }) => (tools?.length ?? 0) > 0 && messages.at(-1)!.role !== 'tool',
  )
  return { result, requests, starts: starts.map(text), artifacts, mostAtOnce }
}

it('returns each of several shots at once to the call that asked for it', async () => {
  const returned: Record<string, StrategyShotResult | null> = {}
  const together = defineStrategy('together', async ({ surface, task, shot }) => {
    const names = ['slow', 'medium', 'fast']
    const handles = await Promise.all(names.map(() => surface.open(task)))
    await Promise.all(
      names.map(async (name, index) => {
        returned[name] = await shot({ handle: handles[index]!, steer: `worker ${name}` })
      }),
    )
    for (const handle of handles) await surface.close(handle)
    return { score: 0, resolved: false, completions: 6, progression: [], shots: 3 }
  })
  const { mostAtOnce } = await run(together, 3, {
    delayMs: ({ messages }) => {
      const text = JSON.stringify(messages)
      return text.includes('worker slow') ? 120 : text.includes('worker medium') ? 60 : 0
    },
  })
  expect(mostAtOnce).toBe(3)
  for (const [name, out] of Object.entries(returned)) {
    expect(JSON.stringify(out!.messages)).toContain(`worker ${name}`)
  }
})

it('relays one artifact to a new worker with the handoff and without the conversation', async () => {
  const { result, starts, artifacts } = await run(relay, 3)
  expect(artifacts).toEqual([{ lines: [1, 4, 7], closed: true }])
  expect(result).toMatchObject({ mode: 'relay', shots: 3, completions: 8, resolved: false })
  expect(result.progression).toEqual([0.1, 0.2, 0.3])
  expect(starts).toHaveLength(3)
  expect(starts[0]).not.toContain('handoff')
  expect(starts[1]).toContain('Their handoff:\nnote 3')
  expect(starts[1]).not.toContain('appended 1')
  expect(starts[2]).toContain('Their handoff:\nnote 6')
  expect(starts[2]).not.toContain('note 3')
  // The handoff is the last thing paid for, so a solved artifact buys no more of either.
  expect((await run(relay, 3, { needed: 1 })).requests).toHaveLength(2)
})

it('runs members on separate artifacts who read each other and not themselves', async () => {
  const { result, requests, starts, artifacts, mostAtOnce } = await run(board, 5, {
    delayMs: () => 20,
  })
  expect(mostAtOnce).toBe(3)
  expect(artifacts.map(({ lines, closed }) => [lines.length, closed])).toEqual([
    [2, true],
    [2, true],
    [1, true],
  ])
  expect(result).toMatchObject({ mode: 'board', shots: 5, score: 0.2, completions: 13 })
  const notes = requests.flatMap(({ tools }, index) =>
    (tools?.length ?? 0) > 0 ? [] : [`note ${index + 1}`],
  )
  expect(notes).toHaveLength(3)
  const [first, second] = starts.slice(3)
  for (const start of [first!, second!]) {
    expect(notes.filter((note) => start.includes(note))).toHaveLength(2)
    expect(start).toContain('Member 3:')
    // Each member keeps its own conversation.
    expect(start.match(/appended \d+/g)).toHaveLength(1)
  }
  expect([first, second].filter((start) => start!.includes('Member 1:'))).toHaveLength(1)
  expect([first, second].filter((start) => start!.includes('Member 2:'))).toHaveLength(1)
})
