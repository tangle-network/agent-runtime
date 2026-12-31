/**
 * One process of a run whose lead hires two workers without a key. Usage:
 * `node --import tsx resume-unkeyed-child.ts <directory> <killed|resumed>`
 *
 * `killed` dies by SIGKILL once the provider runs both workers. `resumed` is a new process on the
 * same directory. The lead is the same script in both: it hires one worker for each wall that its
 * first input does not already name a worker for. The provider's state is on disk.
 * A run that ends prints the first input of its lead.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import type { ToolLoopChat } from '../../src/runtime/tool-loop'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { durableRetainedProvider } from './durable-retained-provider'
import { superviseForTest } from './runtime-with-test-brain'

const [directory, phase] = process.argv.slice(2)
if (directory === undefined || (phase !== 'killed' && phase !== 'resumed')) {
  throw new Error('usage: resume-unkeyed-child.ts <directory> <killed|resumed>')
}
const runDir = join(directory, 'run')

const base = durableRetainedProvider(join(directory, 'provider.json'))
const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
  ...environment,
  session(id, options) {
    const session = environment.session!(id, options)
    return {
      ...session,
      async *events(eventOptions) {
        yield* session.events(eventOptions)
        // Both workers are still at work when the first process dies.
        if (phase === 'killed') await new Promise<never>(() => {})
      },
      result: async () => ({
        ...(await session.result()),
        usage: { inputTokens: 3, outputTokens: 2 },
      }),
    }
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

/** How many workers the provider has accepted a turn for, by the run's own journal. */
const dispatched = (): number => {
  const journal = readFileSync(join(runDir, 'spawn-journal.jsonl'), 'utf8')
  return journal.split('"phase":"dispatched"').length - 1
}

const usage = { input: 1, output: 1 }
let firstInput: string | undefined
const brain: ToolLoopChat = async (messages) => {
  if (firstInput === undefined) {
    const input = messages.map((message) => String(message.content ?? '')).join('\n')
    firstInput = input
    const unnamed = ['north', 'south'].filter((wall) => !input.includes(`(${wall})`))
    if (unnamed.length > 0) {
      return {
        toolCalls: unnamed.map((wall) => ({
          id: `hire-${wall}`,
          name: 'spawn_worker',
          arguments: JSON.stringify({
            profile: testAgentProfile(wall),
            task: `Measure the ${wall} wall.`,
            label: wall,
          }),
        })),
        usage,
      }
    }
  }
  if (phase === 'killed') {
    while (dispatched() < 2) await new Promise((resolve) => setTimeout(resolve, 5))
    process.kill(process.pid, 'SIGKILL')
  }
  // Ending the turn is the wait: Runtime wakes the lead with each result.
  return { content: 'waiting for the workers', toolCalls: [], usage }
}

await superviseForTest(
  testAgentProfile('lead', {
    harness: 'cli-base',
    tools: runtimeToolDeclarations('spawn_worker'),
  }),
  'Measure both walls.',
  {
    runId: 'unkeyed-workers',
    runDir,
    budget: { maxIterations: 20, maxTokens: 100_000 },
    perWorker: { maxIterations: 1, maxTokens: 1_000 },
    backend: { backend: 'provider', provider },
    brain,
  },
)
process.stdout.write(`${JSON.stringify({ firstInput })}\n`)
