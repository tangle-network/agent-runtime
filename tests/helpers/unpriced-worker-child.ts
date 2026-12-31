/**
 * One supervisor process under a dollar limit. Its lead is Runtime's own model loop, and its worker
 * runs on a provider that names a price without saying that anybody billed it.
 *
 * Usage: `unpriced-worker-child.ts <directory> <url> <checked | unchecked>`
 */
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { durableRetainedProvider } from './durable-retained-provider'

const [directory, url, phase] = process.argv.slice(2)
if (!directory || !url || !phase) throw new Error('expected a directory, a URL and a phase')

const base = durableRetainedProvider(join(directory, 'provider.json'))
const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
  ...environment,
  session: (...args) => {
    const session = environment.session!(...args)
    return {
      ...session,
      async *events(options) {
        yield* session.events(options)
        // The worker ends once the lead waits for it.
        await fetch(`${url}/lead-waits`)
        yield {
          type: 'result',
          data: { finalText: 'durable result', success: true, usageMode: 'cumulative' },
          usage: { inputTokens: 3, outputTokens: 2, cost: 0.01 },
        }
      },
    }
  },
})
const provider: AgentEnvironmentProvider = {
  ...base,
  create: async (input) => wrap(await base.create(input)),
  get: async (id) => {
    const environment = await base.get!(id)
    return environment && wrap(environment)
  },
}

await supervisePursuit(
  testAgentProfile('root', {
    harness: 'cli-base',
    model: { provider: 'openai', default: 'fixture-model' },
    tools: runtimeToolDeclarations('spawn_worker'),
  }),
  'Hire one worker, then answer.',
  {
    pursuitId: 'unpriced-worker',
    runId: 'unpriced-worker',
    runDir: join(directory, 'run'),
    router: { routerBaseUrl: `${url}/v1`, routerKey: 'unused' },
    backend: { backend: 'provider', provider },
    budget: { maxIterations: 20, maxTokens: 100_000, maxUsd: 10 },
    perWorker: { maxIterations: 1, maxTokens: 1_000 },
    inheritSpawnRights: false,
    wake: { debounceMs: 0 },
    ...(phase === 'checked'
      ? {
          resolveDeliverable: () => ({
            check: (out: unknown) =>
              (out as { content?: unknown } | undefined)?.content === 'durable result',
          }),
        }
      : {}),
  },
)
