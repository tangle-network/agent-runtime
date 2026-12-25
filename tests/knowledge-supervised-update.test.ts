import { describe, expect, it } from 'vitest'
import { runSupervisedKnowledgeUpdate } from '../src/knowledge'
import type { SupervisorProfile } from '../src/runtime/supervise/supervisor-agent'
import type { SupervisedResult } from '../src/runtime/supervise/types'

const supervisorProfile: SupervisorProfile = {
  name: 'knowledge-research-supervisor',
  harness: 'cli-base',
  model: { provider: 'test-provider', default: 'test-supervisor' },
}

describe('knowledge supervisor integration', () => {
  it('reports a stopped supervisor as an unapplied KB update', async () => {
    const result = await runSupervisedKnowledgeUpdate({
      root: '/kb/base',
      goal: 'blocked goal',
      readiness: () => false,
      budget: { maxIterations: 2, maxTokens: 1000 },
      supervisorProfile,
      runSupervised: async () =>
        ({
          kind: 'no-winner',
          reason: 'budget-exhausted',
          tree: { nodes: [] },
          downCount: 0,
          spentTotal: { iterations: 1, tokens: { input: 1, output: 1 }, usd: 0, ms: 1 },
        }) as unknown as SupervisedResult<unknown>,
    })

    expect(result.applied).toBe(false)
    expect(result.summary).toContain('budget-exhausted')
  })
})
