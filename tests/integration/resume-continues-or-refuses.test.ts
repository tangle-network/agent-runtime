import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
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
