import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  type AgentExactRunControlRef,
  type AgentRetainedFileOutputRequest,
  type AgentRunCancellationRequest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it } from 'vitest'
import { RuntimeRunStateError } from '../../src/errors'
import { createFileRunContext, createSupervisor } from '../../src/runtime'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import { RetainedExecutionPendingError } from '../../src/runtime/supervise/retained-executor'
import { RELEASE_DESTROY_MS } from '../../src/runtime/supervise/retained-owner-release'
import type { UsageEvent } from '../../src/runtime/supervise/types'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const execute = promisify(execFile)

// A real native process writes the declared file; the original submission is accepted, then the
// native stream is lost before the result commits, and the first transcript write fails.
it('keeps an accepted file turn pending when its transcript write fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-file-output-transcript-'))
  try {
    const workspace = join(directory, 'workspace')
    await mkdir(workspace)
    const worker = join(directory, 'worker.cjs')
    await writeFile(
      worker,
      `require('node:fs').writeFileSync(process.argv[2], 'retained report\\n')`,
    )
    const policy = { name: 'report', path: 'report.txt' }
    const base = durableRetainedProvider(join(directory, 'unused.json'))
    let controlRef: AgentExactRunControlRef | undefined
    let destroyed = 0
    let executor: ReturnType<ReturnType<typeof providerAsExecutor>> | undefined
    const provider: AgentEnvironmentProvider = {
      name: 'native-file',
      async capabilities() {
        const capabilities = await base.capabilities()
        return {
          ...capabilities,
          workspace: { ...capabilities.workspace, retainFileOutput: true },
        }
      },
      async create() {
        return environment
      },
      async get(id) {
        return id === environment.id ? environment : null
      },
    }
    const environment: AgentEnvironment = {
      id: 'native-file-environment',
      provider: provider.name,
      status: async () => 'running',
      async *stream() {
        yield* []
        throw new Error('retained dispatch must own execution')
      },
      async dispatch(input) {
        if (!input.sessionId || !input.executionId || !input.turnId)
          throw new Error('Runtime omitted retained coordinates')
        controlRef = {
          provider: provider.name,
          environmentId: environment.id,
          sessionId: input.sessionId,
          executionId: input.executionId,
          runId: input.turnId,
          requestDigest: canonicalCandidateDigest({ prompt: input.prompt, turnId: input.turnId }),
        }
        await execute(process.execPath, [worker, join(workspace, policy.path)])
        return { id: controlRef.sessionId, provider: provider.name, controlRef }
      },
      session(id) {
        if (!controlRef || id !== controlRef.sessionId) throw new Error('unknown native session')
        const ref = controlRef
        // The native stream and its result are lost after the submission was accepted.
        const result = async (): Promise<never> => {
          throw new Error('native result lost before the result committed')
        }
        return {
          id,
          controlRef: ref,
          status: async () => 'running',
          async *events() {
            // The original submission is accepted while its native stream is still open.
            await executor!.withFileOutput!(
              { summary: 'report written' },
              async (prepared, onAccepted) => {
                onAccepted()
                return prepared
              },
            )
            yield* []
            throw new Error('native stream lost before the result committed')
          },
          result,
          prompt: result,
          async cancelRun() {
            throw new Error('a stopped publication needs no cancellation')
          },
          async cancel() {
            throw new Error('a stopped publication needs no cancellation')
          },
        }
      },
      async retainFileOutput(request: AgentRetainedFileOutputRequest) {
        const bytes = await readFile(join(workspace, request.policy.path))
        return {
          status: 'published',
          publication: {
            controlRef: request.controlRef,
            policy: request.policy,
            source: {
              environmentId: environment.id,
              createdAt: new Date(0).toISOString(),
              filesystemIncarnationId: 'workspace-1',
              workspaceSnapshot: 'snapshot-1',
            },
            file: {
              path: request.policy.path,
              kind: 'regular',
              sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
              byteLength: bytes.byteLength,
            },
            providerReference: { snapshot: 'snapshot-1' },
            preserved: true,
          },
        }
      },
      async read(path) {
        return readFile(path, 'utf8')
      },
      async exec() {
        return { stdout: '', stderr: '', exitCode: 0 }
      },
      async destroy() {
        destroyed += 1
      },
    }
    const context = createFileRunContext(join(directory, 'run'))
    const put = context.blobs.put.bind(context.blobs)
    let transcriptWrites = 0
    context.blobs.put = async (ref, value) => {
      if ((value as { kind?: unknown })?.kind === 'harness-transcript' && ++transcriptWrites === 1)
        throw new Error('transcript store unavailable once')
      return put(ref, value)
    }
    const createExecutor = providerAsExecutor(provider, {})
    // The executor's own terminal outcome, observed beneath the supervisor.
    let failure: unknown
    let ended!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      ended = resolve
    })
    const runId = 'native-file-output'
    // A failed write of this record seals the controller's persistence (guardRunPersistence), so the
    // run itself ends unavailable; the retained turn underneath must still end pending.
    const run = createSupervisor().run(
      {
        name: 'root',
        async act(_task, scope) {
          const spawn = scope.spawn(
            {
              name: 'native-file',
              async act() {
                throw new Error('the provider owns execution')
              },
              executorSpec: {
                profile: testAgentProfile('native-file', { outputFile: policy }),
                harness: null,
                executorFactory: (spec, ctx) => {
                  const created = createExecutor(spec, ctx)
                  executor = created
                  return {
                    ...created,
                    async *execute(task, signal) {
                      try {
                        return yield* created.execute(task, signal)
                      } catch (error) {
                        failure = error
                        throw error
                      } finally {
                        ended()
                      }
                    },
                  }
                },
              },
            },
            'write the report',
            { budget: { maxIterations: 1, maxTokens: 100 } },
          )
          expect(spawn.ok).toBe(true)
          await turnEnded
          return 'observed'
        },
      },
      null,
      {
        ...context,
        runId,
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'root' }),
          taskDigest: canonicalCandidateDigest(null),
        },
        workerSlots: 1,
        retainedAtSettlement: 'keep',
        budget: { maxIterations: 2, maxTokens: 200 },
      },
    )
    await expect(run).rejects.toBeInstanceOf(RuntimeRunStateError)
    // The committed turn reports pending, as a persistence throw from settle() does.
    await turnEnded
    expect(failure).toBeInstanceOf(RetainedExecutionPendingError)
    // The source is kept for repair; the sealed store refused the retry instead of a raw throw.
    expect(destroyed).toBe(0)
    expect(transcriptWrites).toBe(1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

// #2610 releases a settling run's whole tree under one destroy deadline. A file-mode turn that
// failed before any file was accepted still owes its declared file, so that release keeps its box;
// the same turn without a declared file is destroyed inside the same deadline.
it.each([true, false])(
  'keeps a box with open file-output debt under the run release (file mode: %s)',
  async (fileMode) => {
    const directory = await mkdtemp(join(tmpdir(), 'provider-file-output-release-'))
    try {
      const base = durableRetainedProvider(join(directory, 'unused.json'))
      let controlRef: AgentExactRunControlRef | undefined
      let destroyed = 0
      const provider: AgentEnvironmentProvider = {
        name: 'native-file',
        async capabilities() {
          const capabilities = await base.capabilities()
          return {
            ...capabilities,
            workspace: { ...capabilities.workspace, retainFileOutput: true },
          }
        },
        async create() {
          return environment
        },
        async get(id) {
          return id === environment.id ? environment : null
        },
      }
      const environment: AgentEnvironment = {
        id: 'native-release-environment',
        provider: provider.name,
        status: async () => 'running',
        async *stream() {
          yield* []
          throw new Error('retained dispatch must own execution')
        },
        async dispatch(input) {
          if (!input.sessionId || !input.executionId || !input.turnId)
            throw new Error('Runtime omitted retained coordinates')
          controlRef = {
            provider: provider.name,
            environmentId: environment.id,
            sessionId: input.sessionId,
            executionId: input.executionId,
            runId: input.turnId,
            requestDigest: canonicalCandidateDigest({ prompt: input.prompt, turnId: input.turnId }),
          }
          // A real native process runs and exits non-zero without writing the declared file.
          await execute(process.execPath, ['-e', 'process.exitCode = 7']).catch(() => undefined)
          return { id: controlRef.sessionId, provider: provider.name, controlRef }
        },
        session(id) {
          if (!controlRef || id !== controlRef.sessionId) throw new Error('unknown native session')
          const ref = controlRef
          const failed = {
            id: 'native-result',
            type: 'result' as const,
            data: {
              ...ref,
              sequence: 1,
              occurredAt: new Date().toISOString(),
              success: false,
              finalText: '',
              error: 'native exit 7',
              errorCode: 'NATIVE_EXIT',
            },
          }
          const result = async () => ({
            text: '',
            success: false,
            sessionId: id,
            metadata: { ...ref },
          })
          return {
            id,
            controlRef: ref,
            status: async () => 'completed',
            async *events() {
              yield failed
            },
            result,
            prompt: result,
            async cancelRun(request: AgentRunCancellationRequest) {
              return {
                operationId: request.operationId,
                requestDigest: request.requestDigest,
                run: ref,
                status: 'accepted',
                effect: 'not_live',
              }
            },
            async cancel() {
              throw new Error('a finished native execution needs no cancellation')
            },
          }
        },
        async retainFileOutput() {
          throw new Error('no submission asked for the file')
        },
        async read(path) {
          return readFile(path, 'utf8')
        },
        async exec() {
          return { stdout: '', stderr: '', exitCode: 0 }
        },
        async destroy() {
          destroyed += 1
        },
      }
      const context = createFileRunContext(join(directory, 'run'))
      const createExecutor = providerAsExecutor(provider, {})
      const started = Date.now()
      await createSupervisor().run(
        {
          name: 'root',
          async act(_task, scope) {
            const spawn = scope.spawn(
              {
                name: 'native-release',
                async act() {
                  throw new Error('the provider owns execution')
                },
                executorSpec: {
                  profile: testAgentProfile(
                    'native-release',
                    fileMode ? { outputFile: { name: 'report', path: 'report.txt' } } : {},
                  ),
                  harness: null,
                  executorFactory: (spec, ctx) => createExecutor(spec, ctx),
                },
              },
              'write the report',
              { budget: { maxIterations: 1, maxTokens: 100 } },
            )
            expect(spawn.ok).toBe(true)
            await scope.next()
            return 'observed'
          },
        },
        null,
        {
          ...context,
          runId: `native-release-${fileMode}`,
          rootIdentity: {
            profileDigest: canonicalCandidateDigest({ name: 'root' }),
            taskDigest: canonicalCandidateDigest(null),
          },
          workerSlots: 1,
          retainedAtSettlement: 'release',
          budget: { maxIterations: 2, maxTokens: 200 },
        },
      )
      expect(destroyed).toBe(fileMode ? 0 : 1)
      expect(Date.now() - started).toBeLessThan(RELEASE_DESTROY_MS)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

// The estimate is reported as the turn settles. The evidence write that follows fails, and the
// accepted file settles the same turn once more.
it('counts a price estimate once when an accepted file outlives a failed write', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'provider-file-output-estimate-'))
  try {
    const base = durableRetainedProvider(join(directory, 'provider.json'))
    let executor: ReturnType<ReturnType<typeof providerAsExecutor>> | undefined
    let streamed!: () => void
    const streamEnded = new Promise<void>((resolve) => {
      streamed = resolve
    })
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      session: (...args) => {
        const session = environment.session!(...args)
        return {
          ...session,
          // The exact result ends the observation, so it follows the last frame.
          result: async (options) => {
            await streamEnded
            return session.result(options)
          },
          async *events(options) {
            await executor!.withFileOutput!({ summary: 'done' }, async (prepared, onAccepted) => {
              onAccepted()
              return prepared
            })
            yield* session.events(options)
            yield {
              type: 'usage',
              data: { usageMode: 'delta', estimatedCostUsd: 0.25 },
              usage: { inputTokens: 3, outputTokens: 2 },
            }
            streamed()
            yield { type: 'result', data: { finalText: 'report written', success: true } }
          },
        }
      },
      retainFileOutput: async (request: AgentRetainedFileOutputRequest) => ({
        status: 'published',
        publication: {
          controlRef: request.controlRef,
          policy: request.policy,
          source: {
            environmentId: environment.id,
            createdAt: new Date(0).toISOString(),
            filesystemIncarnationId: 'workspace-1',
            workspaceSnapshot: 'snapshot-1',
          },
          file: {
            path: request.policy.path,
            kind: 'regular',
            sha256: `sha256:${createHash('sha256').update('report').digest('hex')}`,
            byteLength: 6,
          },
          providerReference: { snapshot: 'snapshot-1' },
          preserved: true,
        },
      }),
    })
    const provider: AgentEnvironmentProvider = {
      ...base,
      async capabilities() {
        const capabilities = await base.capabilities()
        return {
          ...capabilities,
          workspace: { ...capabilities.workspace, retainFileOutput: true },
        }
      },
      create: async (input) => wrap(await base.create(input)),
      get: async (id) => {
        const environment = await base.get!(id)
        return environment && wrap(environment)
      },
    }
    const createExecutor = providerAsExecutor(provider, {})
    const context = createFileRunContext(join(directory, 'run'))
    const put = context.blobs.put.bind(context.blobs)
    let refused = 0
    context.blobs.put = async (ref, value) => {
      if (value !== null && typeof value === 'object' && 'content' in value && 'events' in value) {
        refused += 1
        throw new Error('evidence store unavailable')
      }
      return put(ref, value)
    }
    const costs: UsageEvent[] = []
    let ended!: () => void
    const turnEnded = new Promise<void>((resolve) => {
      ended = resolve
    })
    const run = createSupervisor().run(
      {
        name: 'root',
        async act(_task, scope) {
          const agent = {
            name: 'reporter',
            act: async () => 'unused',
            executorSpec: {
              profile: testAgentProfile('reporter', {
                outputFile: { name: 'report', path: 'report.txt' },
              }),
              harness: null,
              executorFactory: (...args: Parameters<typeof createExecutor>) => {
                const created = createExecutor(...args)
                executor = created
                return {
                  ...created,
                  async *execute(task: unknown, signal: AbortSignal) {
                    try {
                      for await (const event of created.execute(task, signal)) {
                        if (event.kind === 'cost') costs.push(event)
                        yield event
                      }
                    } finally {
                      ended()
                    }
                  },
                }
              },
            },
          }
          const budget = { maxIterations: 1, maxTokens: 100 }
          expect(scope.spawn(agent, 'write the report', { budget }).ok).toBe(true)
          await turnEnded
          return 'finished'
        },
      },
      null,
      {
        ...context,
        runId: 'estimate',
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'root' }),
          taskDigest: canonicalCandidateDigest(null),
        },
        budget: { maxIterations: 2, maxTokens: 200 },
      },
    )
    // A failed store write seals the run's record, so the run ends unavailable.
    await expect(run).rejects.toBeInstanceOf(RuntimeRunStateError)
    await turnEnded
    expect(refused).toBe(1)
    expect(costs).toMatchObject([{ usd: 0.25, usdEstimated: 0.25, usdKnown: false }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
