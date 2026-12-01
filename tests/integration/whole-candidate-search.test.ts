import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  gitWorktreeAdapter,
  incumbent,
  openSearchLedger,
  type SearchAttemptAccounting,
  type SearchExecutionIdentity,
  uniform,
} from '@tangle-network/agent-eval/campaign'
import type { AgentCandidateBundle } from '@tangle-network/agent-interface'
import { expect, it } from 'vitest'

import {
  buildAgentCandidateBundle,
  captureAgentCodeCandidateWorkspace,
  verifyAgentCandidateBundle,
} from '../../src/candidate-execution'
import { canonicalCandidateDigest } from '../../src/candidate-execution/digest'
import {
  type RunAgentCandidateSearchOptions,
  runAgentCandidateSearch,
} from '../../src/intelligence'
import { candidateBundle, redigestCandidateBundle } from '../helpers/candidate-execution-fixture'

const exec = promisify(execFile)
const noModelAccounting: SearchAttemptAccounting = {
  tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
  cost: { status: 'known', usd: 0, source: 'free' },
}
const source = {
  uri: 'test://whole-candidate-search',
  revision: canonicalCandidateDigest({ fixture: 'whole-candidate-search' }),
}
const identity: SearchExecutionIdentity = {
  agent: source,
  benchmark: source,
  model: { provider: 'test', alias: 'local-node', unknown: 'no model runs in this fixture' },
}

it('chooses a combined change on paired final tasks and resumes without running it again', async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'whole-candidate-search-')))
  try {
    const repoRoot = join(scratch, 'repo')
    await mkdir(repoRoot)
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('config', 'core.hooksPath', '/dev/null')
    git('config', 'user.name', 'whole-candidate-search')
    git('config', 'user.email', 'whole-candidate-search@example.invalid')
    const repository = { kind: 'github', owner: 'owner', repo: 'repo' } as const
    git('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
    const script = 'process.stdout.write(String(Number(process.argv[1]) * Number(process.argv[2])))'
    await writeFile(join(repoRoot, 'tool.cjs'), script)
    git('add', 'tool.cjs')
    git('commit', '-qm', 'Seed the tool')
    const baseCommit = git('rev-parse', 'HEAD')
    const baseTree = git('rev-parse', 'HEAD^{tree}')
    const worktrees = gitWorktreeAdapter({ repoRoot, worktreeDir: join(scratch, 'candidates') })
    const baselineWorktree = await worktrees.create({ baseRef: baseCommit, label: 'baseline-tool' })
    const baselineSurface = await worktrees.finalize(baselineWorktree, 'Keep the baseline tool')
    const baselineWorkspace = await captureAgentCodeCandidateWorkspace({ surface: baselineSurface })
    await worktrees.discard(baselineWorktree)
    const fixture = candidateBundle(
      { launch: { kind: 'candidate-entrypoint', entrypoint: 'tool.cjs', interpreter: 'node' } },
      { commit: baseCommit, tree: baseTree, workspace: baselineWorkspace.snapshot },
    )
    const root = redigestCandidateBundle(fixture, {
      profile: { ...fixture.profile, prompt: { systemPrompt: '1' } },
    })
    const worktree = await worktrees.create({ baseRef: baseCommit, label: 'double-tool' })
    await writeFile(
      join(worktree.path, 'tool.cjs'),
      script.replace('Number(process.argv[1])', '2 * Number(process.argv[1])'),
    )
    const surface = await worktrees.finalize(worktree, 'Double the calculation in the tool')
    const candidateWorkspace = await captureAgentCodeCandidateWorkspace({ surface })
    const code = buildAgentCandidateBundle({
      profile: { kind: 'candidate-profile', profile: root.profile },
      code: { kind: 'code-surface', repository, surface },
      execution: { ...root.execution, workspace: candidateWorkspace.snapshot },
      memory: root.memory,
    })
    await worktrees.discard(worktree)
    const prompt = redigestCandidateBundle(root, {
      profile: { ...root.profile, prompt: { systemPrompt: '3' } },
    })
    const combined = redigestCandidateBundle(prompt, { code: code.code, execution: code.execution })
    const denied = redigestCandidateBundle(prompt, {
      profile: { ...prompt.profile, resources: { failOnError: true, instructions: 'unapproved' } },
    })
    const child = (artifact: AgentCandidateBundle, method: string) => ({
      artifact,
      label: method,
      rationale: `Exercise ${method} in the same search`,
      attribution: { method },
    })

    const incumbentPolicy = incumbent()
    let proposalCount = 0
    let exposedFinal = false
    const launched: Array<{ bundle: string; split: string }> = []
    const trainEvidence = new Set<string>()
    const taskSet = (split: string, count: number) =>
      Array.from({ length: count }, (_, index) => {
        const taskId = `${split}-${index + 1}`
        return {
          taskId,
          unitId: taskId,
          source: { ...source, revision: canonicalCandidateDigest(taskId) },
        }
      })
    const options = (): RunAgentCandidateSearchOptions => ({
      root,
      recorder: {
        ledger: openSearchLedger({ path: join(scratch, 'ledger.jsonl'), searchId: 'multi-edit' }),
      },
      approvedSurfaces: ['prompt', 'code', 'agent-profile'],
      executionRef: source.revision,
      seed: 7,
      opening: {
        subject: 'a calculation tool and the prompt that configures it',
        objective: {
          metric: 'composite',
          direction: 'maximize',
          judge: source,
          claim: {
            use: 'comparison',
            population: {
              id: 'calculation',
              description: 'multiplication tasks with varied inputs',
            },
            samplingFrame: 'disjoint test inputs',
            independentUnit: 'taskId',
            generalization: 'new-units',
            minimumEffect: 0.5,
          },
        },
        splits: {
          train: taskSet('train', 2),
          selection: taskSet('selection', 6),
          test: taskSet('test', 16),
          heldOutUnits: true,
        },
        budget: {
          maxUsd: 0,
          maxCells: 96,
          maxNodes: 6,
          deadline: null,
          maxConcurrency: 2,
          reservedClaimUsd: 0,
        },
        containment: null,
        derivedFrom: null,
        identity,
      },
      policy: {
        name: 'merge independently evaluated edits',
        leader: (view) => incumbentPolicy.leader(view),
        expand(view) {
          if (view.screening !== 0) return null
          if (view.expansions === 0) return incumbentPolicy.expand(view)
          return {
            parents: view.screened.filter((node) => node !== view.rootNodeId),
            operator: 'merge',
            selection: { rule: 'combine complementary evaluated edits', evidence: {} },
          }
        },
      },
      allocation: uniform({ reps: 1 }),
      maxExpansions: 2,
      proposer: {
        name: 'prompt and tool proposals',
        kind: 'compound',
        source,
        execution: { kind: 'deterministic', source },
        childrenPerProposal: 3,
        async propose(request) {
          proposalCount++
          expect(exposedFinal).toBe(false)
          for (const parent of request.parents) {
            for (const cell of request.train.scoredCells(parent.nodeId))
              trainEvidence.add(cell.cellId)
          }
          if (request.expansion === 0) {
            return {
              children: [
                child(prompt, 'prompt-edit'),
                child(code, 'tool-edit'),
                child(denied, 'unapproved-edit'),
              ],
              accounting: noModelAccounting,
            }
          }
          expect(request.operator).toBe('merge')
          expect(new Set(request.parents.map(({ artifact }) => artifact.digest))).toEqual(
            new Set([prompt.digest, code.digest]),
          )
          return {
            children: [child(combined, 'combined-edit')],
            accounting: noModelAccounting,
          }
        },
      },
      async beforeClaim({ candidateDigests, tasks }) {
        expect(tasks.every(({ taskId }) => taskId.startsWith('test-'))).toBe(true)
        expect(candidateDigests).toContain(root.digest)
        exposedFinal = true
      },
      executor: {
        lanes: () => [{ name: 'local-git-and-node', capacity: 2, costCap: 'hard', cellUsd: 0 }],
        place: () => 'local-git-and-node',
        adopt: async () => null,
        async run({ artifact, split, taskId, signal }) {
          if (split === 'test') expect(exposedFinal).toBe(true)
          const exact = await verifyAgentCandidateBundle(artifact, {
            artifacts: {
              read: async () => {
                throw new Error('all candidate bytes are embedded')
              },
            },
            repositories: {
              resolve: async (requested) => {
                expect(requested).toEqual(repository)
                return repoRoot
              },
            },
          })
          const file = await exec('git', ['show', `${exact.materializedTree}:tool.cjs`], {
            cwd: repoRoot,
            signal,
          })
          const offset = split === 'train' ? 0 : split === 'selection' ? 10 : 100
          const taskNumber = Number(taskId.split('-').at(-1))
          const input = offset + taskNumber
          const { stdout } = await exec(
            process.execPath,
            ['-e', file.stdout, exact.bundle.profile.prompt?.systemPrompt ?? '', String(input)],
            { signal },
          )
          const expected = 6 * input + (taskNumber % 4)
          const score = 1 - Math.min(1, Math.abs(expected - Number(stdout)) / expected)
          launched.push({ bundle: exact.bundle.digest, split })
          return {
            outcome: { status: 'passed', score, metrics: { composite: score } },
            identity,
            accounting: noModelAccounting,
          }
        },
      },
    })
    const result = await runAgentCandidateSearch(options())
    expect(result.candidate.digest).toBe(combined.digest)
    expect(result.claim?.decision).toBe('ship')
    expect(result.claimVerification?.status).toBe('verified')
    expect(trainEvidence.size).toBeGreaterThan(0)
    for (const cellId of trainEvidence) expect(result.state.cell(cellId)?.split).toBe('train')
    expect(launched).toContainEqual({ bundle: combined.digest, split: 'test' })
    expect(launched.some(({ bundle }) => bundle === denied.digest)).toBe(false)
    expect(result.state.nodes().find((node) => node.artifactDigest === denied.digest)?.status).toBe(
      'invalid',
    )
    expect(
      result.state.edges().some((edge) => edge.operator === 'merge' && edge.parents.length === 2),
    ).toBe(true)
    expect(git('status', '--porcelain')).toBe('')
    const calls = launched.length
    const reopened = await runAgentCandidateSearch(options())
    expect(reopened.candidate).toEqual(result.candidate)
    expect(launched).toHaveLength(calls)
    expect(proposalCount).toBe(2)
    await expect(
      runAgentCandidateSearch({ ...options(), approvedSurfaces: ['prompt'] }),
    ).rejects.toThrow(/different search-opened header/)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)
