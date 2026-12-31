import { describe, expect, it } from 'vitest'
import { createInProcessTransport, createMcpServer } from '../../src/mcp/server'
import { requireJsonRpcResult } from '../../src/mcp/test-helpers'

describe('createMcpServer — stdio transport', () => {
  it('handles a single JSON-RPC line through serve() and writes a response', async () => {
    const server = createMcpServer({})
    const { transport, clientWrite, clientClose, readServer } = createInProcessTransport()
    const servePromise = server.serve(transport)
    clientWrite(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }))
    clientWrite(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))
    // Allow drain.
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r))
    const responses = await readServer()
    expect(responses.length).toBeGreaterThanOrEqual(2)
    const list = responses.find((r) => r.id === 2)
    // The server offers only what its options wire.
    expect(requireJsonRpcResult<{ tools: unknown[] }>(list).tools).toEqual([])
    clientClose()
    await servePromise
  })

  it('emits a parse error for malformed JSON', async () => {
    const server = createMcpServer({})
    const { transport, clientWrite, clientClose, readServer } = createInProcessTransport()
    const servePromise = server.serve(transport)
    clientWrite('{not json')
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r))
    const responses = await readServer()
    expect(responses[0]?.error?.code).toBe(-32700)
    clientClose()
    await servePromise
  })
})
