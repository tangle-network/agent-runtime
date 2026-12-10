import { describe, expect, it } from 'vitest'
import { createStdioToolServer } from '../../src/mcp/tool-server'

describe('scoped tool advisories', () => {
  it('adds a bounded informational item without changing the successful JSON result or its schema', async () => {
    let pending = true
    const server = createStdioToolServer({
      serverName: 'test',
      serverVersion: '1',
      tools: [
        {
          name: 'feed',
          description: 'feed',
          inputSchema: { type: 'object' },
          handler: async () => ({ read: true }),
          advisory: () => {
            if (!pending) return undefined
            pending = false
            return `${'x'.repeat(399)}🧭`
          },
        },
        {
          name: 'work',
          description: 'work',
          inputSchema: { type: 'object' },
          handler: async () => ({ answer: 42 }),
        },
        {
          name: 'fail',
          description: 'fail',
          inputSchema: { type: 'object' },
          handler: async () => {
            throw new Error('failure')
          },
        },
      ],
    })
    const call = (name: string) =>
      server.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: {} },
      })
    const failed = await call('fail')
    expect(failed?.error?.message).toBe('failure')
    const own = await call('feed')
    expect(own?.result).toMatchObject({ content: [{ type: 'text', text: '{"read":true}' }] })
    const output = (await call('work'))?.result
    expect(output).toEqual({
      content: [
        { type: 'text', text: '{"answer":42}' },
        { type: 'text', text: `Peer context advisory (informational): ${'x'.repeat(399)}` },
      ],
      structuredContent: { answer: 42 },
      isError: false,
    })
    expect((await call('work'))?.result).toMatchObject({
      content: [{ type: 'text', text: '{"answer":42}' }],
    })
    const listed = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(JSON.stringify(listed)).not.toContain('advisory')
  })
})
