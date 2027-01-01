/**
 * One supervised run in a process of its own, over the real Sandbox SDK and Tangle provider. Started
 * again on the same directory, it resumes the run.
 *
 * usage: node --import tsx worker-notes-coordinator.ts <input as JSON>; prints the result
 */
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { supervisePursuit } from '../../../src/durable'
import { testContinuation } from '../../helpers/continuation'
import { runtimeToolDeclarations } from '../../kernel/test-agent-profile'
import type { CoordinatorInput } from './worker-notes-protocol'

const input = JSON.parse(process.argv[2]!) as CoordinatorInput
const provider = createTangleProvider({
  client: new Sandbox({
    apiKey: 'local-fixture-not-a-secret',
    baseUrl: input.cloud,
    platformUrl: input.cloud,
    trustLocalCliAuth: false,
    directExec: false,
  }),
  requireNativeSessionCapture: false,
})
const backend = { backend: 'provider' as const, provider }
const workerBackend = { ...backend, unavailablePause: { unavailablePauseMs: 10 } }
const { result } = await supervisePursuit(
  {
    name: 'root',
    harness: input.harness as 'pi',
    model: { provider: 'openai', default: 'fixture-model' },
    tools: runtimeToolDeclarations('spawn_worker', 'observe_agent', 'submit_result'),
  },
  'Divide the work, then submit the answer.',
  {
    pursuitId: input.runId,
    runId: input.runId,
    runDir: input.runDir,
    backend: workerBackend,
    driverBackend: backend,
    budget: { maxIterations: 200, maxTokens: 100_000, deadlineMs: 80_000 },
    perWorker: { maxIterations: 2, maxTokens: 1_000 },
    driverRetry: { initialBackoffMs: 10, maxBackoffMs: 10 },
    continuation: testContinuation(),
    wake: {
      deadlineWarningMs: 0,
      debounceMs: input.debounceMs ?? 1_000,
      ...(input.heartbeatMs === undefined ? {} : { heartbeatMs: input.heartbeatMs }),
    },
    ...(input.stallAfterMs === undefined ? {} : { stallAfterMs: input.stallAfterMs }),
    runtimeLimits: {
      'model-silence-seconds': input.modelSilenceSeconds ?? null,
      'open-tool-silence-seconds': input.openToolSilenceSeconds ?? null,
    },
    // An observed run publishes its earlier settlements again after a restart.
    onCoordinationEvent: () => undefined,
    retainedAtSettlement: 'release',
    teardownConfirmMs: 0,
    deliverable: { check: (out) => (out as { answer?: string })?.answer === 'assembled' },
    coordination: {
      authentication: {
        signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
      },
      publicUrl: async (address) => {
        const key = encodeURIComponent(address.actorId)
        await fetch(`${input.cloud}/fixture/coordinator`, {
          method: 'POST',
          body: JSON.stringify({ key, target: `http://127.0.0.1:${address.port}` }),
        })
        return `${input.cloud}/coordination/${key}`
      },
    },
  },
)
process.stdout.write(`${JSON.stringify(result)}\n`)
process.exit(0)
