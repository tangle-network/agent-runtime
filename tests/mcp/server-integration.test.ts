import { describe, expect, it } from 'vitest'
import type { UiAuditorDelegate } from '../../src/mcp/delegates'
import {
  createInProcessTransport,
  createMcpServer,
  type JsonRpcResponse,
} from '../../src/mcp/server'
import { requireJsonRpcResult } from '../../src/mcp/test-helpers'

const uiAuditorStub: UiAuditorDelegate = async (args) => ({
  workspaceDir: args.workspaceDir,
  indexFile: 'index.md',
  findings: [],
  iterations: 0,
})

async function rpcCall(
  server: ReturnType<typeof createMcpServer>,
  method: string,
  params: Record<string, unknown> = {},
  id: number = 1,
): Promise<JsonRpcResponse | null> {
  return server.handle({ jsonrpc: '2.0', id, method, params })
}

describe('createMcpServer — JSON-RPC surface', () => {
  it('returns -32602 on validation failures', async () => {
    const server = createMcpServer({ uiAuditorDelegate: uiAuditorStub })
    const call = await rpcCall(server, 'tools/call', {
      name: 'delegate_ui_audit',
      arguments: { workspaceDir: '/tmp/x', routes: [] },
    })
    expect(call?.error?.code).toBe(-32602)
  })

  it('drives the full lifecycle end-to-end: delegate_ui_audit → status → feedback → history', async () => {
    const server = createMcpServer({ uiAuditorDelegate: uiAuditorStub })
    const created = await rpcCall(server, 'tools/call', {
      name: 'delegate_ui_audit',
      arguments: {
        workspaceDir: '/tmp/audits/y',
        routes: [{ name: 'home', url: 'https://example.com' }],
        namespace: 'tenant-a',
      },
    })
    const taskId = requireJsonRpcResult<{ structuredContent: { taskId: string } }>(created)
      .structuredContent.taskId

    // Wait for the async run to settle.
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r))

    const status = await rpcCall(server, 'tools/call', {
      name: 'delegation_status',
      arguments: { taskId },
    })
    expect(
      requireJsonRpcResult<{ structuredContent: { status: string } }>(status).structuredContent
        .status,
    ).toBe('completed')

    const feedback = await rpcCall(server, 'tools/call', {
      name: 'delegate_feedback',
      arguments: {
        refersTo: { kind: 'delegation', ref: taskId },
        rating: { score: 0.85, label: 'good', notes: 'clean audit' },
        by: 'agent',
        namespace: 'tenant-a',
      },
    })
    expect(
      requireJsonRpcResult<{ structuredContent: { recorded: true; id: string } }>(feedback)
        .structuredContent.recorded,
    ).toBe(true)

    const history = await rpcCall(server, 'tools/call', {
      name: 'delegation_history',
      arguments: { namespace: 'tenant-a' },
    })
    const entries = requireJsonRpcResult<{
      structuredContent: { delegations: Array<{ taskId: string; feedback?: unknown[] }> }
    }>(history).structuredContent.delegations
    expect(entries.find((e) => e.taskId === taskId)?.feedback?.length).toBe(1)
  })
})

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
    // Always-on: delegate_feedback, delegation_status, delegation_history.
    expect(requireJsonRpcResult<{ tools: unknown[] }>(list).tools.length).toBe(3)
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
