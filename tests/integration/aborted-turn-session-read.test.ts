import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { providerAsExecutor } from '../../src/runtime/environment-provider/provider-executor-admission'
import {
  type HarnessTranscriptEvidence,
  harnessTranscriptArtifact,
} from '../../src/runtime/harness-transcript'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const execute = promisify(execFile)

/** Settles only by rejecting with the signal's reason once it aborts. */
function untilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal === undefined) return
    if (signal.aborted) reject(signal.reason)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

/**
 * A turn the caller aborts reads its session under its own bound, so the box is not destroyed
 * unread. record-first-autocorrelation-inequality-20261127a (GLM-5.4 on opencode): the root's
 * stream went quiet after 02:40:44Z while its box still reported `running`. The Lab's silence
 * keeper aborted the turn at 03:56:46Z. The turn's `execution-evidence` row at 03:56:46.702Z
 * carried `harnessTranscript: { status: 'unavailable', reason: 'enumeration-failed' }`, and
 * `environment-teardown` destroyed sandbox-4718c5a73958 at 03:56:53.872Z (spawn journal rows 7
 * and 13). The failure path had handed the session read the turn's own signal, which the abort
 * had already fired, so the box's `exec` refused the listing at once.
 *
 * The box here runs real processes and honors a signal as a real sandbox client does: an aborted
 * signal rejects the call before it reaches the box.
 */
it('a turn aborted while its box answers reads its session before the box is destroyed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aborted-turn-session-read-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const home = join(directory, 'home')
  const sessionPath = join(home, '.opencode/sessions/ses_root.json')
  const sessionContent = '{"id":"ses_root","parts":["reasoning part closed, then quiet"]}'
  const stateFile = join(directory, 'provider.json')
  const base = durableRetainedProvider(stateFile)
  let observing!: () => void
  const observed = new Promise<void>((resolve) => {
    observing = resolve
  })
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const admitted = await environment.dispatch!(turn)
      // The harness keeps its session inside the box.
      await mkdir(join(home, '.opencode/sessions'), { recursive: true })
      await writeFile(sessionPath, sessionContent)
      return admitted
    },
    session(id, options) {
      const session = environment.session!(id, options)
      return {
        ...session,
        status: async () => 'running',
        // The stream stays open and sends nothing more, and no result arrives.
        async *events(eventOptions) {
          observing()
          await untilAborted(eventOptions?.signal)
          yield* []
        },
        result: () => new Promise<never>(() => {}),
      }
    },
    async exec(command, execOptions) {
      const { stdout, stderr } = await execute('/bin/sh', ['-c', command], {
        cwd: directory,
        env: { PATH: process.env.PATH, HOME: home },
        ...(execOptions?.signal ? { signal: execOptions.signal } : {}),
      })
      return { stdout, stderr, exitCode: 0 }
    },
    async read(path, readOptions) {
      return readFile(path, {
        encoding: 'utf8',
        ...(readOptions?.signal ? { signal: readOptions.signal } : {}),
      })
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...base,
    create: async (input) => wrap(await base.create(input)),
    get: async (id) => {
      const environment = await base.get!(id)
      return environment ? wrap(environment) : null
    },
  }
  const context = createFileRunContext(join(directory, 'run'))
  const runId = 'aborted-turn-session-read'
  const result = await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        const spawned = scope.spawn(
          {
            name: 'quiet-child',
            async act() {
              throw new Error('the provider owns execution')
            },
            executorSpec: {
              profile: testAgentProfile('quiet-child'),
              harness: null,
              executorFactory: providerAsExecutor(provider),
            },
          },
          'work until quiet',
          { key: 'child', budget: { maxIterations: 1, maxTokens: 10 } },
        )
        if (!spawned.ok) throw new Error('child admission refused')
        await observed
        // The keeper's abort: the turn is stopped while its box still answers.
        spawned.handle.abort()
        expect(await scope.next()).toMatchObject({ kind: 'down' })
        return 'finished'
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
      retainedAtSettlement: 'release',
      budget: { maxIterations: 2, maxTokens: 20 },
    },
  )
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  const journal = (await context.journal.loadTree(runId)) ?? []
  const captures = (await Promise.all(
    journal.flatMap((event) =>
      event.kind === 'execution-evidence' ? [context.blobs.get(event.outRef)] : [],
    ),
  )) as Array<{ harnessTranscript: HarnessTranscriptEvidence }>
  // The read at the abort is the turn's own evidence; on main it is `enumeration-failed`.
  const atAbort = captures[0]?.harnessTranscript
  expect(atAbort, JSON.stringify(captures)).toMatchObject({ status: 'available' })
  const artifact = await harnessTranscriptArtifact(atAbort!, context.blobs)
  expect(artifact?.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: sessionPath, content: sessionContent }),
    ]),
  )
  // The box was destroyed after it was read.
  expect(
    journal.filter((event) => event.kind === 'environment-teardown' && event.destroyed),
  ).toHaveLength(1)
}, 120_000)
