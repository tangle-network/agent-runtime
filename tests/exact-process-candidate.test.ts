import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { InMemoryTraceStore } from '@tangle-network/agent-eval'
import { gitWorktreeAdapter, type SearchCellWork } from '@tangle-network/agent-eval/campaign'
import {
  type CandidateExperimentExecutionInput,
  sealCandidateBenchmarkSuite,
  sealCandidateExperiment,
} from '@tangle-network/agent-eval/contract'
import type {
  AgentCandidateBundle,
  AgentCandidateExperiment,
  AgentCandidateKnowledge,
  AgentCandidateSearchExecutionEvidence,
  AgentCandidateTermination,
  CandidateExecutionEvidence,
} from '@tangle-network/agent-interface'
import {
  sealAgentCandidateSearchAdmission,
  sha256DigestSchema,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironmentCapabilities,
  AgentEnvironmentProvider,
  AgentExactProcess,
  AgentExactProcessEnvironment,
  AgentExactProcessProvider,
  AgentExactProcessStatus,
  CreateAgentExactProcessEnvironmentInput,
} from '@tangle-network/agent-interface/environment-provider'
import { hashKnowledgeBase } from '@tangle-network/agent-knowledge'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  type AgentCandidateCodeSource,
  buildAgentCandidateBundle,
  captureAgentCandidateWorkspaceFiles,
  captureAgentCodeCandidateWorkspace,
  createAgentCandidateWorkspacePort,
  FileAgentCandidateExecutionClaimStore,
} from '../src/candidate-execution'
import {
  type AgentCandidateExecutionClaimStore,
  InMemoryAgentCandidateExecutionClaimStore,
} from '../src/candidate-execution/claim'
import { embeddedCandidateArtifact, sha256Bytes } from '../src/candidate-execution/digest'
import {
  CANDIDATE_KNOWLEDGE_RETRIEVAL_CONFIG_ENV,
  CANDIDATE_KNOWLEDGE_ROOT_ENV,
} from '../src/candidate-execution/knowledge'
import type { AgentCandidateModelGrantClient } from '../src/candidate-execution/protected-model-port'
import type { AgentCandidateExecutorRequest } from '../src/candidate-execution/types'
import { createExactCandidateSearchExecutor } from '../src/intelligence'
import {
  createExactProcessCandidateExperimentExecutor,
  createProtectedExactProcessCandidateExperimentExecutor,
  exactProcessCandidateExperimentExecutionSupport,
} from '../src/intelligence/exact-process-candidate'
import { createAgentEnvironmentProviderRegistry } from '../src/runtime/environment-provider/provider-registry'
import { createPrivateCasArtifactPort } from '../src/runtime/private-cas'
import {
  candidateSha,
  cleanupCandidateFixtures,
  createCandidateExecutionFixture,
  createCandidateOutputExecutionFixture,
  createCandidateOutputFixture,
  redigestCandidateBundle,
  replaceCandidateFixtureTask,
} from './helpers/candidate-execution-fixture'
import { materializedContextFile } from './helpers/materialized-context'
import { makeTempRoot } from './helpers/temp-root'

const TEST_RESOURCES = Object.freeze({ cpu: 2, memoryMb: 2_048, diskMb: 8_192 })
const PROTECTED_CODE_CASES = [
  'no-op',
  'git-patch',
  'standalone',
  'profile overlap',
  'wrong root',
  'changed bytes',
] as const

afterEach(cleanupCandidateFixtures)

const TIMED_OUT_TASK_MS = 2_000

describe('exact process candidate experiment executor', () => {
  it('composes host-owned ports with protected model grants', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 32)
    const experiment = candidateExperiment(fixture)
    const process = completedProcess('{"accepted":true}\n')
    let spawned = false
    let destroyed = false
    const environment = exactEnvironment({
      process,
      status: () => stoppedStatus(0),
      spawned: () => spawned,
      setSpawned: () => {
        spawned = true
      },
      destroy: async () => {
        destroyed = true
      },
    })
    const create = vi.fn(async (input: CreateAgentExactProcessEnvironmentInput) => {
      setEnvironmentMetadata(environment, input.metadata)
      return environment
    })
    const exact = exactProvider({ create, environment, destroyed: () => destroyed })
    const outputs = createCandidateOutputFixture()
    const grantClient: AgentCandidateModelGrantClient = {
      reserve: vi.fn(async (input) => ({
        preparationId: input.preparationId,
        digest: candidateSha('c'),
        expiresAtMs: input.expiresAtMs,
        enforcedLimits: input.limits,
        network:
          input.limits.maxModelCalls === 0
            ? { mode: 'disabled' as const }
            : { mode: 'gateway-only' as const, domains: ['router.tangle.tools'] },
      })),
      activate: vi.fn(async () => ({ env: { MODEL_GATEWAY_TOKEN: 'protected' } })),
      settle: vi.fn(async (input) => ({
        preparationId: input.preparationId,
        grantDigest: input.grantDigest,
        closed: true as const,
        usageWithinLimits: true as const,
        calls: [],
      })),
    }
    const { models: _fixtureModels, ...hostPorts } = fixture.ports
    const adapter = createProtectedExactProcessCandidateExperimentExecutor({
      provider: environmentProvider(exact),
      resources: TEST_RESOURCES,
      hostPorts,
      model: {
        client: grantClient,
        resolveModel: async ({ requested, reasoningEffort }) => ({
          requested,
          provider: 'provider',
          model: 'model-snapshot',
          snapshot: 'model-snapshot-2026-07-01',
          reasoningEffort,
        }),
        gatewayDomain: 'router.tangle.tools',
        activationEnvNames: ['MODEL_GATEWAY_TOKEN'],
      },
      ...outputs,
      traceStore: new InMemoryTraceStore(),
      claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
    })

    await adapter.execute(candidateCell(experiment, fixture))

    expect(adapter.recoveryPorts.models).not.toBe(fixture.ports.models)
    expect(adapter.recoveryPorts.memory).toBe(fixture.ports.memory)
    expect(grantClient.reserve).toHaveBeenCalledOnce()
    expect(grantClient.activate).toHaveBeenCalledOnce()
    expect(grantClient.settle).toHaveBeenCalledOnce()
    expect(environment.process.spawn).toHaveBeenCalledOnce()
  })

  it('runs one exact bounded-output cell with profile and knowledge bytes', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 1_024)
    const baseline = fixture.bundle
    const knowledgeBytes = Buffer.from('# Exact runbook\nUse the verified endpoint.\n', 'utf8')
    const retrievalConfigBytes = Buffer.from('{"topK":4}\n', 'utf8')
    const candidate = redigestCandidateBundle(baseline, {
      profile: {
        ...baseline.profile,
        prompt: { ...baseline.profile.prompt, systemPrompt: 'Candidate prompt.' },
      },
      knowledge: await exactKnowledge(knowledgeBytes, retrievalConfigBytes),
    })
    const experiment = candidateExperiment(fixture, candidate)
    const materialize = fixture.ports.workspaces.materialize
    const workspacePort = createAgentCandidateWorkspacePort()
    fixture.ports.workspaces.materialize = (input) =>
      input.role === 'knowledge' ? workspacePort.materialize(input) : materialize(input)
    const process = completedProcess('{"accepted":true}\n')
    const writes: Array<{
      path: string
      bytes: Uint8Array
      mode: number
      signal?: AbortSignal
    }> = []
    let spawned = false
    let destroyed = false
    const environment = exactEnvironment({
      process,
      status: () => stoppedStatus(0),
      spawned: () => spawned,
      setSpawned: () => {
        spawned = true
      },
      write: async (path, bytes, options) => {
        writes.push({
          path,
          bytes: Uint8Array.from(bytes),
          mode: options.mode,
          signal: options.signal,
        })
      },
      destroy: async () => {
        destroyed = true
      },
    })
    const create = vi.fn(async (input: CreateAgentExactProcessEnvironmentInput) => {
      setEnvironmentMetadata(environment, input.metadata)
      return environment
    })
    const exact = exactProvider({ create, environment, destroyed: () => destroyed })
    const provider = environmentProvider(exact)
    const registry = createAgentEnvironmentProviderRegistry([provider])
    const outputs = createCandidateOutputFixture()
    const adapter = createExactProcessCandidateExperimentExecutor({
      provider: provider.name,
      providerRegistry: registry,
      resources: TEST_RESOURCES,
      ports: fixture.ports,
      ...outputs,
      traceStore: new InMemoryTraceStore(),
      claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
    })

    const input = candidateCell(experiment, fixture)
    const evidence = await adapter.execute(input)

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        image: `ghcr.io/example/task@sha256:${'b'.repeat(64)}`,
        egress: { mode: 'strict', allowDomains: ['router.tangle.tools'] },
        resources: TEST_RESOURCES,
        metadata: expect.objectContaining({
          kind: 'agent-candidate-execution',
          provider: provider.name,
          executionId: input.executionId,
          executionPlanDigest: evidence.receipt.executionPlanDigest,
          createInputDigest: expect.stringMatching(/^sha256:/),
          outputMediaType: 'application/json',
          outputMaxBytes: 1_024,
        }),
        signal: expect.any(AbortSignal),
      }),
    )
    expect(environment.process.spawn).toHaveBeenCalledOnce()
    const [launch, spawnOperation] = vi.mocked(environment.process.spawn).mock.calls[0]!
    expect(spawnOperation?.signal).toBeInstanceOf(AbortSignal)
    expect(launch).toMatchObject({
      executable: 'codex',
      cwd: '/workspace/task',
      stdin: fixture.task.task.instruction,
      timeoutMs: 0,
    })
    expect(launch.env).toMatchObject({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      MODEL_GATEWAY_TOKEN: 'protected',
      [CANDIDATE_KNOWLEDGE_ROOT_ENV]: '/workspace/task/.tangle/knowledge',
      [CANDIDATE_KNOWLEDGE_RETRIEVAL_CONFIG_ENV]:
        '/workspace/task/.tangle/knowledge-retrieval-config.json',
    })
    expect(destroyed).toBe(true)
    expect(evidence).toMatchObject({
      materializationReceipt: {
        profileActivation: { files: expect.any(Array) },
      },
      receipt: {
        bundleDigest: candidate.digest,
        executorCapture: expect.objectContaining({ sha256: expect.stringMatching(/^sha256:/) }),
        taskOutcome: {
          material: {
            outcome: {
              kind: 'output',
              spec: { mediaType: 'application/json', maxBytes: 1_024 },
            },
          },
        },
      },
    })
    for (const file of evidence.materializationReceipt.profileActivation.files) {
      const written = writes.find((entry) => entry.path === `/workspace/task/${file.path}`)
      expect(written?.mode).toBe(file.mode)
      expect(written?.signal).toBeInstanceOf(AbortSignal)
      expect(Buffer.from(written?.bytes ?? []).toString('utf8')).toBe(file.content)
    }
    expect(
      Buffer.from(
        writes.find((entry) => entry.path.endsWith('/knowledge/runbook.md'))?.bytes ?? [],
      ),
    ).toEqual(knowledgeBytes)
    expect(
      Buffer.from(
        writes.find((entry) => entry.path.endsWith('knowledge-retrieval-config.json'))?.bytes ?? [],
      ),
    ).toEqual(retrievalConfigBytes)
  })

  it.each(PROTECTED_CODE_CASES)(
    'enforces the sealed code, profile, and Knowledge contract (%s)',
    async (variant) => {
      const fixture = createCandidateOutputExecutionFixture('application/json', 1_024)
      const repository = createCandidateExecutionFixture().task.stagingRoots.taskRoot
      const root = makeTempRoot('exact-process-code-')
      const program = (value: string) =>
        Buffer.from(`
const { readFileSync, statSync } = require('node:fs');
const { join } = require('node:path');
process.stdout.write(JSON.stringify({
  value: ${JSON.stringify(value)},
  mode: statSync(__filename).mode & 0o777,
  profile: readFileSync('approved-skill.md', 'utf8'),
  knowledge: readFileSync(join(process.env.${CANDIDATE_KNOWLEDGE_ROOT_ENV}, 'knowledge/runbook.md'), 'utf8'),
  retrieval: JSON.parse(readFileSync(process.env.${CANDIDATE_KNOWLEDGE_RETRIEVAL_CONFIG_ENV}, 'utf8')),
}));
`)
      const entrypoint = 'run.cjs'
      const baseProgram = program('baseline')
      writeFileSync(join(repository, entrypoint), baseProgram, { mode: 0o755 })
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim()
      git('add', entrypoint)
      git('commit', '-m', 'Run the exact output task')
      const repositoryIdentity = { kind: 'github', owner: 'owner', repo: 'repo' } as const
      const worktrees = gitWorktreeAdapter({
        repoRoot: repository,
        worktreeDir: join(root, 'worktrees'),
        branchPrefix: 'exact-process-code',
      })
      const worktree =
        variant === 'git-patch' || variant === 'standalone'
          ? await worktrees.create({ baseRef: 'HEAD', label: 'candidate' })
          : undefined
      try {
        let code: AgentCandidateCodeSource = {
          kind: 'no-op',
          reason: 'proposer-no-change',
          repository: repositoryIdentity,
          baseCommit: git('rev-parse', 'HEAD'),
          baseTree: git('rev-parse', 'HEAD^{tree}'),
        }
        let workspace = await captureAgentCandidateWorkspaceFiles([
          { path: entrypoint, mode: 0o755, bytes: baseProgram },
          { path: 'source.ts', mode: 0o644, bytes: readFileSync(join(repository, 'source.ts')) },
        ])
        if (worktree) {
          writeFileSync(join(worktree.path, entrypoint), program('patched'))
          code = {
            kind: 'code-surface',
            repository: repositoryIdentity,
            surface: await worktrees.finalize(worktree, 'Change the exact output'),
          }
          workspace = await captureAgentCodeCandidateWorkspace(code)
        }
        const profile = 'Use the verified endpoint.\n'
        const knowledge = '# Exact runbook\n'
        const candidate = buildAgentCandidateBundle({
          profile: {
            kind: 'candidate-profile',
            profile: {
              ...fixture.bundle.profile,
              resources: {
                failOnError: true,
                files: [
                  {
                    path: variant === 'profile overlap' ? entrypoint : 'approved-skill.md',
                    resource: {
                      kind: 'inline',
                      name: 'review-skill',
                      content: profile,
                      sha256: sha256Bytes(Buffer.from(profile)),
                      byteLength: Buffer.byteLength(profile),
                    },
                  },
                ],
              },
            },
          },
          code,
          knowledge: await exactKnowledge(Buffer.from(knowledge), Buffer.from('{"topK":4}\n')),
          execution: {
            ...fixture.bundle.execution,
            cwd: { workspace: 'candidate', path: '.' },
            launch: { kind: 'candidate-entrypoint', entrypoint, interpreter: 'node' },
            env: { PATH: { kind: 'public', value: dirname(process.execPath) } },
            workspace: workspace.snapshot,
          },
          memory: { mode: 'disabled' },
        })
        const candidateRoot = join(root, 'staging')
        mkdirSync(candidateRoot)
        fixture.task = {
          ...fixture.task,
          executionRoots: { taskRoot: join(root, 'task'), candidateRoot: join(root, 'candidate') },
          stagingRoots: { ...fixture.task.stagingRoots, candidateRoot },
        }
        replaceCandidateFixtureTask(fixture, {
          limits: { ...fixture.task.task.limits, maxModelCalls: 0, maxCostUsd: 0 },
        })
        fixture.ports.repositories.resolve = async () => repository
        const workspacePort = createAgentCandidateWorkspacePort()
        const materialize = fixture.ports.workspaces.materialize
        fixture.ports.workspaces.materialize = (input) =>
          input.role === 'task' ? materialize(input) : workspacePort.materialize(input)

        const claimsDirectory = join(root, 'claims')
        const claimStore = new FileAgentCandidateExecutionClaimStore({ directory: claimsDirectory })
        const { adapter, create, outputArtifacts } = await executionOnDisk(
          fixture,
          claimStore,
          root,
        )
        const execute = adapter.executor.execute.bind(adapter.executor)
        if (variant === 'wrong root') {
          vi.spyOn(adapter.executor, 'execute').mockImplementation((request, context) =>
            execute(
              { ...request, roots: { ...request.roots, candidateRoot: join(root, 'other') } },
              context,
            ),
          )
        }
        if (variant === 'changed bytes') {
          vi.spyOn(adapter.executor, 'execute').mockImplementation((request, context) => {
            const candidate = request.inputs.candidate!
            const files = candidate.files.map((file) =>
              file.path === entrypoint ? { ...file, bytes: program('unsigned') } : file,
            )
            return execute(
              { ...request, inputs: { ...request.inputs, candidate: { ...candidate, files } } },
              context,
            )
          })
        }
        const paired = () => {
          const experiment = candidateExperiment(fixture, candidate)
          const cell = candidateCell(experiment, fixture)
          return variant === 'git-patch'
            ? searchCell(
                experiment,
                cell,
                adapter,
                fixture,
                claimStore,
                claimsDirectory,
                outputArtifacts,
              )
            : adapter.execute(cell)
        }
        const run =
          variant === 'standalone'
            ? executeStandaloneCell(adapter, candidate, fixture, claimsDirectory, outputArtifacts)
            : paired()
        const expectedFailure = {
          'profile overlap': /candidate code paths overlap profile or instruction files/,
          'wrong root': /candidate workspace does not match the sealed execution plan and receipt/,
          'changed bytes': /workspace executor files do not match the signed manifest/,
          'no-op': undefined,
          'git-patch': undefined,
          standalone: undefined,
        }[variant]
        if (expectedFailure) {
          await expect(run).rejects.toThrow(expectedFailure)
          expect(create).not.toHaveBeenCalled()
          return
        }
        const result = await run
        expect(create).toHaveBeenCalledWith(
          expect.objectContaining({ egress: { mode: 'blocked' } }),
        )
        expect(result.receipt.termination).toEqual({ kind: 'exit', exitCode: 0 })
        expect(result.materializationReceipt).toMatchObject({
          codeKind: variant === 'standalone' ? 'git-patch' : variant,
          candidateWorkspace: workspace.snapshot,
        })
        const outcome = result.receipt.taskOutcome.material.outcome
        if (outcome.kind !== 'output') throw new Error('expected the exact process output')
        expect(
          JSON.parse(Buffer.from(await outputArtifacts.read(outcome.artifact)).toString('utf8')),
        ).toEqual({
          value: worktree ? 'patched' : 'baseline',
          mode: 0o755,
          profile,
          knowledge,
          retrieval: { topK: 4 },
        })
      } finally {
        if (worktree) await worktrees.discard(worktree)
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it('declares and enforces its bounded capability', async () => {
    expect(exactProcessCandidateExperimentExecutionSupport).toEqual({
      outcomes: ['output'],
      outputMediaTypes: ['text/*', 'application/json', '*+json'],
      code: ['disabled', 'no-op', 'git-patch'],
      memory: ['disabled'],
      knowledge: true,
      profile: {
        mcpTransports: ['stdio'],
        remoteMcp: false,
        tools: false,
        permissions: false,
        modes: false,
        confidential: false,
      },
      isolation: {
        freshEnvironment: true,
        exactProcess: true,
        egress: ['blocked', 'strict'],
      },
    })
    expect(() =>
      createExactProcessCandidateExperimentExecutor({
        provider: { name: 'ordinary', capabilities: async () => ({}) } as AgentEnvironmentProvider,
        resources: TEST_RESOURCES,
        ports: {} as never,
        grader: {} as never,
        outputArtifacts: {} as never,
        traceStore: new InMemoryTraceStore(),
        claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
      }),
    ).toThrow(/does not implement exact processes/)

    const exact = exactProvider({
      create: vi.fn(async () => {
        throw new Error('unsupported requests must fail before environment creation')
      }),
    })
    const adapter = createExactProcessCandidateExperimentExecutor({
      provider: environmentProvider(exact),
      resources: TEST_RESOURCES,
      ports: {} as never,
      grader: {} as never,
      outputArtifacts: {} as never,
      traceStore: new InMemoryTraceStore(),
      claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
    })
    const request = minimalExecutorRequest()

    await expect(
      adapter.executor.execute(
        withRequest(request, { taskOutcome: { kind: 'workspace' } }),
        {} as never,
      ),
    ).rejects.toThrow(/workspace outcomes; use Pier/)
    await expect(
      adapter.executor.execute(withRequest(request, { codeKind: 'no-op' }), {} as never),
    ).rejects.toThrow(/candidate workspace does not match the sealed execution plan and receipt/)
    await expect(
      adapter.executor.execute(withRequest(request, { memoryMode: 'isolated' }), {} as never),
    ).rejects.toThrow(/isolated memory/)
    await expect(
      adapter.executor.execute(
        withRequest(request, { mediaType: 'application/octet-stream' }),
        {} as never,
      ),
    ).rejects.toThrow(/only UTF-8 text and JSON/)
    await expect(
      adapter.executor.execute(
        withRequest(request, { executable: 'codex', path: undefined }),
        {} as never,
      ),
    ).rejects.toThrow(/absolute or declare a signed PATH/)
  })

  it('writes workspace and agent-root profile files to separate execution roots', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 32)
    const workspaceInstructions = 'WORKSPACE PROFILE\n'
    const agentInstructions = 'AGENT PROFILE'
    const workspaceBytes = Buffer.from(workspaceInstructions, 'utf8')
    const candidate = redigestCandidateBundle(fixture.bundle, {
      profile: {
        ...fixture.bundle.profile,
        harness: 'pi',
        prompt: { instructions: [agentInstructions] },
        resources: {
          failOnError: true,
          files: [
            {
              path: 'AGENTS.md',
              resource: {
                kind: 'inline',
                name: 'workspace-agents',
                content: workspaceInstructions,
                sha256: sha256Bytes(workspaceBytes),
                byteLength: workspaceBytes.byteLength,
              },
            },
          ],
        },
      },
      execution: {
        ...fixture.bundle.execution,
        harness: 'pi',
        launch: { kind: 'container-command', executable: 'pi' },
      },
    })
    fixture.task = {
      ...fixture.task,
      executionRoots: { ...fixture.task.executionRoots, profileRoot: '/workspace/profile' },
    }
    const experiment = candidateExperiment(fixture, candidate)
    const setup = exactAdapter(fixture, completedProcess('{"accepted":true}\n'), () =>
      stoppedStatus(0),
    )

    await setup.adapter.execute(candidateCell(experiment, fixture))

    const writes = vi.mocked(setup.environment.writeFile).mock.calls
    const workspaceWrite = writes.find(([path]) => path === '/workspace/task/AGENTS.md')
    const agentWrite = writes.find(([path]) => path === '/workspace/profile/.pi/agent/AGENTS.md')
    expect(Buffer.from(workspaceWrite?.[1] ?? []).toString('utf8')).toBe(workspaceInstructions)
    expect(Buffer.from(agentWrite?.[1] ?? []).toString('utf8')).toBe(
      materializedContextFile(`${agentInstructions}\n`),
    )
    expect(writes.some(([path]) => path === '/workspace/task/.pi/agent/AGENTS.md')).toBe(false)
    expect(writes.some(([path]) => path === '/opt/candidate/AGENTS.md')).toBe(false)

    const [launch] = vi.mocked(setup.environment.process.spawn).mock.calls[0]!
    expect(launch?.env).toMatchObject({
      PI_CODING_AGENT_DIR: '/workspace/profile/.pi/agent',
      PI_CODING_AGENT_SESSION_DIR: '/workspace/profile/.pi/agent/sessions',
    })
  })

  it('blocks all egress when the signed task disables model calls', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 32)
    replaceCandidateFixtureTask(fixture, {
      limits: { ...fixture.task.task.limits, maxModelCalls: 0 },
    })
    const experiment = candidateExperiment(fixture)
    const process = completedProcess('{"accepted":true}\n')
    const { adapter, create } = exactAdapter(fixture, process, () => stoppedStatus(0))

    await adapter.execute(candidateCell(experiment, fixture))

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ egress: { mode: 'blocked' } }))
  })

  it('preserves a local immutable image id instead of constructing a registry reference', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 32)
    const manifestDigest = fixture.task.task.evaluatorTaskContainer.manifestDigest
    const localContainer = {
      ...fixture.task.task.evaluatorTaskContainer,
      image: manifestDigest,
    }
    replaceCandidateFixtureTask(fixture, { evaluatorTaskContainer: localContainer })
    fixture.ports.containers.resolve = async () => localContainer
    const process = completedProcess('{"accepted":true}\n')
    const { adapter, create } = exactAdapter(fixture, process, () => stoppedStatus(0))

    await adapter.execute(candidateCell(candidateExperiment(fixture), fixture))

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ image: manifestDigest }))
  })

  it('fails before creation when a provider does not declare the requested egress', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 32)
    const process = completedProcess('{"accepted":true}\n')
    const setup = exactAdapter(fixture, process, () => stoppedStatus(0), {
      egress: ['blocked'],
    })

    await expect(
      setup.adapter.execute(candidateCell(candidateExperiment(fixture), fixture)),
    ).rejects.toThrow(/does not declare strict exact egress/)
    expect(setup.create).not.toHaveBeenCalled()
  })

  it('recovers bounded output from exact metadata in a fresh worker', async () => {
    const executionPlanDigest = candidateSha('a')
    const process = completedProcess('{"recovered":true}\n')
    let destroyed = false
    const environment = exactEnvironment({
      id: 'environment-recovery',
      metadata: {
        kind: 'agent-candidate-execution',
        provider: 'test-exact',
        executionId: 'recovery-execution',
        executionPlanDigest,
        createInputDigest: candidateSha('b'),
        outputMaxBytes: 64,
      },
      process,
      status: () => stoppedStatus(0),
      spawned: () => true,
      destroy: async () => {
        destroyed = true
      },
    })
    const exact = exactProvider({
      create: vi.fn(async () => environment),
      environment,
      destroyed: () => destroyed,
    })
    const adapter = createExactProcessCandidateExperimentExecutor({
      provider: environmentProvider(exact),
      resources: TEST_RESOURCES,
      ports: {} as never,
      grader: {} as never,
      outputArtifacts: {} as never,
      traceStore: new InMemoryTraceStore(),
      claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
      resultTimeoutMs: 100,
    })
    const request = { executionId: 'recovery-execution', executionPlanDigest }
    const signal = new AbortController().signal

    const capture = await adapter.executor.capture(request, {
      traceStore: new InMemoryTraceStore(),
      signal,
    })
    await adapter.executor.dispose?.(request, { signal })

    expect(Buffer.from(capture.taskOutcome?.bytes ?? []).toString('utf8')).toBe(
      '{"recovered":true}\n',
    )
    expect(destroyed).toBe(true)
  })

  it('retries a transient capability lookup during recovery', async () => {
    const executionPlanDigest = candidateSha('a')
    const environment = exactEnvironment({
      id: 'environment-capability-retry',
      metadata: {
        kind: 'agent-candidate-execution',
        provider: 'test-exact',
        executionId: 'capability-retry-execution',
        executionPlanDigest,
        createInputDigest: candidateSha('b'),
        outputMaxBytes: 64,
      },
      process: completedProcess('{"recovered":true}\n'),
      status: () => stoppedStatus(0),
      spawned: () => true,
      destroy: async () => undefined,
    })
    const exact = exactProvider({ create: vi.fn(async () => environment), environment })
    const capabilities = vi
      .fn<AgentEnvironmentProvider['capabilities']>()
      .mockRejectedValueOnce(new Error('temporary capability failure'))
      .mockResolvedValue({
        exactProcess: { egress: ['blocked', 'strict'] },
      } as AgentEnvironmentCapabilities)
    const provider = { ...environmentProvider(exact), capabilities }
    const adapter = createExactProcessCandidateExperimentExecutor({
      provider,
      resources: TEST_RESOURCES,
      ports: {} as never,
      grader: {} as never,
      outputArtifacts: {} as never,
      traceStore: new InMemoryTraceStore(),
      claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
    })
    const request = {
      executionId: 'capability-retry-execution',
      executionPlanDigest,
    }
    const context = {
      traceStore: new InMemoryTraceStore(),
      reason: 'failed' as const,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 1_000,
    }

    await expect(adapter.executor.stop(request, context)).rejects.toThrow(
      'temporary capability failure',
    )
    await expect(adapter.executor.stop(request, context)).resolves.toEqual({
      stopped: true,
    })
    expect(capabilities).toHaveBeenCalledTimes(2)
  })

  it('waits for process death after a provider accepts a kill request', async () => {
    const executionPlanDigest = candidateSha('a')
    let running = true
    let termination: AgentCandidateTermination | undefined
    let resolveWait!: (termination: AgentCandidateTermination) => void
    const wait = new Promise<AgentCandidateTermination>((resolve) => {
      resolveWait = resolve
    })
    const status = () => ({ ...stoppedStatus(137, termination), running })
    const kill = vi.fn(async () => {
      setTimeout(() => {
        running = false
        termination = { kind: 'cancelled' }
        resolveWait(termination)
      }, 5)
    })
    const process = exactProcess({
      wait: async () => await wait,
      status,
      stdout: async function* () {},
      kill,
    })
    const environment = exactEnvironment({
      id: 'environment-delayed-stop',
      metadata: {
        kind: 'agent-candidate-execution',
        provider: 'test-exact',
        executionId: 'delayed-stop-execution',
        executionPlanDigest,
        createInputDigest: candidateSha('b'),
        outputMaxBytes: 64,
      },
      process,
      status,
      spawned: () => true,
      destroy: async () => undefined,
    })
    const exact = exactProvider({ create: vi.fn(async () => environment), environment })
    const adapter = createExactProcessCandidateExperimentExecutor({
      provider: environmentProvider(exact),
      resources: TEST_RESOURCES,
      ports: {} as never,
      grader: {} as never,
      outputArtifacts: {} as never,
      traceStore: new InMemoryTraceStore(),
      claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
    })
    const signal = new AbortController().signal

    await adapter.executor.stop(
      { executionId: 'delayed-stop-execution', executionPlanDigest },
      {
        traceStore: new InMemoryTraceStore(),
        reason: 'failed',
        signal,
        deadlineAtMs: Date.now() + 1_000,
      },
    )

    expect(kill).toHaveBeenCalledOnce()
    expect(status()).toMatchObject({ running: false, termination: { kind: 'cancelled' } })
  })

  it('kills oversized output and destroys the failed environment', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 4)
    const experiment = candidateExperiment(fixture)
    let running = true
    let termination: AgentCandidateTermination | undefined
    let resolveWait!: (termination: AgentCandidateTermination) => void
    const wait = new Promise<AgentCandidateTermination>((resolve) => {
      resolveWait = resolve
    })
    const status = () => ({ ...stoppedStatus(137, termination), running })
    const kill = vi.fn(async () => {
      running = false
      termination = { kind: 'cancelled' }
      resolveWait(termination)
    })
    const process = exactProcess({
      wait: async () => await wait,
      status,
      stdout: async function* () {
        yield 'too-long'
      },
      kill,
    })
    const { adapter, destroyed } = exactAdapter(fixture, process, status)

    await expect(adapter.execute(candidateCell(experiment, fixture))).rejects.toThrow(
      /output exceeds/,
    )
    expect(kill).toHaveBeenCalledOnce()
    expect(destroyed()).toBe(true)
  })

  it('records the Runtime timeout and destroys the environment', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 32)
    // The task timeout is also the result deadline for finalizing the timed-out run's evidence,
    // so it must cover that work on a loaded host: at 100 ms a self-hosted publish runner missed it.
    replaceCandidateFixtureTask(fixture, {
      limits: { ...fixture.task.task.limits, timeoutMs: TIMED_OUT_TASK_MS },
    })
    const experiment = candidateExperiment(fixture)
    let running = true
    let termination: AgentCandidateTermination | undefined
    let resolveWait!: (termination: AgentCandidateTermination) => void
    const wait = new Promise<AgentCandidateTermination>((resolve) => {
      resolveWait = resolve
    })
    const status = () => ({ ...stoppedStatus(137, termination), running })
    const kill = vi.fn(async () => {
      running = false
      termination = { kind: 'cancelled' }
      resolveWait(termination)
    })
    const process = exactProcess({
      wait: async () => await wait,
      status,
      stdout: async function* () {
        yield 'partial'
      },
      kill,
    })
    const { adapter, destroyed } = exactAdapter(fixture, process, status)

    const evidence = await adapter.execute(candidateCell(experiment, fixture))
    expect(evidence.receipt.termination).toEqual({ kind: 'timeout', timeoutMs: TIMED_OUT_TASK_MS })
    expect(kill).toHaveBeenCalledOnce()
    expect(destroyed()).toBe(true)
  })

  it('does not dispose an environment whose close leaves an agent unproven, found again or not', async () => {
    const executionPlanDigest = candidateSha('a')
    let closes = 0
    const environment = exactEnvironment({
      id: 'environment-unproven',
      metadata: {
        kind: 'agent-candidate-execution',
        provider: 'test-exact',
        executionId: 'unproven-execution',
        executionPlanDigest,
        createInputDigest: candidateSha('b'),
        outputMaxBytes: 64,
      },
      process: completedProcess(''),
      status: () => stoppedStatus(0),
      spawned: () => true,
      destroy: (async () => {
        closes += 1
        if (closes > 1) throw new Error('environment not found')
        return { agentMayStillBeRunning: [{ runId: 'run-7' }] }
      }) as unknown as AgentExactProcessEnvironment['destroy'],
    })
    const adapter = createExactProcessCandidateExperimentExecutor({
      provider: environmentProvider(
        exactProvider({
          create: vi.fn(async () => environment),
          environment,
          destroyed: () => closes > 0,
        }),
      ),
      resources: TEST_RESOURCES,
      ports: {} as never,
      grader: {} as never,
      outputArtifacts: {} as never,
      traceStore: new InMemoryTraceStore(),
      claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
    })
    const request = { executionId: 'unproven-execution', executionPlanDigest }
    const signal = new AbortController().signal

    await expect(adapter.executor.dispose?.(request, { signal })).rejects.toThrow(/not proven/)
    await expect(adapter.executor.dispose?.(request, { signal })).rejects.toThrow(/not proven/)
    expect(closes).toBe(2)
  })

  it('fails before durable success when environment destruction is not proven', async () => {
    const fixture = createCandidateOutputExecutionFixture('application/json', 32)
    const experiment = candidateExperiment(fixture)
    const process = completedProcess('{"accepted":true}\n')
    const setup = exactAdapter(fixture, process, () => stoppedStatus(0), undefined, true)

    await expect(adapterExecution(setup.adapter, experiment, fixture)).rejects.toThrow(
      /resource disposal|disposal is not proven/,
    )
    expect(setup.environment.destroy).toHaveBeenCalledOnce()
  })
})

function candidateExperiment(
  fixture: ReturnType<typeof createCandidateOutputExecutionFixture>,
  candidate: AgentCandidateBundle = redigestCandidateBundle(fixture.bundle, {
    profile: {
      ...fixture.bundle.profile,
      prompt: { ...fixture.bundle.profile.prompt, systemPrompt: 'Candidate prompt.' },
    },
  }),
): AgentCandidateExperiment {
  return sealCandidateExperiment({
    kind: 'agent-candidate-experiment',
    digestAlgorithm: 'rfc8785-sha256',
    baseline: fixture.bundle,
    candidate,
    candidateLineage: { source: 'human' },
    benchmark: sealCandidateBenchmarkSuite({
      tasks: [fixture.task.task],
      reps: 1,
      seeds: [101],
    }),
    policy: {
      confidenceLevel: 0.95,
      resamples: 500,
      bootstrapSeed: 1_337,
      deltaThreshold: 0,
      minProductiveRuns: 3,
      budgetUsd: 1,
      criticalDimensions: [],
      regressionTolerance: 0.05,
    },
  })
}

async function exactKnowledge(
  bytes: Uint8Array,
  retrieval: Uint8Array,
): Promise<AgentCandidateKnowledge> {
  const root = makeTempRoot('exact-process-knowledge-')
  try {
    const path = 'knowledge/runbook.md'
    const filename = join(root, path)
    mkdirSync(dirname(filename), { recursive: true })
    writeFileSync(filename, bytes)
    chmodSync(filename, 0o644)
    const candidateHash = sha256DigestSchema.parse(`sha256:${await hashKnowledgeBase(root)}`)
    const { snapshot } = await captureAgentCandidateWorkspaceFiles([{ path, mode: 0o644, bytes }])
    return {
      candidate: {
        kind: 'knowledge-improvement-candidate',
        runId: 'knowledge-run-1',
        candidateId: 'knowledge-candidate-1',
        goalHash: candidateSha('1'),
        baseHash: candidateSha('2'),
        candidateHash,
        evidenceHash: candidateSha('4'),
        promotionPlanHash: candidateSha('5'),
      },
      snapshot,
      retrievalConfig: embeddedCandidateArtifact(retrieval),
      evaluation: embeddedCandidateArtifact(Buffer.from('{"score":1}\n')),
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function executionOnDisk(
  fixture: ReturnType<typeof createCandidateOutputExecutionFixture>,
  claimStore: AgentCandidateExecutionClaimStore,
  directory: string,
) {
  let executed: AgentExactProcess | undefined
  let destroyed = false
  const environment = exactEnvironment({
    process: completedProcess(''),
    status: () => stoppedStatus(0),
    spawned: () => executed !== undefined,
    run: async (launch) => {
      const result = spawnSync(launch.executable, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        input: launch.stdin,
        encoding: 'utf8',
        timeout: 5_000,
      })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`exact test process failed: ${result.stderr}`)
      executed = completedProcess(result.stdout)
      return executed
    },
    write: async (path, bytes, { mode }) => {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, bytes)
      chmodSync(path, mode)
    },
    destroy: async () => {
      destroyed = true
    },
  })
  const create = vi.fn(async (input: CreateAgentExactProcessEnvironmentInput) => {
    setEnvironmentMetadata(environment, input.metadata)
    return environment
  })
  const outputArtifacts = createPrivateCasArtifactPort(directory, 'exact-process-test')
  const artifact = await outputArtifacts.put({
    executionId: 'exact-process-test',
    purpose: 'grader-evidence',
    bytes: Buffer.from(`
      const output = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      process.stdout.write(JSON.stringify({ passed: output.value === 'patched' }));
    `),
  })
  const grader = { ...fixture.task.task.grader, artifact }
  replaceCandidateFixtureTask(fixture, { grader })
  const adapter = createExactProcessCandidateExperimentExecutor({
    provider: environmentProvider(
      exactProvider({ create, environment, destroyed: () => destroyed }),
    ),
    resources: TEST_RESOURCES,
    ports: fixture.ports,
    outputArtifacts,
    grader: {
      ...grader,
      async run({ implementation, outcome }) {
        if (outcome.kind !== 'output') throw new Error('expected worker output')
        const evidence = execFileSync(
          process.execPath,
          ['-e', Buffer.from(implementation.bytes).toString('utf8')],
          {
            input: outcome.bytes,
            timeout: 5_000,
          },
        )
        const { passed } = JSON.parse(evidence.toString('utf8')) as { passed: boolean }
        return {
          evaluation: {
            passed,
            score: Number(passed),
            dimensions: { tests: Number(passed) },
            raw: {},
          },
          evidence,
          binding: {
            implementationDigest: sha256Bytes(implementation.bytes),
            taskOutcomeDigest: outcome.evidence.digest,
            outputDigest: sha256Bytes(evidence),
          },
        }
      },
    },
    traceStore: new InMemoryTraceStore(),
    claimStore,
  })
  return { adapter, create, outputArtifacts }
}

async function executeStandaloneCell(
  adapter: ReturnType<typeof createExactProcessCandidateExperimentExecutor>,
  bundle: AgentCandidateBundle,
  fixture: ReturnType<typeof createCandidateOutputExecutionFixture>,
  claimsDirectory: string,
  artifacts: Awaited<ReturnType<typeof executionOnDisk>>['outputArtifacts'],
) {
  const task = fixture.task.task
  const benchmark = sealCandidateBenchmarkSuite({ tasks: [task], reps: 1, seeds: [101] })
  const scope = {
    searchId: 'standalone-code-and-knowledge',
    cellId: 'root-candidate-check',
    split: 'train' as const,
    unitId: task.scenario.id,
    taskId: task.scenario.id,
    repetition: 0,
    bundleDigest: bundle.digest,
    knowledgeRole: 'candidate' as const,
  }
  const admission = sealAgentCandidateSearchAdmission({
    kind: 'agent-candidate-search-admission-v1',
    ...scope,
    taskIndex: 0,
    taskDigest: task.digest,
    suiteDigest: benchmark.suite.digest,
    seed: 101,
  })
  const input = {
    bundle,
    admission,
    approved: { ...scope, benchmark },
    executionRoots: fixture.task.executionRoots,
    stagingRoots: fixture.task.stagingRoots,
  }
  await expect(
    adapter.executeSearch({
      ...input,
      approved: { ...input.approved, bundleDigest: candidateSha('a') },
    }),
  ).rejects.toThrow('does not match the approved cell and benchmark')

  const work: SearchCellWork<AgentCandidateBundle> = {
    ...scope,
    artifact: bundle,
    nodeId: 'root',
    rep: 0,
    stage: 'root',
    lane: 'deterministic',
    attempt: 1,
    runId: `${scope.cellId}:1`,
    signal: new AbortController().signal,
  }
  const pinned = {
    taskId: work.taskId,
    unitId: work.unitId,
    source: { uri: 'test://exact-candidate-search', revision: task.scenario.scenarioDigest },
  }
  const search = {
    lanes: [{ name: work.lane, costCap: 'hard' as const, capacity: 2, cellUsd: 0 }],
    place: () => work.lane,
    splits: { train: [pinned], selection: [], test: [pinned] },
    admit: async () => ({ admission, approved: input.approved }),
    async execute() {
      throw new Error('a standalone search must not construct an experiment')
    },
    retainedArtifacts: artifacts,
    verification: fixture.ports,
  }
  const claims = new FileAgentCandidateExecutionClaimStore({ directory: claimsDirectory })
  let executed: AgentCandidateSearchExecutionEvidence | undefined
  let failure: unknown
  const searchExecutor = createExactCandidateSearchExecutor({
    ...search,
    claimStore: claims,
    async executeSearch(cell) {
      try {
        executed = await adapter.executeSearch({ ...input, ...cell })
        return executed
      } catch (error) {
        failure = error
        throw error
      }
    },
  })
  await expect(searchExecutor.run({ ...work, split: 'test', stage: 'claim' })).rejects.toThrow(
    'final cells require a paired experiment',
  )
  const outcome = await searchExecutor.run(work)
  expect(outcome, failure instanceof Error ? failure.stack : String(failure)).toMatchObject({
    outcome: { status: 'passed', score: 1, metrics: { tests: 1 } },
    accounting: { cost: { status: 'known', usd: 0, source: 'free' } },
  })
  const reopened = createExactCandidateSearchExecutor({
    ...search,
    claimStore: new FileAgentCandidateExecutionClaimStore({ directory: claimsDirectory }),
    async executeSearch() {
      throw new Error('a settled search cell must not launch twice')
    },
  })
  expect(await reopened.adopt(work)).toEqual(outcome)
  expect(await reopened.run(work)).toEqual(outcome)
  if (!executed) throw new Error('standalone candidate did not execute')
  const result = executed
  const plan = result.materializationReceipt.executionPlan.material
  expect(plan.runCell.admission).toEqual(admission)
  expect(result.receipt.benchmarkResult.material).toMatchObject({ score: 1, passed: true })
  expect(result.receipt.modelSettlement.material.usage).toMatchObject({
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsdNanos: 0,
  })
  const record = await claims.getAttempt({ executionId: plan.executionId, attempt: 1 })
  if (record?.terminal?.status !== 'succeeded') throw new Error('standalone attempt did not settle')
  expect(sha256Bytes(await artifacts.read(record.terminal.runReceipt))).toBe(result.receipt.digest)
  expect(sha256Bytes(await artifacts.read(record.claim.preparationEvidence.executionPlan))).toBe(
    result.materializationReceipt.executionPlan.digest,
  )
  return result
}

async function searchCell(
  experiment: AgentCandidateExperiment,
  cell: ReturnType<typeof candidateCell>,
  adapter: ReturnType<typeof createExactProcessCandidateExperimentExecutor>,
  fixture: ReturnType<typeof createCandidateOutputExecutionFixture>,
  claimStore: FileAgentCandidateExecutionClaimStore,
  claimsDirectory: string,
  outputArtifacts: Awaited<ReturnType<typeof executionOnDisk>>['outputArtifacts'],
): Promise<CandidateExecutionEvidence> {
  const scenario = cell.task.scenario
  const source = { uri: 'test://exact-candidate-search', revision: scenario.scenarioDigest }
  const work: SearchCellWork<AgentCandidateBundle> = {
    searchId: 'exact-code-and-knowledge',
    cellId: 'candidate-independent-check',
    artifact: experiment.candidate,
    nodeId: 'candidate',
    taskId: scenario.id,
    unitId: scenario.id,
    split: 'test',
    rep: 0,
    stage: 'claim',
    lane: 'deterministic',
    attempt: 1,
    runId: 'candidate-independent-check:1',
    signal: new AbortController().signal,
  }
  const inputs = {
    lanes: [{ name: work.lane, costCap: 'hard' as const, capacity: 2, cellUsd: 0 }],
    place: () => work.lane,
    splits: {
      train: [],
      selection: [],
      test: [{ taskId: work.taskId, unitId: work.unitId, source }],
    },
    admit: async () => ({ experiment, arm: 'candidate' as const, taskIndex: 0 }),
    retainedArtifacts: outputArtifacts,
    verification: fixture.ports,
  }
  let executed: CandidateExecutionEvidence | undefined
  const executor = createExactCandidateSearchExecutor({
    ...inputs,
    claimStore,
    async execute(input) {
      executed = await adapter.execute({ ...cell, ...input })
      return executed
    },
  })
  expect(await executor.adopt(work)).toBeNull()
  await expect(executor.run({ ...work, artifact: experiment.baseline })).rejects.toThrow(
    'does not match its admitted experiment',
  )
  const result = await executor.run(work)
  expect(result).toMatchObject({
    outcome: { status: 'passed', score: 1, metrics: { tests: 1 } },
    accounting: {
      tokens: { status: 'known', inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      cost: { status: 'known', usd: 0, source: 'free' },
    },
    identity: { model: { unknown: 'no model was called' } },
  })
  const reopened = createExactCandidateSearchExecutor({
    ...inputs,
    claimStore: new FileAgentCandidateExecutionClaimStore({ directory: claimsDirectory }),
    execute: async () => {
      throw new Error('retained evidence must prevent redispatch')
    },
  })
  expect(await reopened.adopt(work)).toEqual(result)
  expect(await reopened.run(work)).toEqual(result)
  if (!executed) throw new Error('candidate was not executed')
  const receiptDigest = executed.receipt.digest
  expect(result.artifacts).toContainEqual(
    expect.objectContaining({ role: 'run-receipt', sha256: receiptDigest }),
  )
  const damaged = createExactCandidateSearchExecutor({
    ...inputs,
    claimStore,
    retainedArtifacts: {
      read: async (ref) =>
        ref.sha256 === receiptDigest ? Buffer.from('corrupt') : outputArtifacts.read(ref),
    },
    execute: async () => {
      throw new Error('damaged evidence must halt dispatch')
    },
  })
  await expect(damaged.run(work)).rejects.toThrow(/candidate artifact byte length/)
  return executed
}

function candidateCell(
  experiment: AgentCandidateExperiment,
  fixture: ReturnType<typeof createCandidateOutputExecutionFixture>,
) {
  const input: CandidateExperimentExecutionInput & {
    executionId: string
    executionRoots: typeof fixture.task.executionRoots
    stagingRoots: typeof fixture.task.stagingRoots
  } = {
    experiment,
    arm: 'candidate',
    bundle: experiment.candidate,
    task: experiment.benchmark.tasks[0]!,
    benchmarkCell: {
      suiteDigest: experiment.benchmark.suite.digest,
      taskIndex: 0,
      repetition: 0,
    },
    seed: 101,
    executionId: 'exact-process-execution-1',
    executionRoots: fixture.task.executionRoots,
    stagingRoots: fixture.task.stagingRoots,
  }
  return input
}

function completedProcess(output: string): AgentExactProcess {
  const termination = { kind: 'exit', exitCode: 0 } as const
  return exactProcess({
    wait: async () => termination,
    status: async () => stoppedStatus(0, termination),
    stdout: async function* () {
      yield output
    },
  })
}

function exactProcess(
  overrides: Partial<AgentExactProcess> & Pick<AgentExactProcess, 'wait' | 'status' | 'stdout'>,
): AgentExactProcess {
  return {
    pid: 42,
    kill: vi.fn(async () => undefined),
    stderr: async function* () {},
    ...overrides,
  }
}

function stoppedStatus(
  exitCode: number,
  termination: AgentCandidateTermination | undefined = { kind: 'exit', exitCode },
): AgentExactProcessStatus {
  return {
    pid: 42,
    running: false,
    exitCode,
    ...(termination ? { termination } : {}),
  }
}

function exactEnvironment(options: {
  id?: string
  metadata?: Record<string, unknown>
  process: AgentExactProcess
  status: () => AgentExactProcessStatus
  spawned: () => boolean
  setSpawned?: () => void
  run?: AgentExactProcessEnvironment['process']['spawn']
  write?: AgentExactProcessEnvironment['writeFile']
  destroy: AgentExactProcessEnvironment['destroy']
}): AgentExactProcessEnvironment {
  return {
    id: options.id ?? 'environment-candidate-test',
    provider: 'test-exact',
    metadata: options.metadata,
    process: {
      spawn: vi.fn(
        async (...args: Parameters<AgentExactProcessEnvironment['process']['spawn']>) => {
          options.setSpawned?.()
          return options.run ? await options.run(...args) : options.process
        },
      ),
      list: vi.fn(async () => (options.spawned() ? [options.status()] : [])),
      get: vi.fn(async () => options.process),
    },
    writeFile: vi.fn(options.write ?? (async () => undefined)),
    readFile: vi.fn(async () => new Uint8Array()),
    destroy: vi.fn(options.destroy),
  }
}

function exactProvider(options: {
  create: AgentExactProcessProvider['create']
  environment?: AgentExactProcessEnvironment
  destroyed?: () => boolean
}): AgentExactProcessProvider {
  return {
    create: options.create,
    get: vi.fn(async () =>
      options.environment && !options.destroyed?.() ? options.environment : null,
    ),
    list: vi.fn(async () =>
      options.environment && !options.destroyed?.() ? [options.environment] : [],
    ),
  }
}

function environmentProvider(
  exact: AgentExactProcessProvider,
  exactCapability: NonNullable<AgentEnvironmentCapabilities['exactProcess']> = {
    egress: ['blocked', 'strict'],
  },
): AgentEnvironmentProvider {
  return {
    name: 'test-exact',
    exactProcess: exact,
    capabilities: async () => ({ exactProcess: exactCapability }) as AgentEnvironmentCapabilities,
    create: async () => {
      throw new Error('ordinary environment creation must not run')
    },
  }
}

function setEnvironmentMetadata(
  environment: AgentExactProcessEnvironment,
  metadata: Record<string, unknown>,
): void {
  ;(environment as { metadata?: Record<string, unknown> }).metadata = metadata
}

function exactAdapter(
  fixture: ReturnType<typeof createCandidateOutputExecutionFixture>,
  process: AgentExactProcess,
  currentStatus: () => AgentExactProcessStatus,
  exactCapability?: NonNullable<AgentEnvironmentCapabilities['exactProcess']>,
  failDestroy = false,
) {
  let spawned = false
  let destroyed = false
  const environment = exactEnvironment({
    process,
    status: currentStatus,
    spawned: () => spawned,
    setSpawned: () => {
      spawned = true
    },
    destroy: async () => {
      if (failDestroy) throw new Error('environment destruction failed')
      destroyed = true
    },
  })
  const create = vi.fn(async (input: CreateAgentExactProcessEnvironmentInput) => {
    setEnvironmentMetadata(environment, input.metadata)
    return environment
  })
  const exact = exactProvider({ create, environment, destroyed: () => destroyed })
  const outputs = createCandidateOutputFixture()
  const adapter = createExactProcessCandidateExperimentExecutor({
    provider: environmentProvider(exact, exactCapability),
    resources: TEST_RESOURCES,
    ports: fixture.ports,
    ...outputs,
    traceStore: new InMemoryTraceStore(),
    claimStore: new InMemoryAgentCandidateExecutionClaimStore(),
  })
  return { adapter, environment, create, destroyed: () => destroyed }
}

function adapterExecution(
  adapter: ReturnType<typeof exactAdapter>['adapter'],
  experiment: AgentCandidateExperiment,
  fixture: ReturnType<typeof createCandidateOutputExecutionFixture>,
) {
  return adapter.execute(candidateCell(experiment, fixture))
}

function minimalExecutorRequest(): AgentCandidateExecutorRequest {
  return {
    benchmark: {
      task: { outcome: { kind: 'output', mediaType: 'text/plain', maxBytes: 10 } },
    },
    executionPlan: {
      value: {
        material: {
          codeKind: 'disabled',
          model: { access: { network: { mode: 'disabled' } } },
        },
      },
    },
    launch: { executable: '/usr/local/bin/codex', env: {} },
    inputs: {},
    roots: { taskRoot: '/workspace/task' },
    memory: { mode: 'disabled' },
  } as unknown as AgentCandidateExecutorRequest
}

function withRequest(
  request: AgentCandidateExecutorRequest,
  change: {
    taskOutcome?: { kind: 'workspace' }
    codeKind?: 'no-op'
    memoryMode?: 'isolated'
    mediaType?: string
    executable?: string
    path?: string
  },
): AgentCandidateExecutorRequest {
  const outcome = request.benchmark.task.outcome
  return {
    ...request,
    benchmark: {
      ...request.benchmark,
      task: {
        ...request.benchmark.task,
        outcome:
          change.taskOutcome ??
          (outcome.kind === 'output'
            ? { ...outcome, mediaType: change.mediaType ?? outcome.mediaType }
            : outcome),
      },
    },
    executionPlan: {
      ...request.executionPlan,
      value: {
        ...request.executionPlan.value,
        material: {
          ...request.executionPlan.value.material,
          codeKind: change.codeKind ?? request.executionPlan.value.material.codeKind,
        },
      },
    },
    launch: {
      ...request.launch,
      executable: change.executable ?? request.launch.executable,
      env: change.path === undefined ? {} : { PATH: change.path },
    },
    memory:
      change.memoryMode === 'isolated'
        ? ({ mode: 'isolated' } as AgentCandidateExecutorRequest['memory'])
        : request.memory,
  }
}
