import type { AgentCandidateProfile, AgentProfile } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import {
  agentCandidateProfileAsAgentProfile,
  assertCandidateProfileBinding,
  assertCandidateProfileExecutionSupport,
  freezeGenericAgentCandidateProfile,
} from '../src/candidate-execution/profile'
import { ValidationError } from '../src/errors'

describe('candidate profile knowledge admission', () => {
  it('refuses knowledge pins rather than dropping them', () => {
    // Simulate a valid newer-peer field that the pinned development types do not yet expose.
    const profile = {
      resources: {
        knowledge: [{ sourceId: 'source', generation: `kg_${'a'.repeat(64)}` }],
        failOnError: false,
      },
    }
    const generic = profile as unknown as AgentProfile
    const candidate = profile as unknown as AgentCandidateProfile
    const stripped = { resources: { failOnError: true } } as AgentCandidateProfile
    // Older peers reject at parsing; newer peers must reject at conversion, never drop pins.
    expect(() => freezeGenericAgentCandidateProfile(generic)).toThrow()
    expect(() => assertCandidateProfileBinding(generic, stripped)).toThrow()
    expect(() => agentCandidateProfileAsAgentProfile(candidate)).toThrow(/owner-authorized/)
    expect(() => assertCandidateProfileExecutionSupport(candidate)).toThrow(/owner-authorized/)
  })
})

describe('candidate profile fields Sandbox cannot carry', () => {
  // Interface 5.3 admits these; the pinned development types do not expose them yet.
  // The packed consumer repeats this under the Interface the registry serves.
  const secretRef = { kind: 'secret-ref', key: 'example' }
  const cases = [
    {
      field: 'mcp.search.env.SEARCH_REGION (secret-ref)',
      profile: { mcp: { search: { command: 'search-mcp', env: { SEARCH_REGION: secretRef } } } },
    },
    {
      field: 'hooks.PreToolUse[0].args[0] (secret-ref)',
      profile: { hooks: { PreToolUse: [{ executable: 'audit', args: [secretRef] }] } },
    },
  ]
  for (const { field, profile } of cases) {
    it(`refuses ${field} by name instead of dropping it`, () => {
      const refusal = (convert: () => unknown) => {
        let thrown: unknown
        try {
          convert()
        } catch (error) {
          thrown = error
        }
        expect(thrown).toBeInstanceOf(ValidationError)
        expect((thrown as Error).message).toBe(
          `candidate profile field ${field} is refused: Sandbox's Interface 4.0.0 cannot carry it yet, and Runtime does not drop it`,
        )
      }
      const candidate = profile as unknown as AgentCandidateProfile
      // Generic hooks are commands, not executable/args, so only candidate profiles carry hook args.
      if (!field.startsWith('hooks.')) {
        const generic = profile as unknown as AgentProfile
        refusal(() => freezeGenericAgentCandidateProfile(generic))
        refusal(() => assertCandidateProfileBinding(generic, {} as AgentCandidateProfile))
      }
      refusal(() => agentCandidateProfileAsAgentProfile(candidate))
      refusal(() => assertCandidateProfileExecutionSupport(candidate))
    })
  }
})
