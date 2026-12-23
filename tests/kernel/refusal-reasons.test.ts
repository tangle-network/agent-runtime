import { describe, expect, it } from 'vitest'
import type { Agent, ResultBlobStore, Scope, Spend } from '../../src/runtime'
import { serveCoordinationMcp } from '../../src/runtime/supervise/coordination-mcp'
import { resourceSpawnPreflight } from '../../src/runtime/supervise/supervise-spawn-preflight'

const zeroSpend = (): Spend => ({ iterations: 0, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 })
const blobs: ResultBlobStore = { get: async () => undefined, put: async () => {} }
const makeWorkerAgent = (): Agent<unknown, unknown> => ({ name: 'w', act: async () => 0 })
const perWorker = { maxIterations: 1, maxTokens: 10 }

/** `children: false` gives a manager with no running worker, so closure has no open work. */
function mockScope(options: { admit?: boolean; children?: boolean } = {}) {
  const nodes =
    options.children === false
      ? []
      : [
          {
            id: 'w0',
            label: 'worker',
            status: 'running' as const,
            runtime: 'router',
            budget: { maxIterations: 1, maxTokens: 10 },
            spent: zeroSpend(),
          },
        ]
  return {
    spawn: (_agent: unknown, _task: unknown, opts: { label: string }) =>
      options.admit === false
        ? { ok: false as const, reason: 'budget-exhausted' as const }
        : {
            ok: true as const,
            handle: { id: 'w0', label: opts.label, status: 'running' as const, abort() {} },
          },
    next: async () => null,
    nextResolved: async () => null,
    send: (id: string) => id === 'w0',
    get view() {
      return { root: 'root', nodes, inFlight: 1 }
    },
    budget: { tokensLeft: 10, usdLeft: 0, deadlineMs: 0, reservedTokens: 0 },
    signal: new AbortController().signal,
  } as unknown as Scope<unknown>
}

/** A refusal a manager can act on states the unmet condition in words, not only a code. */
function expectReason(result: unknown, contains?: RegExp): string {
  const reason = (result as { reason?: unknown }).reason
  expect(typeof reason).toBe('string')
  expect((reason as string).length).toBeGreaterThan(20)
  if (contains) expect(reason as string).toMatch(contains)
  return reason as string
}

describe('ask_parent at the top of the chain', () => {
  it('the seam reaches a manager through the coordination MCP mount, not only the direct toolbox', async () => {
    // A seam nothing forwards is a seam that does not exist. `serveCoordinationMcp` is the harness
    // arm's mount; if it drops the option, `queued-for-parent` is unreachable in every real run.
    const received: string[] = []
    const mcp = await serveCoordinationMcp({
      scope: mockScope(),
      blobs,
      makeWorkerAgent,
      perWorker,
      toolNames: ['ask_parent'],
      host: '127.0.0.1',
      escalateQuestion: (question: { question: string }) => {
        received.push(question.question)
        return { delivered: true as const, to: 'the run operator' }
      },
    })
    try {
      const response = await fetch(mcp.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'ask_parent',
            arguments: {
              from: 'w0',
              level: 'driver',
              question: 'Which API version should this migration target?',
              reason: 'two supported versions',
              urgency: 'blocks-run',
            },
          },
        }),
      })
      const body = (await response.json()) as {
        result: { content: Array<{ text: string }> }
      }
      const asked = JSON.parse(body.result.content[0]?.text ?? '{}') as Record<string, unknown>
      expect(asked).toMatchObject({ escalated: true, outcome: 'queued-for-parent' })
      expectReason(asked, /the run operator/)
      expect(received).toEqual(['Which API version should this migration target?'])
      expect(mcp.history().filter((record) => record.event.type === 'escalation')).toHaveLength(1)
    } finally {
      await mcp.close()
    }
  })
})

/** Post one tool call to a live coordination MCP and return its parsed JSON body. */
async function callTool(
  mcp: { url: string },
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const body = (await response.json()) as { result: { content: Array<{ text: string }> } }
  return JSON.parse(body.result.content[0]?.text ?? '{}') as Record<string, unknown>
}

/** A live worker whose executor exposes an inbox but has not opened it yet (its seat has not
 *  started) is retryable — never the "can never receive" refusal a truly inbox-less executor gets. */
describe('steer_agent tells a not-yet-open inbox from an executor that has none', () => {
  const steerScope = (steerable: boolean) =>
    ({
      ...mockScope(),
      send: () => false,
      progress: () => ({ steerable }),
    }) as unknown as Scope<unknown>

  it('reports a retryable not-started outcome when the executor exposes an inbox', async () => {
    const mcp = await serveCoordinationMcp({
      scope: steerScope(true),
      blobs,
      makeWorkerAgent,
      perWorker,
      toolNames: ['steer_agent'],
    })
    try {
      const steered = await callTool(mcp, 'steer_agent', {
        workerId: 'w0',
        instruction: 'stop editing the wrong file',
      })
      expect(steered).toMatchObject({ delivered: false, outcome: 'not-started' })
      // True for a seat that has not started AND for a live worker whose inbox closed while it
      // finishes: the message does not say "once it starts", which would be wrong for the latter.
      expectReason(steered, /inbox is not open at this moment/i)
      expectReason(steered, /try again shortly/i)
    } finally {
      await mcp.close()
    }
  })

  it('keeps runtime-has-no-inbox for a live executor with no inbox at all', async () => {
    const mcp = await serveCoordinationMcp({
      scope: steerScope(false),
      blobs,
      makeWorkerAgent,
      perWorker,
      toolNames: ['steer_agent'],
    })
    try {
      const steered = await callTool(mcp, 'steer_agent', {
        workerId: 'w0',
        instruction: 'stop editing the wrong file',
      })
      expect(steered).toMatchObject({ delivered: false, outcome: 'runtime-has-no-inbox' })
    } finally {
      await mcp.close()
    }
  })
})

/** Each December launch refusal a lead could not act on, with the sentence that now replaces it:
 *  the field to change, where it belongs, and the one sum the pool admits. */
describe('spawn_worker refusals name what to change', () => {
  const executable = {
    name: 'w',
    harness: 'opencode',
    model: { provider: 'offline', default: 'offline-test-model' },
    prompt: { instructions: ['work'] },
  }
  const serve = (options: Partial<Parameters<typeof serveCoordinationMcp>[0]> = {}) =>
    serveCoordinationMcp({
      scope: mockScope(),
      blobs,
      makeWorkerAgent,
      perWorker,
      toolNames: ['spawn_worker'],
      ...options,
    })
  const listed = async (mcp: { url: string }) => {
    const response = await fetch(mcp.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const body = (await response.json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, any> } }> }
    }
    return body.result.tools.find((tool) => tool.name === 'spawn_worker')!.inputSchema
  }

  it('names each field written in the wrong place and where it belongs', async () => {
    const mcp = await serve()
    try {
      const refused = await callTool(mcp, 'spawn_worker', {
        profile: {
          ...executable,
          instructions: ['work'],
          successorOf: 'w0',
          model: { ...executable.model, credentialSource: 'subscription' },
          resources: { files: [{ kind: 'inline', name: 'brief.md', path: 'brief.md' }] },
        },
        task: 'go',
      })
      expect(refused.error).toBe('invalid-profile')
      expectReason(refused, /instructions belongs at profile\.prompt\.instructions/)
      expectReason(refused, /successorOf is a spawn_worker argument: pass it beside profile/)
      expectReason(
        refused,
        /model\.credentialSource belongs at profile\.model\.metadata\.credentialSource/,
      )
      expectReason(refused, /each resources\.files entry is \{ path, resource \}/)
      expect(refused.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'model', fix: expect.stringContaining('metadata') }),
        ]),
      )
    } finally {
      await mcp.close()
    }
  })

  it('states one budget sum, what is free now, and what running workers hold apart from it', async () => {
    // reservation-wait.test.ts's oversized spawn: 482,037 free and 500,000 held by a running worker.
    const short = { channel: 'tokens' as const, requested: 2_000_000, free: 482_037, held: 500_000 }
    const scope = {
      ...mockScope(),
      spawn: () => ({
        ok: false as const,
        reason: 'budget-exhausted' as const,
        shortfalls: [short],
      }),
    } as unknown as Scope<unknown>
    const mcp = await serve({ scope })
    try {
      const refused = await callTool(mcp, 'spawn_worker', {
        profile: executable,
        task: 'go',
        budget: { maxTokens: 2_000_000 },
      })
      expect(refused.error).toBe('budget-exhausted')
      const reason = expectReason(refused, /tokens has 482037 free now/)
      expect(reason).toMatch(/ask for well under 482037/)
      expect(reason).toMatch(
        /500000 more is reserved by your workers and returns to the pool only as each settles/,
      )
      // free + held is no sum a spawn can get: a fresh spawn never waits for a refund.
      expect(reason).not.toMatch(/982037/)
    } finally {
      await mcp.close()
    }
  })

  it('says a workspace that cannot answer for now is temporary, and when to call again', async () => {
    const mcp = await serve({
      spawnResourceReader: {
        describe: 'the manager box',
        read: async () => ({
          ok: false as const,
          reason: 'path brief.md: The sandbox host is restarting its agent; retry shortly.',
          temporary: { retryAfterMs: 30_000 },
        }),
      },
    })
    try {
      const refused = await callTool(mcp, 'spawn_worker', {
        profile: {
          ...executable,
          resources: {
            files: [
              {
                path: 'brief.md',
                resource: { kind: 'inline', name: 'brief.md', path: 'brief.md' },
              },
            ],
          },
        },
        task: 'go',
      })
      expect(refused).toMatchObject({ error: 'workspace-unavailable', retryAfterMs: 30_000 })
      expectReason(
        refused,
        /This is temporary and nothing is wrong with the profile: call spawn_worker again unchanged in about 30 s/,
      )
    } finally {
      await mcp.close()
    }
  })

  it('offers no machine argument where no machine is admitted, and says so if one is sent', async () => {
    const mcp = await serve({
      preflightSpawn: resourceSpawnPreflight(undefined),
      spawnCeilings: { maxWorkerResources: {} },
    })
    try {
      expect(Object.keys((await listed(mcp)).properties)).not.toContain('resources')
      const refused = await callTool(mcp, 'spawn_worker', {
        profile: executable,
        task: 'go',
        resources: { memoryMb: 32_768 },
      })
      expect(refused.error).toBe('preflight-refused')
      expectReason(
        refused,
        /memoryMb=32768: this run admits no machine request .* call spawn_worker again without resources/,
      )
    } finally {
      await mcp.close()
    }
  })

  it('offers no maxUsd where the run has no dollar limit', async () => {
    const scope = {
      ...mockScope(),
      budget: { tokensLeft: 10, usdLeft: 0, deadlineMs: 0, reservedTokens: 0, usdCapped: false },
    } as unknown as Scope<unknown>
    const mcp = await serve({ scope })
    try {
      const budget = (await listed(mcp)).properties.budget
      expect(Object.keys(budget.properties)).not.toContain('maxUsd')
      expect(budget.description).toMatch(/no dollar limit/)
    } finally {
      await mcp.close()
    }
    const capped = await serve()
    try {
      expect(Object.keys((await listed(capped)).properties.budget.properties)).toContain('maxUsd')
    } finally {
      await capped.close()
    }
  })

  it('records a refused call as refused, not as a success', async () => {
    const timings: Array<{ tool: string; ok: boolean; refused?: string }> = []
    const mcp = await serve({
      onEvent: (event) => {
        if (event.type === 'tool-timing') timings.push(event.call)
      },
    })
    try {
      await callTool(mcp, 'spawn_worker', { profile: { ...executable, task: 'x' }, task: 'go' })
      await callTool(mcp, 'spawn_worker', { profile: executable, task: 'go' })
      expect(timings).toEqual([
        expect.objectContaining({ tool: 'spawn_worker', ok: false, refused: 'invalid-profile' }),
        expect.objectContaining({ tool: 'spawn_worker', ok: true }),
      ])
      expect(timings[1]).not.toHaveProperty('refused')
    } finally {
      await mcp.close()
    }
  })
})
