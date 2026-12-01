import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { makeProposalFinding } from '@tangle-network/agent-eval'
import {
  gitWorktreeAdapter,
  type Worktree,
  type WorktreeAdapter,
} from '@tangle-network/agent-eval/campaign'
import type {
  DispatchContext,
  JudgeConfig,
  MutableSurface,
  Scenario,
} from '@tangle-network/agent-eval/contract'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { improve } from './improve'

interface TestScenario extends Scenario {
  kind: 'fixture'
}

interface TextArtifact {
  text: string
}

const trainScenarios: TestScenario[] = [{ id: 'train', kind: 'fixture' }]
const selectionScenarios: TestScenario[] = [{ id: 'selection', kind: 'fixture' }]
const testScenarios: TestScenario[] = [
  { id: 'test-a', kind: 'fixture' },
  { id: 'test-b', kind: 'fixture' },
  { id: 'test-c', kind: 'fixture' },
  { id: 'test-d', kind: 'fixture' },
  { id: 'test-e', kind: 'fixture' },
  { id: 'test-f', kind: 'fixture' },
]
const allScenarios = [...trainScenarios, ...selectionScenarios, ...testScenarios]
const mcpServerSource = fileURLToPath(
  new URL('../../tests/fixtures/stdio-mcp-server.cjs', import.meta.url),
)

const improvementJudge: JudgeConfig<TextArtifact, TestScenario> = {
  name: 'improvement',
  dimensions: [{ key: 'quality', description: 'candidate contains the improvement marker' }],
  score: ({ artifact }) => {
    const quality = artifact.text.includes('improved') ? 1 : 0
    return { dimensions: { quality }, composite: quality, notes: '' }
  },
}

async function paidArtifact(
  text: string,
  _scenario: TestScenario,
  ctx: DispatchContext,
): Promise<TextArtifact> {
  const paid = await ctx.cost.runPaidCall({
    channel: 'agent',
    actor: 'test-agent',
    model: 'deterministic-test@2026-07-01',
    maximumCharge: { externallyEnforcedMaximumUsd: 0.0001 },
    execute: async () => ({ text }),
    receipt: () => ({
      model: 'deterministic-test@2026-07-01',
      inputTokens: 1,
      outputTokens: 1,
      actualCostUsd: 0.0001,
    }),
  })
  if (!paid.succeeded) throw paid.error
  return paid.value
}

const codeAuthorProfile = (): AgentProfile => ({
  name: 'code-author',
  harness: 'cli-base',
  model: { provider: 'offline', default: 'deterministic-code-author' },
  prompt: { systemPrompt: 'Edit the candidate worktree.' },
})

function createRepo(prefix: string): {
  repoRoot: string
  git(args: string[]): string
  cleanup(): void
} {
  // Git prints a RESOLVED worktree path, so a repository whose path prefix is a symbolic
  // link — every macOS temp root, where /var links to /private/var — never matches the root
  // the Eval worktree adapter was handed. Name the repository by its real path once, here.
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  git(['init', '-q', '-b', 'main'])
  git(['config', 'core.hooksPath', '/dev/null'])
  git(['config', 'user.email', 'improve@test.local'])
  git(['config', 'user.name', 'improve-test'])
  writeFileSync(join(repoRoot, 'module.txt'), 'baseline contents\n')
  git(['add', 'module.txt'])
  git(['commit', '-qm', 'baseline'])
  return {
    repoRoot,
    git,
    cleanup: () => rmSync(repoRoot, { recursive: true, force: true }),
  }
}

function worktreeCount(git: (args: string[]) => string): number {
  return git(['worktree', 'list', '--porcelain']).match(/^worktree /gm)?.length ?? 0
}

async function paidCodeText(
  surface: MutableSurface,
  _scenario: TestScenario,
  ctx: DispatchContext,
): Promise<TextArtifact> {
  if (typeof surface !== 'object' || surface === null || !('worktreeRef' in surface)) {
    throw new Error('expected a code surface')
  }
  return paidArtifact(
    readFileSync(join(String(surface.worktreeRef), 'module.txt'), 'utf8'),
    _scenario,
    ctx,
  )
}

describe('improve code execution', () => {
  it('rejects malformed findings before preparing a repository', async () => {
    await expect(
      improve({
        surface: 'code',
        findings: [{ proposal_origin: 'production' }],
      } as never),
    ).rejects.toThrow(/improve\(\) code findings/)
  })

  it('dispatches competing MCP implementations from their exact worktrees and retains the winner', async () => {
    const repo = createRepo('improve-code-')
    try {
      const server = readFileSync(mcpServerSource, 'utf8').replace(
        'capabilities: {},',
        'capabilities: { tools: {} },',
      )
      const serverFile = 'mcp-server.cjs'
      const formatterFile = 'reply.cjs'
      const formatter = "module.exports = (name) => 'improved ' + name\n"
      const withFormatter = server.replace('`hello ${name}`', "require('./reply.cjs')(name)")
      writeFileSync(join(repo.repoRoot, serverFile), server)
      repo.git(['add', serverFile])
      repo.git(['commit', '-qm', 'Add the greeting tool'])
      const before = repo.git(['rev-parse', 'HEAD']).trim()
      let generatorCalls = 0
      let secondAuthorStarted = () => {}
      const bothAuthorsStarted = new Promise<void>((resolve) => {
        secondAuthorStarted = resolve
      })
      const worktrees = new Set<string>()
      const observedReplies = new Set<string>()
      const result = await improve({
        surface: 'code',
        findings: [
          makeProposalFinding({
            analyst_id: 'test',
            proposal_origin: 'production',
            severity: 'medium',
            area: 'code',
            claim: 'The greeting tool should return the required response prefix',
            confidence: 1,
            evidence_refs: [],
          }),
        ],
        scenarios: allScenarios,
        judge: improvementJudge,
        agent: async (surface, scenario, ctx) => {
          if (typeof surface === 'string' || surface.kind !== 'code') {
            throw new Error('expected a code surface')
          }
          const transport = new StdioClientTransport({
            command: process.execPath,
            args: [serverFile],
            cwd: surface.worktreeRef,
          })
          const client = new Client({ name: 'code-candidate-probe', version: '1' })
          let reply: string
          try {
            await client.connect(transport)
            const response = await client.callTool({
              name: 'hello',
              arguments: { name: scenario.id },
            })
            const content = Array.isArray(response.content) ? response.content[0] : undefined
            if (
              response.isError === true ||
              content?.type !== 'text' ||
              typeof content.text !== 'string'
            ) {
              throw new Error('The candidate tool did not return a text response')
            }
            reply = content.text
            const [prefix, name] = reply.split(' ')
            if (!prefix) throw new Error('The candidate tool response is empty')
            expect(name).toBe(scenario.id)
            expect(['hello', 'improved', 'alternative']).toContain(prefix)
            observedReplies.add(prefix)
          } finally {
            await transport.close()
          }
          return paidArtifact(reply, scenario, ctx)
        },
        code: {
          repoRoot: repo.repoRoot,
          profile: codeAuthorProfile(),
          generator: {
            kind: 'test-generator',
            async generate({ worktreePath, candidateIndex }) {
              generatorCalls += 1
              worktrees.add(worktreePath)
              if (candidateIndex === 0) await bothAuthorsStarted
              else secondAuthorStarted()
              const file = join(worktreePath, serverFile)
              expect(readFileSync(file, 'utf8')).toBe(server)
              if (candidateIndex === 0) {
                writeFileSync(join(worktreePath, formatterFile), formatter)
                writeFileSync(file, withFormatter)
              } else {
                writeFileSync(file, server.replace('hello ${name}', 'alternative ${name}'))
              }
              return { applied: true, summary: 'updated the greeting implementation' }
            },
          },
        },
        promotionGate: {
          name: 'retain-test-winner',
          decide: async () => ({
            decision: 'hold' as const,
            reasons: ['exercise detached candidate retention'],
            contributingGates: [],
          }),
        },
        budget: {
          generations: 1,
          populationSize: 2,
          candidateConcurrency: 2,
          holdoutFraction: 0.25,
        },
      })

      expect(generatorCalls).toBe(2)
      expect(worktrees.size).toBe(2)
      expect(result.mode).toBe('code')
      expect(result.candidate.profile).toBeUndefined()
      expect(typeof result.candidate.value).toBe('object')
      if (typeof result.candidate.value === 'string' || result.candidate.value.kind !== 'code') {
        throw new Error('expected code surface')
      }
      expect(observedReplies).toEqual(new Set(['hello', 'improved', 'alternative']))
      expect(readFileSync(join(result.candidate.value.worktreeRef, serverFile), 'utf8')).toBe(
        withFormatter,
      )
      expect(readFileSync(join(result.candidate.value.worktreeRef, formatterFile), 'utf8')).toBe(
        formatter,
      )
      expect(result.candidate.value.baseCommit).toBe(before)
      expect(result.candidate.value.candidateCommit).not.toBe(before)
      expect(readFileSync(join(repo.repoRoot, serverFile), 'utf8')).toBe(server)
      expect(worktreeCount(repo.git)).toBe(2)
      await result.dispose()
      await result.dispose()
      expect(worktreeCount(repo.git)).toBe(1)
      expect(repo.git(['status', '--porcelain'])).toBe('')
    } finally {
      repo.cleanup()
    }
  }, 120_000)

  it('retains and disposes the incumbent for a baseline-only code run', async () => {
    const repo = createRepo('improve-code-baseline-')
    try {
      const result = await improve({
        surface: 'code',
        gate: 'none',
        scenarios: allScenarios,
        judge: improvementJudge,
        agent: paidCodeText,
        code: {
          repoRoot: repo.repoRoot,
          profile: codeAuthorProfile(),
          generator: {
            kind: 'must-not-run',
            async generate() {
              throw new Error('baseline-only run must not generate')
            },
          },
        },
      })

      expect(result.decision).toBe('hold')
      if (typeof result.candidate.value === 'string' || result.candidate.value.kind !== 'code') {
        throw new Error('expected code surface')
      }
      expect(readFileSync(join(result.candidate.value.worktreeRef, 'module.txt'), 'utf8')).toBe(
        'baseline contents\n',
      )
      expect(worktreeCount(repo.git)).toBe(2)
      await result.dispose()
      expect(worktreeCount(repo.git)).toBe(1)
    } finally {
      repo.cleanup()
    }
  })

  it('cleans every worktree when candidate generation fails', async () => {
    const repo = createRepo('improve-code-reject-')
    try {
      await expect(
        improve({
          surface: 'code',
          scenarios: allScenarios,
          judge: improvementJudge,
          agent: paidCodeText,
          code: {
            repoRoot: repo.repoRoot,
            profile: codeAuthorProfile(),
            generator: {
              kind: 'rejecting-generator',
              async generate() {
                throw new Error('candidate generation failed')
              },
            },
          },
          budget: { generations: 1, populationSize: 1, holdoutFraction: 0.25 },
        }),
      ).rejects.toThrow(/candidate generation failed/)
      expect(worktreeCount(repo.git)).toBe(1)
    } finally {
      repo.cleanup()
    }
  }, 120_000)

  it('cleans the incumbent when baseline finalization fails', async () => {
    const repo = createRepo('improve-code-finalize-')
    try {
      const realWorktree = gitWorktreeAdapter({ repoRoot: repo.repoRoot })
      let discarded = 0
      const rejectingWorktree: WorktreeAdapter = {
        ...realWorktree,
        async finalize() {
          throw new Error('baseline finalization failed')
        },
        async discard(worktree: Worktree) {
          discarded += 1
          await realWorktree.discard(worktree)
        },
      }

      await expect(
        improve({
          surface: 'code',
          scenarios: allScenarios,
          judge: improvementJudge,
          agent: paidCodeText,
          code: {
            repoRoot: repo.repoRoot,
            worktree: rejectingWorktree,
            profile: codeAuthorProfile(),
            generator: {
              kind: 'unused',
              async generate() {
                throw new Error('must not generate')
              },
            },
          },
        }),
      ).rejects.toThrow(/baseline finalization failed/)
      expect(discarded).toBe(1)
      expect(worktreeCount(repo.git)).toBe(1)
    } finally {
      repo.cleanup()
    }
  })
})
