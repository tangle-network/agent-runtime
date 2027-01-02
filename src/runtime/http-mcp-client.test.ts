import { createServer, type Server } from 'node:http'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connectHttpMcp, type HttpMcpServerSpec } from './http-mcp-client'
import { createMcpEnvironment } from './mcp-environment'
import { materializeLocalMcp } from './stdio-mcp-client'

/**
 * A minimal in-test streamable-HTTP MCP server: JSON bodies, the SSE variant on
 * one route, session ids, and the protected-header redaction oracle.
 */
function startTestServer(): Promise<{
  server: Server
  url: string
  state: { sessionId?: string; authHeader?: string; deletes: number; requests: number }
}> {
  const state: { sessionId?: string; authHeader?: string; deletes: number; requests: number } = {
    deletes: 0,
    requests: 0,
  }
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      state.requests += 1
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams
      const location = query.get('redirect')
      if (location !== null) {
        res.writeHead(Number(query.get('status') ?? 308), { location }).end()
        return
      }
      if (!req.url?.startsWith('/mcp')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
        return
      }
      const body = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
        : undefined
      state.authHeader = req.headers.authorization as string | undefined
      if (req.method === 'DELETE') {
        state.deletes += 1
        res.writeHead(200).end()
        return
      }
      if (body?.method === 'initialize') {
        state.sessionId = `sess-${Date.now()}`
        res.writeHead(200, {
          'content-type': 'application/json',
          'mcp-session-id': state.sessionId,
        })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'test', version: '0' },
            },
          }),
        )
        return
      }
      if (state.sessionId && req.headers['mcp-session-id'] !== state.sessionId) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body?.id ?? null,
            error: { code: -32600, message: 'session required' },
          }),
        )
        return
      }
      if (body?.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [{ name: 'echo', description: 'Echo.', inputSchema: { type: 'object' } }],
            },
          }),
        )
        return
      }
      if (body?.method === 'tools/call') {
        const args = (body.params as { arguments?: Record<string, unknown> })?.arguments ?? {}
        if (args.fail === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'boom see-secret-value' }], isError: true } })}\n\n`,
          )
          return
        }
        // The SSE answer shape: the streamable transport's other content type.
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: `echo:${JSON.stringify(args)}` }] } })}\n\n`,
        )
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body?.id ?? null, result: {} }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      resolve({ server, url: `http://127.0.0.1:${address.port}/mcp`, state })
    })
  })
}

let testServer: Awaited<ReturnType<typeof startTestServer>>

beforeAll(async () => {
  testServer = await startTestServer()
})

afterAll(async () => {
  await new Promise<void>((resolve) => testServer.server.close(() => resolve()))
})

function spec(overrides: Partial<HttpMcpServerSpec> = {}): HttpMcpServerSpec {
  return { url: testServer.url, timeoutMs: 5_000, ...overrides }
}

describe('connectHttpMcp', () => {
  it('replays the session id on later requests and answers SSE-shaped tool calls', async () => {
    const conn = await connectHttpMcp(spec())
    try {
      const out = await conn.callTool('echo', { hello: 'world' })
      expect(out).toBe('echo:{"hello":"world"}')
    } finally {
      await conn.close()
    }
  })

  it('maps an isError tool result to the ERROR: outcome string and redacts protected header values', async () => {
    const conn = await connectHttpMcp(
      spec({ protectedHeaders: { authorization: 'see-secret-value' } }),
    )
    try {
      expect(testServer.state.authHeader).toBe('see-secret-value') // sent to the server…
      const out = await conn.callTool('echo', { fail: true })
      expect(out.startsWith('ERROR:')).toBe(true)
      expect(out).not.toContain('see-secret-value') // …but never back out
      expect(out).toContain('[redacted]')
    } finally {
      await conn.close()
    }
  })

  it('refuses non-HTTPS endpoints outside localhost', async () => {
    await expect(connectHttpMcp({ url: 'http://remote.example.com/mcp' })).rejects.toThrow(
      /non-HTTPS/,
    )
  })
})

describe('an MCP server that redirects', () => {
  const environmentTools = async (url: string) => {
    const environment = createMcpEnvironment({
      name: 'redirecting',
      open: async () => ({ handle: { id: 'artifact', surface: 'redirecting' }, endpoint: { url } }),
      score: async () => {
        throw new Error('unused')
      },
    })
    const task = { id: 'task', userPrompt: '' }
    const tools = await environment.tools(task, await environment.open(task))
    return tools.map((tool) => tool.function.name)
  }
  const connectedTools = async (url: string, fetchImpl?: typeof fetch) => {
    const conn = await connectHttpMcp(spec({ url, ...(fetchImpl ? { fetchImpl } : {}) }))
    await conn.close()
    return conn.tools.map((tool) => tool.name)
  }

  it('is followed on its own origin and refused, once, to another', async () => {
    const [here, other] = await Promise.all([startTestServer(), startTestServer()])
    try {
      const stays = `${here.url}?redirect=/mcp`
      const leaves = `${here.url}?redirect=${encodeURIComponent(other.url)}`
      expect(await environmentTools(stays)).toEqual(['echo', 'read_tool_result'])
      expect(await connectedTools(stays)).toEqual(['echo'])

      here.state.requests = 0
      await expect(environmentTools(leaves)).rejects.toThrow(/redirects to another origin/)
      await expect(connectedTools(leaves)).rejects.toThrow(/redirects to another origin/)
      expect(here.state.requests).toBe(2)
      expect(other.state.requests).toBe(0)
    } finally {
      await Promise.all(
        [here, other].map(
          ({ server }) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      )
    }
  })

  it('is followed from http to https on the same host', async () => {
    // The https side is the test server behind the client's own fetch option: port 443 is not ours.
    const asked: string[] = []
    const { port } = new URL(testServer.url)
    const upgrading: typeof fetch = async (input, init) => {
      asked.push(String(input))
      return String(input).startsWith('https:')
        ? fetch(`http://127.0.0.1:${port}/mcp`, init)
        : new Response(null, { status: 301, headers: { location: 'https://localhost/mcp' } })
    }
    expect(await connectedTools('http://localhost/mcp', upgrading)).toEqual(['echo'])
    expect(asked.slice(0, 2)).toEqual(['http://localhost/mcp', 'https://localhost/mcp'])
  })

  it('is refused from a port of its own to https on the same host', async () => {
    const moves = `${testServer.url}?redirect=${encodeURIComponent('https://127.0.0.1/mcp')}`
    const refusal = /redirects to another origin, https:\/\/127\.0\.0\.1;/
    await expect(environmentTools(moves)).rejects.toThrow(refusal)
    await expect(connectedTools(moves)).rejects.toThrow(refusal)
  })

  it('is refused by name when it is a 303, and not read as a server without tools', async () => {
    const page = `${testServer.url}?status=303&redirect=/mcp`
    await expect(environmentTools(page)).rejects.toThrow(/redirect to another page \(303\)/)
    await expect(connectedTools(page)).rejects.toThrow(/redirect to another page \(303\)/)
  })

  it('is refused with the same advice where a browser hides its target', async () => {
    const hides: typeof fetch = async () =>
      Object.defineProperty(Response.error(), 'type', { value: 'opaqueredirect' })
    await expect(connectedTools(testServer.url, hides)).rejects.toThrow(
      /redirects without saying where; set its address to the final one/,
    )
  })
})

describe('materializeLocalMcp with a remote server', () => {
  const profileWithRemote = (headers?: Record<string, unknown>): AgentProfile =>
    ({
      name: 'remote-mcp-worker',
      harness: null,
      model: { provider: 'tangle-router', default: 'test-model' },
      mcp: {
        hindsight: {
          transport: 'http',
          url: testServer.url,
          ...(headers ? { headers } : {}),
        },
      },
    }) as unknown as AgentProfile

  it('surfaces the remote tools under the namespaced name and routes calls over HTTP', async () => {
    const materialized = await materializeLocalMcp(profileWithRemote())
    try {
      expect(materialized.tools.map((t) => t.function.name)).toEqual([
        'hindsight__echo',
        'read_tool_result',
      ])
      expect(materialized.owns('hindsight__echo')).toBe(true)
      expect(await materialized.call('hindsight__echo', { x: 1 })).toBe('echo:{"x":1}')
    } finally {
      await materialized.close()
    }
  })

  it('resolves secret-ref headers through the KeyProvider and keeps them redacted', async () => {
    const materialized = await materializeLocalMcp(
      profileWithRemote({
        authorization: { kind: 'secret-ref', key: 'HINDSIGHT_TOKEN', format: 'bearer' },
      }),
      {
        keys: {
          async get(name) {
            return name === 'HINDSIGHT_TOKEN' ? 'tok-abc123' : undefined
          },
        },
      },
    )
    try {
      expect(testServer.state.authHeader).toBe('Bearer tok-abc123')
      const out = await materialized.call('hindsight__echo', { fail: true })
      expect(out).not.toContain('tok-abc123')
    } finally {
      await materialized.close()
    }
  })

  it('fails closed when a secret header has no KeyProvider behind it', async () => {
    await expect(
      materializeLocalMcp(
        profileWithRemote({
          authorization: { kind: 'secret-ref', key: 'HINDSIGHT_TOKEN' },
        }),
      ),
    ).rejects.toThrow(/no KeyProvider was supplied/)
  })
})
