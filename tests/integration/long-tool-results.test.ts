import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createMcpEnvironment } from '../../src/runtime/mcp-environment'
import { materializeLocalMcp } from '../../src/runtime/stdio-mcp-client'

const paragraphs = Array.from(
  { length: 400 },
  (_, n) => `Paragraph ${n} 🎉 says what happened on day ${n}.\nIts second line.`,
)
paragraphs[317] = 'The invoice was paid\nby the harbour office.'
const report = paragraphs.join('\n\n')
const MAX = 1500

const server = createServer(async (request, response) => {
  const parts: Buffer[] = []
  for await (const part of request) parts.push(part as Buffer)
  const { id, method } = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')
  const result =
    method === 'tools/list'
      ? { tools: [{ name: 'report', inputSchema: { type: 'object', properties: {} } }] }
      : method === 'tools/call'
        ? { content: [{ type: 'text', text: report }] }
        : {
            protocolVersion: '2024-11-05',
            capabilities: {},
            serverInfo: { name: 't', version: '1' },
          }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, result }))
})
let url = ''
beforeAll(async () => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
})
afterAll(() => {
  server.close()
  server.closeAllConnections()
})

type Call = (name: string, args: Record<string, unknown>) => Promise<string>

/** As a model does: reads on with the exact arguments each answer names. */
async function readAll(call: Call, first: string) {
  const shown: string[] = []
  let answer = first
  for (let turn = 0; turn < 200; turn += 1) {
    const cut = answer.lastIndexOf('\n\n[Characters ')
    shown.push(answer.slice(0, cut))
    const next = /with (\{"id":"[^"]+","from":\d+\})/.exec(answer.slice(cut))
    if (!next) return shown
    answer = await call('read_tool_result', JSON.parse(next[1] as string))
  }
  throw new Error('the result never ends')
}

async function checks(tool: string, names: string[], call: Call) {
  expect(names).toEqual([tool, 'read_tool_result'])
  const first = await call(tool, {})
  const shown = await readAll(call, first)
  // Nothing is lost or repeated, no part is over the limit, and each ends with a paragraph.
  expect(shown.join('')).toBe(report)
  for (const part of shown) expect(part.length).toBeLessThanOrEqual(MAX)
  for (const part of shown.slice(0, -1)) expect(part.endsWith('\n\n')).toBe(true)

  const id = /"id":"([^"]+)"/.exec(first)?.[1]
  const found = await call('read_tool_result', { id, find: 'PAID by the harbour' })
  expect(found).toContain('The invoice was paid\nby the harbour office.')
  expect(found).toContain('[1 match]')
  const from = Number(/\[from (\d+)\]/.exec(found)?.[1])
  expect(await call('read_tool_result', { id, from })).toContain('harbour office')
  expect(await call('read_tool_result', { id, find: 'zebra (' })).toMatch(/^No place/)
  expect(await call('read_tool_result', { id: 'r99' })).toMatch(/^ERROR: no long result "r99"/)
}

it('lets a worker of a local profile read and search all of a long tool result', async () => {
  const profile = {
    name: 'reader',
    harness: null,
    model: { provider: 'tangle-router', default: 'test-model' },
    mcp: { files: { transport: 'http', url } },
  } as unknown as AgentProfile
  const mcp = await materializeLocalMcp(profile, { maxResultChars: MAX })
  try {
    expect(mcp.owns('read_tool_result')).toBe(true)
    await checks(
      'files__report',
      mcp.tools.map((tool) => tool.function.name),
      mcp.call,
    )
  } finally {
    await mcp.close()
  }
})

it('lets a worker in an environment do the same, and forgets the text with the workspace', async () => {
  const environment = createMcpEnvironment({
    name: 'reports',
    maxResultChars: MAX,
    open: async ({ id }) => ({ handle: { id, surface: 'reports' }, endpoint: { url } }),
    score: async () => ({ passes: 0, total: 0, errored: 0 }),
  })
  const task = { id: 'task', userPrompt: '' }
  const handle = await environment.open(task)
  const names = (await environment.tools(task, handle)).map((tool) => tool.function.name)
  await checks('report', names, (name, args) => environment.call(handle, name, args))
  await environment.close(handle)
  const again = await environment.open(task)
  expect(await environment.call(again, 'read_tool_result', { id: 'r1' })).toMatch(/^ERROR: no long/)
})
