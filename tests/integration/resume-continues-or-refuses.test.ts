import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { FileResultBlobStore, workerFromBackend } from '../../src/runtime/index'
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

/** build → review → build once more, where a conversation ends with its environment. */
async function repairOnce(onResumeUnavailable?: 'refuse' | 'fresh') {
  const directory = await mkdtemp(join(tmpdir(), 'resume-route-choice-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const turns: Array<{ environmentId: string; sessionId: string }> = []
  const native = nativeSeatProvider(directory)
  const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
    ...environment,
    async dispatch(turn) {
      const admitted = await environment.dispatch!(turn)
      turns.push({ environmentId: environment.id, sessionId: admitted.id })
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
  })
  const provider: AgentEnvironmentProvider = {
    ...native,
    create: async (input) => wrap(await native.create(input)),
    get: async (id, options) => {
      const environment = await native.get!(id, options)
      return environment && wrap(environment)
    },
  }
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

it('a resume route that declares fresh starts over and says that nothing was kept', async () => {
  const { result, turns, builds, rows } = await repairOnce('fresh')
  expect(result.kind, JSON.stringify(rows)).toBe('winner')
  expect(rows.at(-1)).toMatchObject({
    continuity: 'fresh',
    outcome: 'delivered',
    reason: expect.stringContaining('resume-unavailable'),
  })
  expect(turns).toHaveLength(4)
  expect(turns[2]!.sessionId).not.toBe(turns[0]!.sessionId)
  expect(builds).toMatchObject([{ turn: 1 }, { turn: 3 }])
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
}, 120_000)
