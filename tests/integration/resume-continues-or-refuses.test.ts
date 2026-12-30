import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { recordValue } from '../../src/record-value'
import {
  createFileRunContext,
  createSupervisor,
  FileResultBlobStore,
  workerFromBackend,
} from '../../src/runtime/index'
import { type AgentGraph, runGraph } from '../../src/runtime/supervise/graph'
import { promptHandle } from '../../src/runtime/supervise/prompt-registry'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { scriptedDriverBrain } from '../kernel/scripted-brain'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

/**
 * A lead that asks for `continuity: 'resume'` gets the earlier worker's conversation, or a refusal.
 *
 * This provider keeps a conversation inside its environment, as a cloud computer does. The first
 * worker's environment goes when it settles. A new environment opens the earlier session id as an
 * empty session, so a resume that only carries the id over loses everything, and nothing says so.
 * How a resume is served is not this test's business: it asks what the second turn could know.
 */
it("an accepted resume knows the earlier worker's conversation, else it is refused", async () => {
  const directory = await mkdtemp(join(tmpdir(), 'resume-continues-or-refuses-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const codeWord = 'heron-42'

  /** What each turn could read: its own prompt, after what its session in that environment held. */
  const turns: Array<{ environmentId: string; sessionId: string; knows: string }> = []
  const conversations = new Map<string, Map<string, string[]>>()
  let environments = 0
  const native = nativeSeatProvider(directory)
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const admitted = await environment.dispatch!(turn)
      const sessions = conversations.get(environment.id) ?? new Map<string, string[]>()
      conversations.set(environment.id, sessions)
      const held = sessions.get(admitted.id) ?? []
      held.push(JSON.stringify([turn.prompt ?? null, turn.parts ?? null]))
      sessions.set(admitted.id, held)
      turns.push({ environmentId: environment.id, sessionId: admitted.id, knows: held.join('\n') })
      return admitted
    },
    async destroy(options) {
      conversations.delete(environment.id)
      return environment.destroy!(options)
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...native,
    create: async (input) => {
      environments++
      return wrap(await native.create(input))
    },
    get: async (id, options) => {
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }

  const helper = testAgentProfile('helper')
  const seen: Array<ReadonlyArray<Record<string, unknown>>> = []
  await superviseForTest(
    testAgentProfile('root', {
      harness: 'cli-base',
      tools: runtimeToolDeclarations('spawn_worker'),
    }),
    'Delegate.',
    {
      runId: 'resume-continues-or-refuses',
      runDir: join(directory, 'run'),
      backend: { backend: 'provider', provider },
      budget: { maxIterations: 20, maxTokens: 1000 },
      perWorker: { maxIterations: 4, maxTokens: 200 },
      maxDepth: 1,
      driverRetry: { enabled: false },
      finalizer: () => 'done',
      brain: scriptedDriverBrain(
        [
          {
            toolCalls: [
              {
                id: 'first',
                name: 'spawn_worker',
                arguments: { profile: helper, task: `The code word is ${codeWord}. Remember it.` },
              },
            ],
          },
          { content: 'waiting for the helper' },
          {
            toolCalls: [
              {
                id: 'resume',
                name: 'spawn_worker',
                arguments: {
                  profile: helper,
                  task: 'Which code word did I give you?',
                  continuity: 'resume',
                },
              },
            ],
          },
          { content: 'waiting for the helper' },
          { content: 'done' },
        ],
        seen,
      ),
    },
  )

  const reply = seen
    .flat()
    .find((message) => message.role === 'tool' && message.tool_call_id === 'resume')
  const answer = String(reply?.content)
  const trail = `the lead was told: ${answer}\nturns: ${JSON.stringify(turns, null, 1)}`
  expect(reply, trail).toBeDefined()
  expect(turns[0]?.knows, trail).toContain(codeWord)
  // A refusal can cite the earlier workerId inside its handoff.
  const outcome = JSON.parse(answer) as { workerId?: string; error?: string }
  if (outcome.workerId !== undefined) {
    expect(turns, trail).toHaveLength(2)
    expect(turns[1]!.knows, trail).toContain(codeWord)
  } else {
    // Refused before a second environment or turn was paid for, with the reason in the reply.
    expect(outcome.error, trail).toBe('resume-unavailable')
    expect(environments, trail).toBe(1)
    expect(turns, trail).toHaveLength(1)
  }
}, 120_000)

/** A provider that ends an environment, with its files and conversation, when its worker settles.
 *  Every turn leaves a draft there, after recording which files it found. */
async function draftingProvider() {
  const directory = await mkdtemp(join(tmpdir(), 'resume-drafts-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const turns: Array<{ environmentId: string; sessionId: string; found: string[] }> = []
  const drafts = new Map<string, string[]>()
  const native = nativeSeatProvider(directory)
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const admitted = await environment.dispatch!(turn)
      const found = drafts.get(environment.id) ?? []
      turns.push({ environmentId: environment.id, sessionId: admitted.id, found })
      drafts.set(environment.id, [...found, `draft-${turns.length}`])
      return admitted
    },
    session(id, options) {
      const session = environment.session!(id, options)
      return {
        ...session,
        async result() {
          const turn = 1 + turns.findIndex((entry) => entry.environmentId === environment.id)
          const text = JSON.stringify({ verdict: 'concerns', turn })
          return { ...(await session.result()), text }
        },
      }
    },
    async destroy(options) {
      drafts.delete(environment.id)
      return environment.destroy!(options)
    },
  })
  const provider: AgentEnvironmentProvider = {
    ...native,
    create: async (input) => wrap(await native.create(input)),
    get: async (id, options) => {
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }
  return { directory, provider, turns }
}

it('refuses a resume by name where the files would be gone, and says what to do instead', async () => {
  const { directory, provider, turns } = await draftingProvider()
  const profile = testAgentProfile('helper')
  const task = 'Collect the drafts.'
  type Spawn = (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** One lead process of the same run, whose helper declares resume as its default. */
  const lead = async (act: (spawn: Spawn) => Promise<void>) => {
    const context = createFileRunContext(join(directory, 'run'))
    const result = await createSupervisor().run(
      {
        name: 'lead',
        async act(_input, scope) {
          const coordination = createCoordinationTools({
            scope,
            blobs: context.blobs,
            makeWorkerAgent: workerFromBackend({ backend: 'provider', provider }),
            perWorker: { maxIterations: 2, maxTokens: 200 },
            continuityByProfile: { helper: 'resume' },
          })
          await coordination.ready()
          const tool = coordination.tools.find((entry) => entry.name === 'spawn_worker')!
          await act(async (args) => {
            const report = recordValue(await tool.handler({ profile, ...args })) ?? {}
            if (typeof report.workerId === 'string')
              await coordination.awaitSettlement([report.workerId], scope.signal)
            return report
          })
          return 'led'
        },
      },
      task,
      {
        ...context,
        runId: 'resume-by-name',
        rootIdentity: {
          profileDigest: canonicalCandidateDigest({ name: 'lead' }),
          taskDigest: canonicalCandidateDigest(task),
        },
        budget: { maxIterations: 12, maxTokens: 2000 },
        signal: AbortSignal.timeout(60_000),
      },
    )
    expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner', out: 'led' })
  }

  await lead(async (spawn) => {
    expect(await spawn({ task: 'Write a draft.' })).toMatchObject({ continuity: 'fresh' })
    const named = await spawn({ task: 'Extend your draft.', continuity: 'resume' })
    expect(named).toMatchObject({
      error: 'resume-unavailable',
      handoff: { assignment: { output: 'Write a draft.' } },
    })
    // It says why, and both ways on: a fresh worker with the handoff, or a steer where one is held.
    for (const part of ['files ended with its environment', 'omit continuity', 'steer_agent'])
      expect(named.reason).toContain(part)
    expect(turns).toHaveLength(1)

    // The reason, seen: the declared default does reopen the session, and it finds no draft.
    expect(await spawn({ task: 'Extend your draft.' })).toMatchObject({
      continuity: 'resume-pending',
      continuityNote: expect.stringContaining('resume-unverified'),
    })
    expect(turns).toHaveLength(2)
    expect(turns[1]!.sessionId).toBe(turns[0]!.sessionId)
    expect(turns[1]!.found).toEqual([])
  })

  // After a restart no session of the helper is known, so the same default starts over.
  await lead(async (spawn) => {
    expect(await spawn({ task: 'Extend your draft.' })).toMatchObject({
      continuity: 'fresh',
      continuityNote: expect.stringContaining('resume-unavailable'),
    })
    expect(turns).toHaveLength(3)
    expect(turns[2]!.sessionId).not.toBe(turns[0]!.sessionId)
  })
}, 120_000)

/** build → review → build once more, where the files end with their environment. */
async function repairOnce(onResumeUnavailable?: 'refuse') {
  const { directory, provider, turns } = await draftingProvider()
  const directive = promptHandle('delegates/worker-brief/v1')
  const graph: AgentGraph = {
    nodes: ['build', 'review'].map((id) => ({ id, profile: testAgentProfile(id) })),
    entry: [{ node: 'build', task: 'Build the change.' }],
    edges: [
      { kind: 'routes', from: 'build', to: 'review', directive },
      {
        kind: 'routes',
        from: 'review',
        to: 'build',
        when: { pointer: '/verdict', equals: 'concerns' },
        continuity: 'resume',
        ...(onResumeUnavailable === undefined ? {} : { onResumeUnavailable }),
        maxTraversals: 1,
        directive,
      },
      { kind: 'routes', from: 'review', to: { finish: 'reviewed' }, directive },
    ],
    deliverable: { describe: 'the reviewed build', check: () => true },
    budget: { maxIterations: 8, maxTokens: 10_000 },
  }
  const runDir = join(directory, 'run')
  const { result, ledger } = await runGraph(graph, {
    makeLeafAgent: workerFromBackend({ backend: 'provider', provider, outputFormat: 'json' }),
    runDir,
    runId: 'resume-route-choice',
    perWorker: { maxIterations: 1, maxTokens: 1_000 },
    driverRetry: { enabled: false },
    signal: AbortSignal.timeout(60_000),
  })
  const blobs = new FileResultBlobStore(join(runDir, 'blobs'))
  const builds = await Promise.all(
    result.tree.nodes.flatMap((node) =>
      node.label === 'build' && node.outRef ? [blobs.get(node.outRef)] : [],
    ),
  )
  return { result, turns, builds, rows: ledger.filter((row) => row.to === 'build') }
}

it('a resume route that declares refuse ends the flow and preserves the first result', async () => {
  const { result, turns, builds, rows } = await repairOnce('refuse')
  expect(result.kind, JSON.stringify(rows)).toBe('no-winner')
  expect(rows.at(-1)).toMatchObject({
    continuity: 'resume',
    outcome: 'unpropagated',
    reason: expect.stringContaining('resume-unavailable'),
  })
  // Refused before a third environment or turn was paid for.
  expect(turns).toHaveLength(2)
  expect(builds).toMatchObject([{ turn: 1 }])
}, 120_000)

it('a resume route that declares nothing reopens the session and says it is unverified', async () => {
  const { result, turns, rows } = await repairOnce()
  expect(result.kind, JSON.stringify(rows)).toBe('winner')
  expect(rows.at(-1)).toMatchObject({
    continuity: 'resume',
    outcome: 'delivered',
    reason: expect.stringContaining('resume-unverified'),
  })
  expect(turns).toHaveLength(4)
  expect(turns[2]!.sessionId).toBe(turns[0]!.sessionId)
  expect(turns[2]!.environmentId).not.toBe(turns[0]!.environmentId)
  expect(turns[2]!.found).toEqual([])
}, 120_000)
