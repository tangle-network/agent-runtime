import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FileDelegationStore } from '../../src/mcp/delegation-store'
import { InMemoryFeedbackStore } from '../../src/mcp/feedback-store'
import {
  createInProcessTransport,
  createMcpServer,
  type JsonRpcResponse,
} from '../../src/mcp/server'
import { DelegationTaskQueue } from '../../src/mcp/task-queue'
import { requireJsonRpcResult } from '../../src/mcp/test-helpers'

/** A state file as 17.x wrote it for one finished `delegate_ui_audit`. */
const retiredAudit = {
  taskId: 'dlg-17-audit',
  profile: 'ui-auditor',
  namespace: 'tenant-a',
  args: {
    workspaceDir: '/tmp/audits/y',
    routes: [{ name: 'home', url: 'https://example.com' }],
    namespace: 'tenant-a',
  },
  status: 'completed',
  result: {
    profile: 'ui-auditor',
    output: { workspaceDir: '/tmp/audits/y', indexFile: 'index.md', findings: [], iterations: 3 },
  },
  startedAt: '2026-12-01T00:00:00.000Z',
  completedAt: '2026-12-01T00:05:00.000Z',
  feedback: [],
}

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
    const server = createMcpServer({ queue: new DelegationTaskQueue() })
    const call = await rpcCall(server, 'tools/call', {
      name: 'delegation_status',
      arguments: { taskId: '' },
    })
    expect(call?.error?.code).toBe(-32602)
  })

  it('reads, rates and lists an audit recorded before delegate_ui_audit was removed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'retired-delegation-'))
    try {
      const filePath = join(directory, 'delegations.json')
      await writeFile(filePath, JSON.stringify({ version: 1, records: [retiredAudit] }))
      const queue = await DelegationTaskQueue.restore({
        store: new FileDelegationStore({ filePath }),
      })
      const server = createMcpServer({ queue })
      expect([...server.tools.keys()]).not.toContain('delegate_ui_audit')
      const call = async <T>(name: string, args: Record<string, unknown>) =>
        requireJsonRpcResult<{ structuredContent: T }>(
          await rpcCall(server, 'tools/call', { name, arguments: args }),
        ).structuredContent

      expect(await call('delegation_status', { taskId: retiredAudit.taskId })).toMatchObject({
        profile: 'ui-auditor',
        status: 'completed',
        result: retiredAudit.result,
      })
      await call('delegate_feedback', {
        refersTo: { kind: 'delegation', ref: retiredAudit.taskId },
        rating: { score: 0.85, label: 'good', notes: 'clean audit' },
        by: 'agent',
        namespace: 'tenant-a',
      })
      const history = await call<{ delegations: unknown[] }>('delegation_history', {
        namespace: 'tenant-a',
        profile: 'ui-auditor',
      })
      expect(history.delegations).toEqual([
        expect.objectContaining({
          taskId: retiredAudit.taskId,
          args: retiredAudit.args,
          feedback: [expect.objectContaining({ score: 0.85, notes: 'clean audit' })],
        }),
      ])
      await queue.flush()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('stores a rating of an artifact with only a feedback store', async () => {
    const feedbackStore = new InMemoryFeedbackStore()
    const server = createMcpServer({ feedbackStore })
    expect([...server.tools.keys()]).toEqual(['delegate_feedback'])
    const call = await rpcCall(server, 'tools/call', {
      name: 'delegate_feedback',
      arguments: {
        refersTo: { kind: 'artifact', ref: 'report.md' },
        rating: { score: 0.4, notes: 'no sources' },
        by: 'user',
      },
    })
    expect(call?.error).toBeUndefined()
    expect(await feedbackStore.list()).toEqual([
      expect.objectContaining({ refersTo: { kind: 'artifact', ref: 'report.md' }, by: 'user' }),
    ])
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
    // Without a queue or a feedback store there is no delegation to read and no rating to keep.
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
