import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createExecutor, supervise, withRuntimeLimits } from '../../src/runtime'
import { runtimeToolDeclarations } from '../kernel/test-agent-profile'

// A loopback Router answers over HTTP. Its streams go silent the two ways a real one does: it keeps
// the connection open with comments, or it closes the stream with its own code for a silent model.

interface Asked {
  readonly messages: unknown[]
  readonly key: IncomingHttpHeaders[string]
  closed: boolean
}

type Answer = (response: ServerResponse) => void

const MODEL = 'silent-model'
const frame = (response: ServerResponse, fields: object) =>
  response.write(`data: ${JSON.stringify({ model: MODEL, ...fields })}\n\n`)
const delta = (fields: object, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta: fields, finish_reason }],
})

const whole =
  (fields: object, finish: string): Answer =>
  (response) => {
    frame(response, delta(fields, finish))
    frame(response, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, cost: 0.01 } })
    response.end('data: [DONE]\n\n')
  }
const answers = whole({ content: 'The build is green.' }, 'stop')
const callsBuild = whole(
  { tool_calls: [{ index: 0, id: 'build-1', function: { name: 'build', arguments: '{}' } }] },
  'tool_calls',
)
const keepsOpenAfter =
  (fields: object): Answer =>
  (response) => {
    frame(response, fields)
    const comments = setInterval(() => response.write(': keepalive\n\n'), 50)
    response.once('close', () => clearInterval(comments))
  }
/** The model thinks, and then only comments come, as the Router sends while it waits. Some providers
 *  send an empty finish reason all the way, which ends nothing. */
const keepsOpen = keepsOpenAfter(delta({ reasoning_content: 'First I' }, ''))
/** The Router gives up on the silent model itself. */
const closes: Answer = (response) => {
  frame(response, delta({ content: 'The build' }))
  const message = 'The model sent nothing for 120s and the router closed the stream.'
  frame(response, { error: { message, type: 'server_error', code: 'stream_idle_timeout' } })
  response.end()
}

/** The Nth request gets the Nth answer, and every later one the last. */
async function router(script: Answer[]) {
  const asked: Asked[] = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const { messages } = JSON.parse(raw) as { messages: unknown[] }
    const entry: Asked = { messages, key: request.headers['idempotency-key'], closed: false }
    asked.push(entry)
    response.once('close', () => {
      entry.closed = true
    })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const answer = script[Math.min(asked.length, script.length) - 1]
    answer?.(response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  return { asked, seam: { routerBaseUrl: `http://127.0.0.1:${port}/v1`, routerKey: 'loopback' } }
}

const profile = (tools: AgentProfile['tools']): AgentProfile => ({
  name: 'silent-stream-worker',
  harness: 'cli-base',
  model: { provider: 'tangle-router', default: MODEL, metadata: { stream: true } },
  ...(tools === undefined ? {} : { tools }),
})

const timeout = 15_000

it('asks again when a stream sends only comments, and runs its long quiet tool once', {
  timeout,
}, async () => {
  const { asked, seam } = await router([callsBuild, keepsOpen, answers])
  let builds = 0
  const { signal } = new AbortController()
  const executor = createExecutor({
    backend: 'router-tools',
    ...seam,
    tools: [{ type: 'function', function: { name: 'build', parameters: { type: 'object' } } }],
    executeToolCall: async () => {
      builds += 1
      // Three times the limit, without a word. No model is silent here.
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      return 'green'
    },
  })({ profile: profile({ build: true }), harness: null }, { signal, seams: {} })
  const result = await withRuntimeLimits({ 'model-silence-seconds': 0.5 }, async () =>
    executor.execute('Build it.', signal),
  )

  expect(asked).toHaveLength(3)
  expect(builds).toBe(1)
  // Left open, the silent request would go on upstream.
  await expect.poll(() => asked[1]?.closed).toBe(true)
  // The same question, under a key of its own: an old key could answer with the silent stream.
  expect(asked[2]?.messages).toEqual(asked[1]?.messages)
  expect(new Set(asked.map(({ key }) => key)).size).toBe(3)
  expect(result).toMatchObject({
    out: { content: 'The build is green.' },
    // The closed request may have cost something, so its two siblings' receipts are only a floor.
    spent: {
      tokens: { input: 14, output: 6 },
      usd: 0.02,
      tokensKnown: false,
      usdKnown: false,
    },
  })
})

it('asks again when the Router closed the stream of a silent model', { timeout }, async () => {
  const { asked, seam } = await router([closes, answers])
  const { signal } = new AbortController()
  const executor = createExecutor({ backend: 'router', ...seam })(
    { profile: profile(undefined), harness: null },
    { signal, seams: {} },
  )
  const result = await executor.execute('Is the build green?', signal)
  expect(asked).toHaveLength(2)
  expect(asked[1]?.messages).toEqual(asked[0]?.messages)
  expect(result).toMatchObject({
    // Nothing of the closed answer stays in the whole one.
    out: { content: 'The build is green.', transportAttempts: 2 },
    spent: { usd: 0.01, tokensKnown: false, usdKnown: false },
  })
})

it('keeps a whole answer whose bill never came, and does not pay for it again', {
  timeout,
}, async () => {
  const { asked, seam } = await router([
    keepsOpenAfter(delta({ content: 'The build is green.' }, 'stop')),
  ])
  const { signal } = new AbortController()
  const executor = createExecutor({ backend: 'router', ...seam })(
    { profile: profile(undefined), harness: null },
    { signal, seams: {} },
  )
  const result = await withRuntimeLimits({ 'model-silence-seconds': 0.3 }, async () =>
    executor.execute('Is the build green?', signal),
  )
  expect(asked).toHaveLength(1)
  expect(result).toMatchObject({
    out: { content: 'The build is green.' },
    spent: { tokensKnown: false, usdKnown: false },
  })
})

it('ends after three silent answers in a row, and says why', { timeout }, async () => {
  const { asked, seam } = await router([keepsOpen])
  const { signal } = new AbortController()
  const executor = createExecutor({ backend: 'router', ...seam })(
    { profile: profile(undefined), harness: null },
    { signal, seams: {} },
  )
  await expect(
    withRuntimeLimits({ 'model-silence-seconds': 0.3 }, async () =>
      executor.execute('Is the build green?', signal),
    ),
  ).rejects.toThrow(
    'the model sent nothing for 300 ms and its stream was closed; Runtime asked model "silent-model" 3 times in a row. Choose another model',
  )
  expect(asked).toHaveLength(3)
})

it('asks a lead again whose model went silent, and the lead finishes the run', {
  timeout,
}, async () => {
  const result = { answer: 42 }
  const submits = whole(
    {
      tool_calls: [
        {
          index: 0,
          id: 'submit-1',
          function: { name: 'submit_result', arguments: JSON.stringify({ result }) },
        },
      ],
    },
    'tool_calls',
  )
  const { asked, seam } = await router([keepsOpen, submits])
  const runDir = await mkdtemp(join(tmpdir(), 'silent-lead-'))
  onTestFinished(() => rm(runDir, { recursive: true, force: true }))
  const ended = await supervise(
    profile(runtimeToolDeclarations('spawn_worker', 'submit_result')),
    'Answer the question.',
    {
      runId: 'silent-lead',
      runDir,
      router: seam,
      backend: { backend: 'router', ...seam },
      budget: { maxIterations: 4, maxTokens: 100_000 },
      maxTurns: 4,
      // Only the lead's own request can be sent again.
      driverRetry: { enabled: false },
      wake: { debounceMs: 0 },
      runtimeLimits: { 'model-silence-seconds': 0.5 },
      deliverable: {
        describe: 'the answer',
        check: (value) => (value as { answer?: unknown } | undefined)?.answer === 42,
      },
    },
  )
  expect(ended).toMatchObject({ kind: 'winner', out: result })
  expect(asked).toHaveLength(2)
  expect(asked[1]?.messages).toEqual(asked[0]?.messages)
  expect(asked[1]?.key).not.toBe(asked[0]?.key)
})

describe('under a dollar limit', () => {
  const ask = async (backend: 'router' | 'router-tools', script: Answer[]) => {
    const { asked, seam } = await router(script)
    const { signal } = new AbortController()
    const executor = createExecutor(
      backend === 'router'
        ? { backend, ...seam }
        : { backend, ...seam, tools: [], executeToolCall: async () => 'unused' },
    )(
      { profile: profile(undefined), harness: null },
      {
        signal,
        seams: {},
        node: {
          rootId: 'root',
          parentId: 'root',
          nodeId: 'root:s0',
          attemptId: 'root:s0:attempt:0',
          maxUsd: 1,
        },
      },
    )
    const answer = withRuntimeLimits({ 'model-silence-seconds': 0.3 }, async () =>
      executor.execute('Is the build green?', signal),
    )
    return { asked, answer }
  }

  it.each(['router', 'router-tools'] as const)(
    'a %s worker sends nothing more once Runtime closed a stream of unknown cost',
    { timeout },
    async (backend) => {
      const { asked, answer } = await ask(backend, [keepsOpen, answers])
      await expect(answer).rejects.toThrow('the unknown cost of that request ends its dollar limit')
      expect(asked).toHaveLength(1)
    },
  )

  it('a worker is asked again when the Router closed the stream itself', { timeout }, async () => {
    const { asked, answer } = await ask('router', [closes, answers])
    expect(await answer).toMatchObject({ out: { content: 'The build is green.' } })
    expect(asked).toHaveLength(2)
  })
})
