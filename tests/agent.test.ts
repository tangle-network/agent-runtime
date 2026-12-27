import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentManifestError, defineAgent, unimplementedAgentRun } from '../src/agent/define-agent'
import {
  createSurfaceImprovementProposer,
  type DraftPatchInput,
  type DraftPatchOutput,
} from '../src/agent/improvement-adapter'
import { resolveSubjectPath } from '../src/agent/surfaces'

// ── helpers ─────────────────────────────────────────────────────────

function makeAgentTree(root: string): void {
  mkdirSync(join(root, 'prompts'), { recursive: true })
  writeFileSync(join(root, 'prompts/intake.md'), '# intake\n\nOriginal intake section.\n')
  mkdirSync(join(root, 'tools/list_invoices'), { recursive: true })
  writeFileSync(join(root, 'tools/list_invoices/README.md'), '# list_invoices\n')
  mkdirSync(join(root, 'personas'), { recursive: true })
  writeFileSync(join(root, 'personas/w2-single.yaml'), 'id: w2-single\n')
  mkdirSync(join(root, '.agent-knowledge'), { recursive: true })
  writeFileSync(join(root, 'rubric.ts'), 'export const rubric = {}\n')
}

function f(
  id: string,
  subject: string | undefined,
  partial: Partial<import('@tangle-network/agent-eval').AnalystFinding> = {},
): import('@tangle-network/agent-eval').AnalystFinding {
  return {
    schema_version: '1.0.0',
    finding_id: id,
    analyst_id: 'improvement',
    produced_at: '2026-05-20T00:00:00Z',
    area: 'improvement',
    severity: 'high',
    claim: `${id} claim`,
    confidence: 0.9,
    evidence_refs: [],
    subject,
    ...partial,
  }
}

let tmpRoot: string

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'agent-runtime-substrate-'))
  makeAgentTree(tmpRoot)
})

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

// ── defineAgent ─────────────────────────────────────────────────────

describe('defineAgent', () => {
  it('throws AgentManifestError on missing required surface', () => {
    expect(() =>
      defineAgent({
        id: 'broken',
        repoRoot: tmpRoot,
        surfaces: {
          systemPrompt: 'prompts',
          tools: 'tools',
          rubric: 'does-not-exist.ts',
          knowledge: '.agent-knowledge',
          personas: 'personas',
        },
        rubric: { dimensions: [{ id: 'd1', weight: 1, score: () => 0 }] },
        runtime: { act: () => unimplementedAgentRun() },
        personas: async () => [],
        analystKinds: [],
        analyst: { model: 'claude-haiku-4-5' },
      }),
    ).toThrow(AgentManifestError)
  })

  it('throws when rubric weights sum to a clearly miscalibrated total', () => {
    expect(() =>
      defineAgent({
        id: 'mis-weighted',
        repoRoot: tmpRoot,
        surfaces: {
          systemPrompt: 'prompts',
          tools: 'tools',
          rubric: 'rubric.ts',
          knowledge: '.agent-knowledge',
          personas: 'personas',
        },
        rubric: {
          dimensions: [
            { id: 'd1', weight: 5, score: () => 1 },
            { id: 'd2', weight: 5, score: () => 1 },
          ],
        },
        runtime: { act: () => unimplementedAgentRun() },
        personas: async () => [],
        analystKinds: [],
        analyst: { model: 'claude-haiku-4-5' },
      }),
    ).toThrow(/sum to 10\.000/)
  })
})

// ── resolveSubjectPath ──────────────────────────────────────────────

describe('resolveSubjectPath', () => {
  const surfaces = {
    systemPrompt: 'prompts',
    tools: 'tools',
    rubric: 'rubric.ts',
    knowledge: '.agent-knowledge',
    personas: 'personas',
    rag: 'rag',
    skills: 'skills',
    mcp: 'mcp',
    hooks: 'hooks',
    subagents: 'agents',
    workflows: 'workflows',
    rolloutPolicy: 'rollout-policy.json',
    agentProfile: 'agent-profile.json',
    code: 'src',
  }

  it('rejects a code finding that escapes its declared source root', () => {
    expect(
      resolveSubjectPath({ kind: 'code', path: '../../secrets.env' }, surfaces, tmpRoot),
    ).toBeNull()
  })

  it('rejects raw-knowledge and RAG findings that escape their declared roots', () => {
    expect(
      resolveSubjectPath({ kind: 'knowledge.raw', sourceId: '../../secrets' }, surfaces, tmpRoot),
    ).toBeNull()
    expect(
      resolveSubjectPath({ kind: 'rag', corpus: 'irs', docId: '../../secrets' }, surfaces, tmpRoot),
    ).toBeNull()
  })

  it('rejects traversal in every profile surface derived from findings', () => {
    const escaped = [
      { kind: 'skill', name: '../secrets' } as const,
      { kind: 'tool-doc', tool: '../secrets' } as const,
      { kind: 'new-tool', name: '../secrets' } as const,
      { kind: 'mcp', server: '../secrets' } as const,
      { kind: 'mcp', server: 'safe', tool: '../../secrets' } as const,
      { kind: 'hook', name: '../secrets' } as const,
      { kind: 'subagent', name: '../secrets' } as const,
      { kind: 'workflow', name: '../secrets' } as const,
      { kind: 'rag', corpus: '../../secrets', docId: 'entry' } as const,
    ]
    for (const subject of escaped) {
      expect(resolveSubjectPath(subject, surfaces, tmpRoot)).toBeNull()
    }
  })
})

// ── createSurfaceImprovementProposer — proposeFromFindings ───────────

describe('createSurfaceImprovementProposer — proposeFromFindings', () => {
  const baseSurfaces = {
    systemPrompt: 'prompts',
    tools: 'tools',
    rubric: 'rubric.ts',
    knowledge: '.agent-knowledge',
    personas: 'personas',
  }

  function mkDraft(): {
    fn: (i: DraftPatchInput) => Promise<DraftPatchOutput>
    calls: Array<DraftPatchInput>
  } {
    const calls: Array<DraftPatchInput> = []
    return {
      calls,
      fn: async (input) => {
        calls.push(input)
        return {
          patch: `--- a/${input.target.repoRelativePath}\n+++ b/${input.target.repoRelativePath}\n@@ +1,1 @@\n+drafted\n`,
          summary: `edit ${input.target.repoRelativePath}`,
          rationale: 'because',
        }
      },
    }
  }

  it('proposes an edit when subject + surface resolve cleanly', async () => {
    const { fn, calls } = mkDraft()
    const adapter = createSurfaceImprovementProposer({
      surfaces: baseSurfaces,
      repoRoot: tmpRoot,
      draftPatch: fn,
    })
    const { edits, errors, skipped } = await adapter.proposeFromFindings([
      f('f1', 'system-prompt:intake'),
    ])
    expect(edits).toHaveLength(1)
    expect(errors).toEqual([])
    expect(skipped).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.currentContent).toMatch(/Original intake section/)
  })

  it('binds each patch to the source content for later activation checks', async () => {
    const { fn } = mkDraft()
    const adapter = createSurfaceImprovementProposer({
      surfaces: baseSurfaces,
      repoRoot: tmpRoot,
      draftPatch: fn,
    })
    const { edits } = await adapter.proposeFromFindings([f('f1', 'system-prompt:intake')])
    expect(edits[0]!.baseSha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('records an error when draftPatch throws (no silent skip)', async () => {
    const adapter = createSurfaceImprovementProposer({
      surfaces: baseSurfaces,
      repoRoot: tmpRoot,
      draftPatch: async () => {
        throw new Error('boom')
      },
    })
    const { edits, errors } = await adapter.proposeFromFindings([f('e', 'system-prompt:intake')])
    expect(edits).toEqual([])
    expect(errors[0]!.message).toMatch(/draftPatch threw: boom/)
  })
})

// ── validateSurfaces direct ─────────────────────────────────────────
