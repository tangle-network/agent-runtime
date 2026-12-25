import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getModels,
  type ModelInfo,
  resolveChatModel,
  resolveRouterBaseUrl,
  validateChatModelId,
} from './model-resolution'

const catalog: ModelInfo[] = [
  { id: 'claude-sonnet-4-6', name: 'Sonnet' },
  { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' },
]
const loadModels = async () => catalog

describe('resolveRouterBaseUrl', () => {
  it('prefers TANGLE_ROUTER_URL and strips a trailing /v1 + slash', () => {
    expect(resolveRouterBaseUrl({ TANGLE_ROUTER_URL: 'https://r.example.com/v1/' })).toBe(
      'https://r.example.com',
    )
  })
})

describe('resolveChatModel — precedence', () => {
  it('takes the first candidate carrying a non-blank model', () => {
    expect(
      resolveChatModel(
        [
          { source: 'request', model: '  ' },
          { source: 'workspace', model: 'opus' },
          { source: 'env', model: 'sonnet' },
        ],
        { source: 'default', model: 'gpt-4o' },
      ),
    ).toEqual({ source: 'workspace', model: 'opus' })
  })
})

describe('validateChatModelId — fail-closed admission', () => {
  it('accepts an id present in the router catalog', async () => {
    expect(await validateChatModelId('claude-sonnet-4-6', { loadModels })).toEqual({
      succeeded: true,
      value: 'claude-sonnet-4-6',
    })
  })

  it('accepts the provider/id form for a catalog model', async () => {
    expect(await validateChatModelId('openai/gpt-4o', { loadModels })).toEqual({
      succeeded: true,
      value: 'openai/gpt-4o',
    })
  })

  it('rejects an id absent from catalog + allowlist', async () => {
    const result = await validateChatModelId('ghost-model', { loadModels })
    expect(result.succeeded).toBe(false)
    if (!result.succeeded) expect(result.error).toMatch(/not available/)
  })

  it('fails closed when the catalog cannot be fetched', async () => {
    const result = await validateChatModelId('ghost-model', {
      loadModels: async () => {
        throw new Error('router down')
      },
    })
    expect(result.succeeded).toBe(false)
    if (!result.succeeded) expect(result.error).toMatch(/Could not validate/)
  })
})

describe('getModels', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('throws on a non-2xx response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 503 })),
    )
    await expect(getModels('https://r.example.com')).rejects.toThrow(/503/)
  })
})
