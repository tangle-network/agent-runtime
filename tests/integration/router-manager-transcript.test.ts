import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { supervise } from '../../src/runtime'
import { harnessTranscriptArtifact } from '../../src/runtime/harness-transcript'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { runtimeToolDeclarations } from '../kernel/test-agent-profile'

// A root and the manager it spawns, both on Runtime's own tool loop, call a loopback Router over
// HTTP. The manager's saved transcript is read back from the run directory's journal and blobs.

type Message = {
  role: string
  content?: unknown
  tool_calls?: Array<{ id: string; function: { name: string } }>
  tool_call_id?: string
}

const model = { provider: 'tangle-router', default: 'offline-model' } as const
const rootTask = 'Lead the work.'
const managerTask = `Answer the question. ${'Cite the clause. '.repeat(120)}`

/**
 * Run the tree. `managerTools` is the call the manager makes on each of its turns; with none left
 * it answers in text. `refuseTurn` answers that manager request once with the Router's own
 * context-window refusal.
 */
async function managerRun(
  managerTools: string[],
  bounds: { maxTurns: number; refuseTurn?: number },
) {
  const managerRequests: Message[][] = []
  let rootTurns = 0
  let answered = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw) as { model: string; stream?: boolean; messages: Message[] }
    const isManager = !body.messages.some((m) => String(m.content).includes(rootTask))
    if (isManager) managerRequests.push(body.messages)
    if (isManager && managerRequests.length === bounds.refuseTurn) {
      res.writeHead(400, { 'content-type': 'application/json' })
      const message = 'prompt is too long: 213462 tokens > 200000 maximum'
      const error = { message, type: 'invalid_request_error', code: 'invalid_request' }
      res.end(JSON.stringify({ error: { ...error, generationId: 'gen_1' } }))
      return
    }
    const call = (id: string, name: string, args: unknown) => ({
      content: null,
      tool_calls: [
        { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
      ],
    })
    let message: Record<string, unknown> = { content: 'nothing left to do' }
    if (isManager) {
      const name = managerTools[answered++]
      const args = name === 'submit_result' ? { result: { answer: 42 } } : {}
      if (name) message = call(`manager-${answered}`, name, args)
    } else if (rootTurns++ === 0) {
      const tools = runtimeToolDeclarations('spawn_worker', 'submit_result', 'list_questions')
      const profile = { name: 'manager', harness: 'cli-base', model, tools }
      message = call('root-1', 'spawn_worker', { profile, task: managerTask })
    }
    const usage = { prompt_tokens: 10, completion_tokens: 2, cost: 0 }
    const base = { id: 'c', model: body.model, usage }
    const finish_reason = message.tool_calls ? 'tool_calls' : 'stop'
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...base, choices: [{ index: 0, message, finish_reason }] }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = { ...base, choices: [{ index: 0, delta: message, finish_reason }] }
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const directory = await mkdtemp(join(tmpdir(), 'router-manager-transcript-'))
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  })
  const { port } = server.address() as AddressInfo
  const router = { routerBaseUrl: `http://127.0.0.1:${port}/v1`, routerKey: 'k' }
  const { journal, blobs } = createFileRunContext(directory)
  await supervise(
    { name: 'root', harness: 'cli-base', model, tools: runtimeToolDeclarations('spawn_worker') },
    rootTask,
    {
      runId: 'run',
      runDir: directory,
      journal,
      blobs,
      router,
      backend: { backend: 'router', ...router },
      budget: { maxIterations: 40, maxTokens: 1_000_000 },
      maxTurns: bounds.maxTurns,
      driverRetry: { enabled: false },
      wake: { debounceMs: 0 },
      deliverable: {
        describe: 'the answer',
        check: (value) => (value as { answer?: unknown } | undefined)?.answer === 42,
      },
    },
  )
  const saved = createFileRunContext(directory)
  const events = (await saved.journal.loadTree('run')) ?? []
  const settled = events.find((event) => event.kind === 'settled' && event.id === 'run:s0')
  const receipt = settled?.kind === 'settled' ? settled.harnessTranscript : undefined
  expect(receipt, JSON.stringify(events).slice(0, 4_000)).toMatchObject({ status: 'available' })
  const artifact = await harnessTranscriptArtifact(receipt!, saved.blobs)
  const transcript = (artifact as { files: Array<{ content: string }> }).files
    .flatMap((file) => file.content.split('\n').filter(Boolean))
    .map((line) => JSON.parse(line) as Message)
  return { transcript, managerRequests }
}

/** Each message as `role`, or `role:id` for a tool call and for its result. */
const shape = (messages: Message[]) =>
  messages.map(({ role, tool_calls, tool_call_id }) =>
    [role, tool_calls?.map((call) => call.id).join(), tool_call_id].filter(Boolean).join(':'),
  )

it("keeps the manager's last tool turn when an accepted submission stops it", async () => {
  const { transcript, managerRequests } = await managerRun(['list_questions', 'submit_result'], {
    maxTurns: 8,
  })
  expect(managerRequests).toHaveLength(2)
  expect(shape(transcript)).toEqual([
    'system',
    'user',
    'assistant:manager-1',
    'tool:manager-1',
    'assistant:manager-2',
    'tool:manager-2',
  ])
  expect(JSON.parse(String(transcript.at(-1)?.content))).toMatchObject({ accepted: true })
}, 60_000)

it("keeps the manager's last tool turn when the turn limit stops it", async () => {
  const { transcript, managerRequests } = await managerRun(Array(9).fill('list_questions'), {
    maxTurns: 3,
  })
  expect(managerRequests).toHaveLength(3)
  expect(shape(transcript)).toEqual([
    'system',
    'user',
    ...[1, 2, 3].flatMap((turn) => [`assistant:manager-${turn}`, `tool:manager-${turn}`]),
  ])
}, 60_000)

it('shortens a refused manager conversation, records it, and lets the manager finish', async () => {
  const { transcript, managerRequests } = await managerRun(
    ['list_questions', 'list_questions', 'submit_result'],
    { maxTurns: 8, refuseTurn: 3 },
  )
  // The request after the refusal: the note, then the task, then the latest call and its result.
  expect(managerRequests.map(shape).slice(2)).toEqual([
    [
      'system',
      'user',
      'assistant:manager-1',
      'tool:manager-1',
      'assistant:manager-2',
      'tool:manager-2',
    ],
    ['system', 'user', 'user', 'assistant:manager-2', 'tool:manager-2'],
  ])
  expect(managerRequests[3]?.[2]?.content).toContain(managerTask)
  expect(shape(transcript)).toEqual([
    'system',
    'user',
    'assistant:manager-1',
    'tool:manager-1',
    'assistant:manager-2',
    'tool:manager-2',
    'user',
    'assistant:manager-3',
    'tool:manager-3',
  ])
  expect(transcript[6]?.content).toContain('list_questions({})')
}, 60_000)
