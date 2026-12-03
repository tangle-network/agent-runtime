import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { describe, expect, it } from 'vitest'

const serverPath = fileURLToPath(
  new URL('../fixtures/generic-stdio-tool-server.ts', import.meta.url),
)

describe('createStdioToolServer — official client round trip', () => {
  it('delivers string and object results through the validated stdio protocol', async () => {
    const client = new Client({ name: 'agent-runtime-test', version: '0' })
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', serverPath],
      cwd: process.cwd(),
    })

    await client.connect(transport)
    const wire: unknown[] = []
    const receive = transport.onmessage
    transport.onmessage = (message) => {
      wire.push(message)
      receive?.(message)
    }
    try {
      const stringResult = await client.callTool({ name: 'string_result', arguments: {} })
      expect(stringResult.content).toEqual([{ type: 'text', text: 'plain string result' }])
      expect(stringResult).not.toHaveProperty('structuredContent')

      const objectResult = await client.callTool({ name: 'object_result', arguments: {} })
      expect(objectResult.content).toEqual([{ type: 'text', text: '{"answer":42}' }])
      expect(objectResult.structuredContent).toEqual({ answer: 42 })
      for (const [kind, text] of [
        ['null', 'null'],
        ['array', '[1,"two"]'],
        ['number', '42'],
        ['boolean', 'true'],
      ]) {
        const result = await client.callTool({ name: 'json_result', arguments: { kind } })
        expect(result.content).toEqual([{ type: 'text', text }])
        expect(result).not.toHaveProperty('structuredContent')
      }
      for (const kind of ['undefined', 'bigint', 'circular']) {
        await expect(
          client.callTool({ name: 'json_result', arguments: { kind } }),
        ).rejects.toMatchObject({ code: -32602 })
      }
      await expect(
        client.callTool({ name: 'unknown_failure', arguments: {} }),
      ).rejects.toMatchObject({
        code: -32000,
        data: { failure: { code: 'unknown', owner: 'unknown' } },
      })
      expect(wire.at(-1)).toMatchObject({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Ordinary tool failure',
          data: { failure: { code: 'unknown', owner: 'unknown' } },
        },
      })
      expect(JSON.stringify(wire)).not.toContain('private-error-credential-stdin-stderr-sentinel')
    } finally {
      await client.close()
    }
  })
})

it('delivers the typed Sandbox HTTP refusal to an official MCP client', async () => {
  const requests: string[] = []
  const service = createServer((req, res) => {
    requests.push(req.url ?? '')
    res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '7200' })
    res.end(JSON.stringify({ error: { code: 'STORAGE_UNAVAILABLE', message: 'Storage busy' } }))
  })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  const address = service.address() as AddressInfo
  const client = new Client({ name: 'sandbox-refusal-consumer', version: '0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', serverPath],
    cwd: process.cwd(),
    env: { SANDBOX_REFUSAL_TEST_URL: `http://127.0.0.1:${address.port}` },
  })
  try {
    await client.connect(transport)
    const result = await client.callTool({ name: 'read_sandbox', arguments: {} })
    const refusal = {
      code: 'STORAGE_UNAVAILABLE',
      retryable: true,
      retryAfterSeconds: 7200,
      httpStatus: 503,
    }
    expect(result).toMatchObject({ isError: true, structuredContent: refusal, _meta: refusal })
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('retry after 7200 s') },
    ])
    expect(requests).toEqual(['/v1/sandboxes/staged-file'])
  } finally {
    await client.close()
    await new Promise<void>((resolve) => service.close(() => resolve()))
  }
})
