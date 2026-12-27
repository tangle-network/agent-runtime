import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { testAgentProfile } from '../kernel/test-agent-profile'
import { testContinuation } from './continuation'
import { nativeSeatProvider } from './native-seat-provider'

// One supervisor process over a run directory and its native conversation. `killed` dies as a real
// process does once its lead's first turn is on file; `next` is the start that follows.
const [directory, phase] = process.argv.slice(2)
if (!directory || (phase !== 'killed' && phase !== 'next'))
  throw new Error('expected a run directory and phase')
const runId = 'withdrawn-stop'
const native = nativeSeatProvider(directory, { recordOutput: true })
const provider = {
  ...native,
  capabilities: async () => ({
    ...(await native.capabilities()),
    create: { runtimeAttachments: { mcp: true } },
  }),
}
const backend = { backend: 'provider' as const, provider }
const turns = async () =>
  (await readFile(join(directory, 'dispatches.jsonl'), 'utf8').catch(() => '')).split('\n').length -
  1
const profile = testAgentProfile('root', {
  harness: 'opencode',
  model: { provider: 'fixture', default: 'fixture/native' },
  seats: [
    {
      harness: 'opencode',
      provider: 'fixture',
      model: 'fixture/native',
      selector: { kind: 'all-eligible' },
    },
  ],
})
const { result } = await supervisePursuit(profile, 'Finish in two turns.', {
  pursuitId: runId,
  runId,
  runDir: join(directory, 'run'),
  ...(phase === 'next' ? { resume: true } : {}),
  backend,
  driverBackend: backend,
  budget: { maxTokens: 1000, maxIterations: 20 },
  driverRetry: { maxAttempts: 5, initialBackoffMs: 0, maxBackoffMs: 0 },
  continuation: testContinuation(),
  maxDepth: 0,
  coordination: {
    authentication: {
      signingKeys: {
        activeKeyId: 'integration',
        keys: { integration: 'integration-secret-'.repeat(4) },
      },
    },
    publicUrl: (address: { port: number }) => `http://127.0.0.1:${address.port}/manager`,
  },
  finalizer: () => 'done',
  deliverable: { check: async () => (await turns()) >= 2 },
  selectSeat: async () => ({ seat: 'fixture-seat', backend }),
  onDriverAttempt: () => {
    if (phase === 'killed') process.kill(process.pid, 'SIGKILL')
  },
})
process.stdout.write(`${JSON.stringify(result)}\n`)
