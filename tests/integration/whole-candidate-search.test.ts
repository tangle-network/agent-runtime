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
import { openFinalEvidenceLedger } from '@tangle-network/agent-eval/experiment'
import type { AgentCandidateBundle } from '@tangle-network/agent-interface'
import { expect, it } from 'vitest'

import {
  type AgentCandidateVerificationPorts,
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
      execution: { ...prompt.execution, harnessVersion: '1.2.4' },
    })
    const mismatched = redigestCandidateBundle(code, { execution: root.execution })
    const verification: AgentCandidateVerificationPorts = {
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
    }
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
    const programs = new Map<string, Promise<string>>()
    async function readProgram(artifact: AgentCandidateBundle): Promise<string> {
      const exact = await verifyAgentCandidateBundle(artifact, verification)
      const file = await exec('git', ['show', `${exact.materializedTree}:tool.cjs`], {
        cwd: repoRoot,
      })
      return file.stdout
    }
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
    const splits = {
      train: taskSet('train', 2),
      selection: taskSet('selection', 6),
      test: taskSet('test', 24),
      heldOutUnits: true,
    }
    const scenario = ({ taskId }: { taskId: string }) => ({
      id: taskId,
      kind: 'calculation',
      taskId,
    })
    const evidenceLedger = openFinalEvidenceLedger({ path: join(scratch, 'final-evidence.jsonl') })
    const options = (): RunAgentCandidateSearchOptions => ({
      root,
      recorder: {
        ledger: openSearchLedger({ path: join(scratch, 'ledger.jsonl'), searchId: 'multi-edit' }),
        finalEvidence: {
          policy: {
            ledger: evidenceLedger,
            requestId: 'multi-edit',
            evaluatorDigest: source.revision,
          },
          finalScenarios: splits.test.map(scenario),
          developmentScenarios: [...splits.train, ...splits.selection].map(scenario),
        },
      },
      approvedSurfaces: ['prompt', 'code'],
      verification,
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
        splits,
        budget: {
          maxUsd: 0,
          maxCells: 128,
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
        childrenPerProposal: 4,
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
                child(mismatched, 'mismatched-workspace'),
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
        const recorded = await evidenceLedger.read()
        if (!recorded.succeeded) throw new Error(recorded.error.message)
        expect(recorded.value).toHaveLength(1)
        expect(recorded.value[0]!.exposure?.measurement.candidateDigests).toEqual(
          [...candidateDigests].sort(),
        )
        exposedFinal = true
      },
      executor: {
        lanes: () => [{ name: 'local-git-and-node', capacity: 2, costCap: 'hard', cellUsd: 0 }],
        place: () => 'local-git-and-node',
        adopt: async () => null,
        async run({ artifact, split, taskId, signal }) {
          if (split === 'test') expect(exposedFinal).toBe(true)
          const program = programs.get(artifact.digest) ?? readProgram(artifact)
          programs.set(artifact.digest, program)
          const offset = split === 'train' ? 0 : split === 'selection' ? 10 : 100
          const taskNumber = Number(taskId.split('-').at(-1))
          const input = offset + taskNumber
          const { stdout } = await exec(
            process.execPath,
            ['-e', await program, artifact.profile.prompt?.systemPrompt ?? '', String(input)],
            { signal },
          )
          const expected = 6 * input + (taskNumber % 4)
          const score = 1 - Math.min(1, Math.abs(expected - Number(stdout)) / expected)
          launched.push({ bundle: artifact.digest, split })
          return {
            outcome: { status: 'passed', score, metrics: { composite: score } },
            identity,
            accounting: noModelAccounting,
          }
        },
      },
    })
    const result = await runAgentCandidateSearch(options())
    const diagnostics = JSON.stringify({
      claim: result.claim,
      expected: combined.digest,
      actual: result.candidate.digest,
      nodes: result.state.nodes().map(({ nodeId, artifactDigest, decisions }) => ({
        nodeId,
        artifactDigest,
        decisions,
        selection: result.state.unitScores(nodeId, 'selection').map(({ mean }) => mean),
      })),
    })
    expect(result.claim?.decision, diagnostics).toBe('ship')
    expect(result.candidate.digest, diagnostics).toBe(combined.digest)
    expect(result.claimVerification?.status).toBe('verified')
    expect(trainEvidence.size).toBeGreaterThan(0)
    for (const cellId of trainEvidence) expect(result.state.cell(cellId)?.split).toBe('train')
    expect(launched).toContainEqual({ bundle: combined.digest, split: 'test' })
    for (const rejected of [denied, mismatched]) {
      expect(launched.some(({ bundle }) => bundle === rejected.digest)).toBe(false)
      expect(
        result.state.nodes().find((node) => node.artifactDigest === rejected.digest)?.status,
      ).toBe('invalid')
    }
    expect(
      result.state.edges().some((edge) => edge.operator === 'merge' && edge.parents.length === 2),
    ).toBe(true)
    expect(git('status', '--porcelain')).toBe('')
    const calls = launched.length
    const { beforeClaim: _observedAtFirstExposure, ...resume } = options()
    const reopened = await runAgentCandidateSearch(resume)
    expect(reopened.candidate).toEqual(result.candidate)
    expect(launched).toHaveLength(calls)
    expect(proposalCount).toBe(2)
    await expect(
      runAgentCandidateSearch({ ...options(), approvedSurfaces: ['prompt'] }),
    ).rejects.toThrow(/different search-opened header/)

    // Callback-only callers retain their published behavior on the old peer.
    // Recorder-bound peers instead require the shared policy before development.
    const header = result.state.header
    if (!header) throw new Error('expected a durable search opening')
    const testCalls = launched.filter(({ split }) => split === 'test').length
    exposedFinal = false
    const callbackOnly = runAgentCandidateSearch({
      ...options(),
      recorder: {
        ledger: openSearchLedger({
          path: join(scratch, 'callback-only.jsonl'),
          searchId: 'callback-only',
        }),
      },
      async beforeClaim() {
        throw new Error('caller refused final exposure')
      },
    })
    await expect(callbackOnly).rejects.toThrow(
      'finalEvidence' in header ? 'shared final evidence policy' : 'caller refused final exposure',
    )
    expect(launched.filter(({ split }) => split === 'test')).toHaveLength(testCalls)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}, 120_000)
