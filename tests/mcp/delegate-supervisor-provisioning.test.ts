import { describe, expect, it } from 'vitest'
import { resolveDelegateSupervisor } from '../../src/mcp/delegate-supervisor-provisioning'
import type { SandboxClient } from '../../src/runtime'

const stubClient = {} as SandboxClient

const exactEnv = {
  MCP_ENABLE_DELEGATE: '1',
  MCP_SUPERVISOR_MODEL: 'brain-model',
  MCP_SUPERVISOR_ROUTER_BASE_URL: 'https://router.example.com',
  MCP_SUPERVISOR_ROUTER_KEY: 'router-key',
} as unknown as NodeJS.ProcessEnv

describe('resolveDelegateSupervisor', () => {
  it('returns undefined when delegate is not opted in', () => {
    expect(resolveDelegateSupervisor(stubClient, {} as NodeJS.ProcessEnv)).toBeUndefined()
  })

  it('requires the dedicated supervisor model and router connection', () => {
    for (const missing of [
      'MCP_SUPERVISOR_MODEL',
      'MCP_SUPERVISOR_ROUTER_BASE_URL',
      'MCP_SUPERVISOR_ROUTER_KEY',
    ] as const) {
      const env = { ...exactEnv }
      delete env[missing]
      expect(() => resolveDelegateSupervisor(stubClient, env)).toThrow(missing)
    }
  })

  it('does not revive model, key, URL, or harness choices from legacy environment aliases', () => {
    expect(() =>
      resolveDelegateSupervisor(stubClient, {
        MCP_ENABLE_DELEGATE: '1',
        MCP_SUPERVISOR_ROUTER_BASE_URL: 'https://router.example.com',
        MCP_SUPERVISOR_ROUTER_KEY: 'router-key',
        TANGLE_ROUTER_MODEL: 'legacy-model',
        WORKER_MODEL: 'legacy-worker-model',
      } as NodeJS.ProcessEnv),
    ).toThrow('MCP_SUPERVISOR_MODEL')

    expect(() =>
      resolveDelegateSupervisor(stubClient, {
        MCP_ENABLE_DELEGATE: '1',
        MCP_SUPERVISOR_MODEL: 'brain-model',
        MCP_SUPERVISOR_ROUTER_BASE_URL: 'https://router.example.com',
        OPENAI_API_KEY: 'legacy-key',
        TANGLE_API_KEY: 'control-key',
      } as NodeJS.ProcessEnv),
    ).toThrow('MCP_SUPERVISOR_ROUTER_KEY')

    const options = resolveDelegateSupervisor(stubClient, {
      ...exactEnv,
      MCP_DELEGATE_WORKER_HARNESS: 'codex',
    } as NodeJS.ProcessEnv)
    expect(options?.backend).not.toHaveProperty('harness')
  })
})
