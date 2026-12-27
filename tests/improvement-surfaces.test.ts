import {
  type AgentProfile,
  agentProfileDiffSchema,
  agentProfileSchema,
  applyAgentProfileDiff,
  canonicalAgentProfileDigest,
  defineInlineResource,
} from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import {
  canonicalCandidateBytes,
  canonicalCandidateDigest,
  embeddedCandidateArtifact,
} from '../src/candidate-execution/digest'
import { agentCandidateProfileAsAgentProfile } from '../src/candidate-execution/profile'
import {
  AGENT_IMPROVEMENT_PROFILE_SURFACES,
  type AgentImprovementProfileSurface,
  agentImprovementProfileDiffs,
  agentImprovementProfileSurfaceDigest,
  agentImprovementProfileSurfaceInput,
  agentImprovementTargetInput,
  agentImprovementTargetProfileDiffs,
  profileImprovementChangedSurfaces,
} from '../src/intelligence/improvement-surfaces'
import { candidateBundle, redigestCandidateBundle } from './helpers/candidate-execution-fixture'

describe('agent improvement profile delivery', () => {
  it('matches experiment inputs and digests for all six populated profile surfaces', () => {
    const base = candidateBundle()
    const skill = candidateInlineResource('measured.SKILL.md', 'Measured skill')
    const tool = candidateInlineResource('read.tool.md', 'Use Read')
    const agent = candidateInlineResource('reviewer.md', 'Review instructions')
    const bundle = redigestCandidateBundle(base, {
      profile: {
        ...base.profile,
        prompt: { systemPrompt: 'Measured prompt', instructions: ['Return citations'] },
        tools: { Read: true },
        mcp: {
          docs: {
            transport: 'stdio',
            command: 'node',
            args: [{ kind: 'public', value: 'docs-server.js' }],
          },
        },
        hooks: {
          Stop: [
            {
              executable: 'node',
              args: [{ kind: 'public', value: 'check.mjs' }],
              blocking: true,
            },
          ],
        },
        subagents: { reviewer: { prompt: 'Review the result' } },
        resources: {
          failOnError: true,
          skills: [skill],
          tools: [tool],
          agents: [agent],
        },
      },
    })
    const measured = agentCandidateProfileAsAgentProfile(bundle.profile)
    const profileWithUnrelatedFields: AgentProfile = {
      ...measured,
      name: 'different-product-name',
      description: 'Ignored by profile-deliverable target state.',
      metadata: { tenant: 'tenant-1' },
      resources: {
        ...measured.resources,
        files: [
          {
            path: 'context.txt',
            resource: defineInlineResource('context.txt', 'Unrelated file'),
          },
        ],
        commands: [defineInlineResource('command.md', 'Unrelated command')],
        instructions: 'Unrelated memory instructions',
      },
    }
    const expectedInputs = {
      prompt: { prompt: measured.prompt ?? null },
      skills: measured.resources?.skills ?? null,
      tools: {
        tools: measured.tools ?? null,
        resources: measured.resources?.tools ?? null,
      },
      mcp: measured.mcp ?? null,
      hooks: measured.hooks ?? null,
      subagents: {
        subagents: measured.subagents ?? null,
        resources: measured.resources?.agents ?? null,
      },
    } satisfies Record<AgentImprovementProfileSurface, unknown>

    for (const surface of AGENT_IMPROVEMENT_PROFILE_SURFACES) {
      const expected = agentImprovementTargetInput(bundle, surface)
      expect(expected).toEqual(expectedInputs[surface])
      expect(agentImprovementProfileSurfaceInput(profileWithUnrelatedFields, surface)).toEqual(
        expected,
      )
      expect(agentImprovementProfileSurfaceDigest(profileWithUnrelatedFields, surface)).toBe(
        canonicalCandidateDigest(expected),
      )
    }
  })

  it('replaces tool, MCP, hook, and subagent maps exactly', () => {
    const diffs = [
      {
        surface: 'tools',
        desiredInput: {
          tools: { Read: true },
          resources: [defineInlineResource('read.tool.md', 'Use Read')],
        },
      },
      {
        surface: 'mcp',
        // Interface >=0.40: MCP args entries are AgentProfileConfigValue objects.
        desiredInput: {
          docs: { command: 'node', args: [{ kind: 'public', value: 'docs-server.js' }] },
        },
      },
      {
        surface: 'hooks',
        desiredInput: { Stop: [{ command: 'echo done' }] },
      },
      {
        surface: 'subagents',
        desiredInput: {
          subagents: { reviewer: { prompt: 'Review the result' } },
          resources: [defineInlineResource('reviewer.md', 'Review instructions')],
        },
      },
    ] as const
    const base: AgentProfile = {
      name: 'support-agent',
      tools: { Bash: true },
      mcp: { old: { command: 'old-server' } },
      hooks: { Stop: [{ command: 'echo old' }] },
      subagents: { old: { prompt: 'Old prompt' } },
      resources: {
        skills: [defineInlineResource('preserved.SKILL.md', 'Preserved skill')],
        tools: [defineInlineResource('old.tool.md', 'Old tool')],
        agents: [defineInlineResource('old-agent.md', 'Old agent')],
      },
    }
    const applied = diffs
      .flatMap((target) => agentImprovementTargetProfileDiffs(target, { id: 'activation' }))
      .reduce((profile, diff) => applyAgentProfileDiff(profile, diff), base)

    expect(applied.tools).toEqual({ Read: true })
    expect(applied.mcp).toEqual({
      docs: { command: 'node', args: [{ kind: 'public', value: 'docs-server.js' }] },
    })
    expect(applied.hooks).toEqual({ Stop: [{ command: 'echo done' }] })
    expect(applied.subagents).toEqual({ reviewer: { prompt: 'Review the result' } })
    expect(applied.resources?.tools).toEqual([defineInlineResource('read.tool.md', 'Use Read')])
    expect(applied.resources?.agents).toEqual([
      defineInlineResource('reviewer.md', 'Review instructions'),
    ])
    expect(applied.resources?.skills).toEqual([
      defineInlineResource('preserved.SKILL.md', 'Preserved skill'),
    ])
  })

  it('derives granular profile surfaces plus exact complete-profile authority', () => {
    const baseline: AgentProfile = {
      name: 'support-agent',
      prompt: { systemPrompt: 'Old prompt' },
      tools: { Bash: true },
      mcp: { old: { command: 'old-server' } },
      hooks: { Stop: [{ command: 'echo old' }] },
      subagents: { old: { prompt: 'Old subagent' } },
      resources: {
        skills: [defineInlineResource('old.SKILL.md', 'Old skill')],
        tools: [defineInlineResource('old.tool.md', 'Old tool')],
        agents: [defineInlineResource('old.md', 'Old subagent instructions')],
      },
    }
    const candidate: AgentProfile = {
      ...baseline,
      prompt: { systemPrompt: 'Measured prompt' },
      resources: {
        skills: [defineInlineResource('measured.SKILL.md', 'Use the evidence first')],
        tools: baseline.resources?.tools,
        agents: baseline.resources?.agents,
      },
    }
    const changes = agentImprovementProfileDiffs(baseline, candidate, { id: 'profile-change' })
    const applied = changes.reduce(
      (profile, change) => applyAgentProfileDiff(profile, change),
      baseline,
    )

    expect(agentProfileSchema.parse(applied)).toEqual(agentProfileSchema.parse(candidate))
    expect(profileImprovementChangedSurfaces(changes)).toEqual(['prompt', 'skills'])
    const completeCandidate: AgentProfile = {
      name: 'complete-agent',
      description: 'Exercises the complete profile transition.',
      version: '2.0.0',
      tags: ['research', 'review'],
      prompt: { systemPrompt: 'Measured prompt', instructions: ['Report evidence.'] },
      model: {
        default: 'provider/model',
        small: 'provider/small-model',
        provider: 'provider',
        reasoningEffort: 'high',
        metadata: { route: 'research' },
      },
      harness: 'codex',
      permissions: { shell: 'deny', files: { read: 'allow', write: 'ask' } },
      tools: { Read: true, Bash: false },
      mcp: {
        docs: {
          transport: 'stdio',
          command: 'node',
          cwd: 'tools',
          enabled: true,
        },
      },
      connections: [{ connectionId: 'docs', capabilities: ['read'] }],
      subagents: {
        reviewer: {
          description: 'Checks the result.',
          prompt: 'Review before answering',
          model: 'provider/model',
          tools: { Read: true },
          permissions: { shell: 'deny' },
          maxSteps: 4,
          metadata: { specialty: 'critic' },
        },
      },
      resources: {
        failOnError: true,
        files: [
          {
            path: 'context.md',
            resource: defineInlineResource('context.md', 'Research context'),
          },
        ],
        tools: [defineInlineResource('read.tool.md', 'Use Read')],
        skills: [defineInlineResource('measured.SKILL.md', 'Use the evidence first')],
        agents: [defineInlineResource('reviewer.md', 'Review instructions')],
        commands: [defineInlineResource('research.md', 'Run the research workflow')],
        instructions: defineInlineResource('instructions.md', 'Keep an audit trail'),
      },
      hooks: {
        Stop: [
          {
            command: 'node check.mjs',
            timeoutMs: 1_000,
            blocking: true,
            matcher: 'complete',
          },
        ],
      },
      modes: {
        review: {
          description: 'Review mode.',
          model: 'provider/model',
          prompt: 'Review only.',
          tools: { Read: true },
          permissions: { shell: 'deny' },
          metadata: { depth: 'deep' },
        },
      },
      confidential: { tee: 'tdx', sealed: true },
      metadata: { tenant: 'research' },
      extensions: { codex: { feature: true } },
    }
    const completeChanges = agentImprovementProfileDiffs(baseline, completeCandidate, {
      id: 'complete-profile-change',
    })
    const completeApplied = completeChanges.reduce(
      (profile, change) => applyAgentProfileDiff(profile, change),
      baseline,
    )

    expect(agentProfileSchema.parse(completeApplied)).toEqual(
      agentProfileSchema.parse(completeCandidate),
    )
    expect(profileImprovementChangedSurfaces(completeChanges)).toEqual([
      'prompt',
      'skills',
      'tools',
      'mcp',
      'hooks',
      'subagents',
      'agent-profile',
    ])
  })

  it('omits unchanged external resources from a complete-profile change', () => {
    const externalSkill = {
      kind: 'github' as const,
      repository: 'owner/research-agents',
      path: 'skills/research/SKILL.md',
      ref: '0123456789abcdef',
    }
    const baseline: AgentProfile = {
      name: 'researcher',
      model: { default: 'provider/old-model' },
      resources: { failOnError: true, skills: [externalSkill] },
    }
    const candidate: AgentProfile = {
      ...baseline,
      model: { default: 'provider/new-model', reasoningEffort: 'high' },
    }
    const changes = agentImprovementProfileDiffs(baseline, candidate, {
      id: 'model-only-change',
    })

    expect(changes).toMatchObject([
      { remove: { model: true } },
      { set: { model: candidate.model } },
    ])
    for (const change of changes) {
      expect(change.set?.resources).toBeUndefined()
      expect(change.remove?.resources).toBeUndefined()
    }
    expect(
      changes.reduce((profile, change) => applyAgentProfileDiff(profile, change), baseline),
    ).toEqual(candidate)
    expect(profileImprovementChangedSurfaces(changes)).toEqual(['agent-profile'])
  })

  for (const resource of ['skills'] as const) {
    it.each(['replace', 'remove'] as const)(
      `reproduces knowledge %s alongside changed ${resource} resources`,
      (operation) => {
        const previousKnowledge = [
          { sourceId: 'docs', generation: `kg_${'a'.repeat(64)}` },
          { sourceId: 'retired', generation: `kg_${'b'.repeat(64)}` },
        ]
        const nextKnowledge = [{ sourceId: 'docs', generation: `kg_${'c'.repeat(64)}` }]
        const baseline: AgentProfile = {
          name: 'researcher',
          resources: {
            failOnError: true,
            instructions: 'Preserve the audit trail',
            [resource]: [defineInlineResource('old.md', 'Old resource')],
            ...(operation === 'add' ? {} : { knowledge: previousKnowledge }),
          },
        }
        const candidate: AgentProfile = {
          name: baseline.name,
          resources: {
            failOnError: true,
            instructions: baseline.resources?.instructions,
            [resource]: [defineInlineResource('new.md', 'Measured resource')],
            ...(operation === 'remove'
              ? {}
              : { knowledge: operation === 'empty' ? [] : nextKnowledge }),
          },
        }
        const baselineDigest = canonicalAgentProfileDigest(baseline)
        const changes = agentImprovementProfileDiffs(baseline, candidate, {
          id: `knowledge-${operation}-with-${resource}`,
        })
        const applied = changes.reduce(
          (profile, change) => applyAgentProfileDiff(profile, change),
          baseline,
        )

        expect(changes).toHaveLength(2)
        expect(changes[0]?.remove).toEqual({
          resources: { [resource]: true, knowledge: true },
        })
        expect(changes[1]?.set).toEqual({
          resources: {
            [resource]: candidate.resources?.[resource],
            ...(operation === 'remove' ? {} : { knowledge: candidate.resources?.knowledge }),
          },
        })
        expect(applied).toEqual(candidate)
        expect(canonicalAgentProfileDigest(applied)).toBe(canonicalAgentProfileDigest(candidate))
        expect(canonicalAgentProfileDigest(baseline)).toBe(baselineDigest)
        expect(profileImprovementChangedSurfaces(changes)).toEqual([resource, 'agent-profile'])
      },
    )
  }

  for (const sibling of ['files', 'tools', 'skills', 'agents', 'commands'] as const) {
  }

  it('preserves own data keys in complete-profile metadata and provenance', () => {
    const metadata = JSON.parse(
      '{"__proto__":{"retained":true},"constructor":"own","prototype":"data"}',
    )
    const candidate: AgentProfile = { metadata, extensions: { boundary: metadata } }
    const changes = agentImprovementProfileDiffs({}, candidate, {
      id: 'own-data',
      metadata,
    })
    const applied = changes.reduce(applyAgentProfileDiff, {})
    expect(applied).toEqual(candidate)
    expect(canonicalAgentProfileDigest(applied)).toBe(canonicalAgentProfileDigest(candidate))
    for (const change of changes) {
      expect(Object.hasOwn(change.metadata ?? {}, '__proto__')).toBe(true)
      expect(change.metadata).toEqual({ ...metadata, surface: 'agent-profile' })
    }
    expect(Object.hasOwn(applied.metadata ?? {}, '__proto__')).toBe(true)
    expect(Object.hasOwn(Object.prototype, 'retained')).toBe(false)
  })

  it('preserves canonical durable bytes for historical member ordering', () => {
    const historical = [
      agentProfileDiffSchema.parse({
        kind: 'agent-profile-diff',
        id: 'stable:agent-profile:reset',
        title: 'Reset changed agent profile fields',
        remove: { metadata: true },
        metadata: { surface: 'agent-profile' },
      }),
      agentProfileDiffSchema.parse({
        kind: 'agent-profile-diff',
        id: 'stable:agent-profile:set',
        title: 'Set changed agent profile fields',
        set: { metadata: { z: 1, a: 2 } },
        metadata: { surface: 'agent-profile' },
      }),
    ]
    const storedJson = JSON.stringify(historical)
    const candidate: AgentProfile = { metadata: { z: 1, a: 2 } }
    const changes = agentImprovementProfileDiffs({}, candidate, { id: 'stable' })
    expect(canonicalCandidateBytes(changes)).toEqual(canonicalCandidateBytes(historical))
    expect(canonicalCandidateDigest({ kind: 'apply-change', changes })).toBe(
      canonicalCandidateDigest({ kind: 'apply-change', changes: historical }),
    )
    expect(historical.reduce(applyAgentProfileDiff, {})).toEqual(candidate)
    expect(JSON.stringify(historical)).toBe(storedJson)
  })

  it('rejects input that does not match Runtime surface shape', () => {
    expect(() =>
      agentImprovementTargetProfileDiffs(
        {
          surface: 'prompt',
          desiredInput: { prompt: null, substituted: true },
        },
        { id: 'activation' },
      ),
    ).toThrow(/must contain exactly/)

    const undefinedInputs = [
      { surface: 'skills', desiredInput: undefined },
      { surface: 'tools', desiredInput: { tools: undefined, resources: null } },
      { surface: 'mcp', desiredInput: undefined },
      { surface: 'hooks', desiredInput: undefined },
      {
        surface: 'subagents',
        desiredInput: { subagents: null, resources: undefined },
      },
    ] as const
    for (const input of undefinedInputs) {
      expect(() => agentImprovementTargetProfileDiffs(input, { id: 'activation' })).toThrow(
        /must not be undefined/,
      )
    }
  })
})

function candidateInlineResource(name: string, content: string) {
  const artifact = embeddedCandidateArtifact(Buffer.from(content, 'utf8'))
  return {
    kind: 'inline' as const,
    name,
    content,
    sha256: artifact.sha256,
    byteLength: artifact.byteLength,
  }
}
