import { afterEach, describe, expect, it, vi } from 'vitest'
import { routerChatWithTools, routerChatWithUsage } from './router-client'

// The completion-transport injection seam (`RouterConfig.complete`): when present, the chat
// clients call it with the OpenAI request body and parse what it returns, INSTEAD of `fetch`-ing
// the router. The offline-benchmark path — a deterministic in-process responder, no network.

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('RouterConfig.complete — the injected completion transport', () => {
  it('routerChatWithUsage uses `complete` and never touches fetch', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const complete = vi.fn(async (body: Record<string, unknown>) => {
      // The body is the OpenAI request the client built — assert it threaded the model + messages.
      expect(body.model).toBe('deepseek-v4-flash')
      expect(body.messages).toEqual([{ role: 'user', content: 'hi' }])
      expect(body).not.toHaveProperty('max_tokens')
      return {
        choices: [{ message: { content: 'pong' } }],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      }
    })
    const res = await routerChatWithUsage(
      {
        routerBaseUrl: 'http://router.test/v1',
        routerKey: 'k',
        model: 'deepseek-v4-flash',
        complete,
      },
      [{ role: 'user', content: 'hi' }],
    )
    expect(res.content).toBe('pong')
    expect(res.usage).toEqual({ input: 7, output: 3 })
    expect(res.transportAttempts).toBe(1)
    expect(complete).toHaveBeenCalledOnce()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('routerChatWithTools uses `complete` (with tool_calls) and never touches fetch', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const complete = vi.fn(async (body: Record<string, unknown>) => {
      expect(body.tools).toHaveLength(1)
      return {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: 'c1', function: { name: 'increment', arguments: '{}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }
    })
    const res = await routerChatWithTools(
      {
        routerBaseUrl: 'http://router.test/v1',
        routerKey: 'k',
        model: 'deepseek-v4-flash',
        complete,
      },
      [{ role: 'user', content: 'go' }],
      [{ type: 'function', function: { name: 'increment', parameters: { type: 'object' } } }],
    )
    expect(res.toolCalls).toEqual([{ id: 'c1', name: 'increment', arguments: '{}' }])
    expect(res.usage).toEqual({ input: 5, output: 2 })
    expect(res.transportAttempts).toBe(1)
    expect(complete).toHaveBeenCalledOnce()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('buffered chat retries a thrown network failure and reports the exact attempt count', async () => {
    let calls = 0
    const idempotencyKeys: string[] = []
    const fetchSpy = vi.fn(async (_url: unknown, init: RequestInit) => {
      idempotencyKeys.push((init.headers as Record<string, string>)['idempotency-key'] ?? '')
      calls += 1
      if (calls === 1) throw new TypeError('fetch failed: socket reset')
      return Response.json({
        choices: [{ message: { content: 'recovered' } }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await routerChatWithUsage(
      {
        routerBaseUrl: 'http://router.test/v1',
        routerKey: 'k',
        model: 'deepseek-v4-flash',
        retry: {
          maxAttempts: 2,
          initialBackoffMs: 0,
          maxBackoffMs: 0,
          jitter: 0,
          requestTimeoutMs: 0,
        },
      },
      [{ role: 'user', content: 'recover' }],
    )

    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(idempotencyKeys[0]).toMatch(/^idem_/u)
    expect(idempotencyKeys).toEqual([idempotencyKeys[0], idempotencyKeys[0]])
    expect(result.transportAttempts).toBe(2)
    expect(result.content).toBe('recovered')
  })

  it('keeps a caller-supplied logical-call id authoritative across retries', async () => {
    const seen: string[] = []
    let calls = 0
    const complete = vi.fn(
      async (
        _body: Record<string, unknown>,
        request?: { headers: Readonly<Record<string, string>> },
      ) => {
        seen.push(request?.headers['idempotency-key'] ?? '')
        calls += 1
        if (calls === 1) throw new TypeError('fetch failed: accepted response lost')
        return { choices: [{ message: { content: 'recovered' } }] }
      },
    )

    await routerChatWithUsage(
      {
        routerBaseUrl: 'http://router.test/v1',
        routerKey: 'k',
        model: 'deepseek-v4-flash',
        complete,
        retry: {
          maxAttempts: 2,
          initialBackoffMs: 0,
          maxBackoffMs: 0,
          jitter: 0,
          requestTimeoutMs: 0,
        },
      },
      [{ role: 'user', content: 'recover' }],
      { callId: 'trusted-call-1' },
    )

    expect(seen).toEqual(['trusted-call-1', 'trusted-call-1'])
  })

  it('fails loud with the final network cause after the configured attempts are exhausted', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new TypeError('fetch failed: connection refused')
    })
    vi.stubGlobal('fetch', fetchSpy)

    await expect(
      routerChatWithUsage(
        {
          routerBaseUrl: 'http://router.test/v1',
          routerKey: 'k',
          model: 'deepseek-v4-flash',
          retry: {
            maxAttempts: 2,
            initialBackoffMs: 0,
            maxBackoffMs: 0,
            jitter: 0,
            requestTimeoutMs: 0,
          },
        },
        [{ role: 'user', content: 'cannot connect' }],
      ),
    ).rejects.toThrow(/router network failure: fetch failed: connection refused/u)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('enforces the per-attempt header timeout and retries the timed-out request', async () => {
    let calls = 0
    const fetchSpy = vi.fn(async (_url: unknown, init: { signal?: AbortSignal }) => {
      calls += 1
      if (calls === 1) {
        return new Promise<never>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('aborted')),
            { once: true },
          )
        })
      }
      return Response.json({ choices: [{ message: { content: 'after timeout' } }] })
    })
    vi.stubGlobal('fetch', fetchSpy)

    const result = await routerChatWithUsage(
      {
        routerBaseUrl: 'http://router.test/v1',
        routerKey: 'k',
        model: 'deepseek-v4-flash',
        retry: {
          maxAttempts: 2,
          initialBackoffMs: 0,
          maxBackoffMs: 0,
          jitter: 0,
          requestTimeoutMs: 10,
        },
      },
      [{ role: 'user', content: 'timeout once' }],
    )

    expect(result.content).toBe('after timeout')
    expect(result.transportAttempts).toBe(2)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('sends the total completion ceiling as max_completion_tokens beside max_tokens', async () => {
    // A reasoning model can spend a whole `max_tokens` budget on hidden thinking, so the two
    // ceilings must reach the provider as two different fields.
    const seen: Array<Record<string, unknown>> = []
    const complete = async (body: Record<string, unknown>) => {
      seen.push(body)
      return { choices: [{ message: { content: 'done' } }] }
    }
    await routerChatWithUsage(
      {
        routerBaseUrl: 'http://router.test/v1',
        routerKey: 'k',
        model: 'glm-5.2',
        complete,
        maxTokens: 8,
        maxCompletionTokens: 256,
      },
      [{ role: 'user', content: 'bounded' }],
    )
    expect(seen[0]).toMatchObject({ max_tokens: 8, max_completion_tokens: 256 })
  })

  it('accepts multimodal messages and provider fields without letting extras replace canonical fields', async () => {
    const content = [
      { type: 'text', text: 'describe this image' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
    ]
    const complete = vi.fn(async (body: Record<string, unknown>) => {
      expect(body).toMatchObject({
        model: 'deepseek-v4-flash',
        messages: [{ role: 'user', content }],
        temperature: 0.4,
        max_tokens: 32_768,
        seed: 7,
        thinking: { type: 'enabled' },
      })
      return { choices: [{ message: { content: 'image' } }] }
    })

    await routerChatWithUsage(
      {
        routerBaseUrl: 'http://router.test/v1',
        routerKey: 'k',
        model: 'deepseek-v4-flash',
        complete,
      },
      [{ role: 'user', content }],
      {
        temperature: 0.4,
        maxTokens: 32_768,
        seed: 7,
        extraBody: {
          model: 'must-not-win',
          messages: [],
          temperature: 999,
          max_tokens: 1,
          thinking: { type: 'enabled' },
        },
      },
    )
    expect(complete).toHaveBeenCalledOnce()
  })

  it('refuses a plain-completion toolChoice other than none instead of dropping it', async () => {
    const complete = vi.fn(async () => ({ choices: [{ message: { content: 'never' } }] }))
    await expect(
      routerChatWithUsage(
        {
          routerBaseUrl: 'http://router.test/v1',
          routerKey: 'k',
          model: 'deepseek-v4-flash',
          complete,
        },
        [{ role: 'user', content: 'text only please' }],
        // A widened value a JavaScript caller could still pass; the type admits only 'none'.
        { toolChoice: 'auto' as never },
      ),
    ).rejects.toThrow(/toolChoice "auto" is not carryable without tools/u)
    expect(complete).not.toHaveBeenCalled()
  })
})

describe('reasoning-aware parsing and reasoning_effort forwarding', () => {
  const cfg = (complete: (body: Record<string, unknown>) => Promise<unknown>) => ({
    routerBaseUrl: 'http://router.test/v1',
    routerKey: 'k',
    model: 'qwen/qwen3-32b',
    complete,
  })

  it('splits OpenRouter-style separate reasoning field from content', async () => {
    const complete = async () => ({
      choices: [{ message: { content: 'ABSTAIN', reasoning: 'taskFamilyMatches is false...' } }],
    })
    const res = await routerChatWithUsage(cfg(complete), [{ role: 'user', content: 'route' }])
    expect(res.content).toBe('ABSTAIN')
    expect(res.reasoning).toBe('taskFamilyMatches is false...')
  })

  it('strips Groq-style inline <think> block out of content into reasoning', async () => {
    // Before the split, a single-token parser reading content saw the reasoning prose
    // (which quotes both option tokens) and misread the decision — the same model
    // looked broken on Groq and fine on OpenRouter.
    const complete = async () => ({
      choices: [
        {
          message: {
            content:
              '<think>\nShould I EXECUTE_AUDIT? taskFamilyMatches is false, so no.\n</think>\n\nABSTAIN',
          },
        },
      ],
    })
    const res = await routerChatWithUsage(cfg(complete), [{ role: 'user', content: 'route' }])
    expect(res.content).toBe('ABSTAIN')
    expect(res.reasoning).toContain('taskFamilyMatches is false')
  })
})
