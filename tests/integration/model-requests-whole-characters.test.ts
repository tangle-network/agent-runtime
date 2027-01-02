import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it } from 'vitest'
import { createMcpEnvironment } from '../../src/runtime/mcp-environment'
import {
  routerChatWithTools,
  routerChatWithUsage,
  streamRouterChatWithTools,
} from '../../src/runtime/router-client'

async function serve(answer: RequestListener) {
  const server = createServer(answer)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

async function text(request: AsyncIterable<Buffer>) {
  const parts: Buffer[] = []
  for await (const part of request) parts.push(part)
  return Buffer.concat(parts).toString('utf8')
}

it('sends a model only whole characters, whatever cut the text', async () => {
  const contents: string[] = []
  // As strict model APIs do, this one refuses a request that holds half a character.
  const model = await serve(async (request, response) => {
    const body = await text(request)
    if (/\\ud[89a-f]/.test(body)) {
      response.writeHead(400).end('no low surrogate in string')
      return
    }
    const { messages, stream } = JSON.parse(body)
    contents.push(messages[0].content)
    const usage = { prompt_tokens: 1, completion_tokens: 1 }
    if (stream) {
      const chunk = { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage }))
  })
  const config = { routerBaseUrl: model.url, routerKey: 'local', model: 'strict' }
  const messages = [{ role: 'user', content: 'whole 🎉, half \ud83c' }]
  try {
    await routerChatWithUsage(config, messages)
    await routerChatWithTools(config, messages, [])
    await streamRouterChatWithTools(config, messages, [])
    expect(contents).toEqual(Array(3).fill('whole 🎉, half \ufffd'))
  } finally {
    await model.close()
  }
})

it('shortens a tool result before an emoji, not inside it', async () => {
  const tools = await serve(async (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({ jsonrpc: '2.0', id: 2, result: { content: [{ text: 'abc🎉def' }] } }),
    )
  })
  const environment = createMcpEnvironment({
    name: 'emoji',
    maxResultChars: 4,
    open: async () => ({ handle: { id: 'one', surface: 'emoji' }, endpoint: { url: tools.url } }),
    score: async () => ({ passes: 0, total: 0, errored: 0 }),
  })
  try {
    const handle = await environment.open({ id: 'task', userPrompt: '' })
    expect(await environment.call(handle, 'read', {})).toMatch(/^abc\n\n\[Characters 0 to 3 of 8\./)
  } finally {
    await tools.close()
  }
})
