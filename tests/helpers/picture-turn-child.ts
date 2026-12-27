/**
 * One supervisor process of a run whose lead looks at pictures.
 *
 *   node --import tsx picture-turn-child.ts <dir> <kill|finish> <events.jsonl[.zst]> [kill after]
 *
 * The provider sends the turn in `<events.jsonl>` from its start to every process that asks, one saved
 * provider event a line, as a Sandbox execution does. `kill` dies with SIGKILL when that many events are
 * out. `finish` recovers the same turn and settles the run. Give it a stream a play kept
 * (`evidence/live-stream/<node>/<execution>.jsonl.zst`) to measure a real turn.
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { testAgentProfile } from '../kernel/test-agent-profile'
import { testContinuation } from './continuation'
import { durableRetainedProvider } from './durable-retained-provider'

const [directory, phase, recording, killAfter] = process.argv.slice(2)
if (!directory || !recording || (phase !== 'kill' && phase !== 'finish'))
  throw new Error('expected a directory, kill or finish, and a recorded turn')

async function* recordedTurn(path: string): AsyncGenerator<AgentEnvironmentEvent> {
  const input = path.endsWith('.zst')
    ? spawn('zstd', ['-dc', path], { stdio: ['ignore', 'pipe', 'inherit'] }).stdout
    : createReadStream(path)
  for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
    const { id, type, data } = JSON.parse(line)
    // A saved turn names the execution it came from. This one is replayed as another.
    const { executionId, sessionId, sandboxId, runControlRef, ...rest } = data
    // The Tangle provider hands a frame over three times: its data, normalized, and as it came.
    const normalized = type === 'message.part.updated' ? { type, part: rest.part } : undefined
    yield {
      id,
      type,
      data: rest,
      ...(normalized === undefined ? {} : { normalized }),
      providerEvent: { id, type, data: rest },
    }
  }
}

// A turn has its result once its stream has ended, whichever handle of the session reads them.
let finished!: () => void
const streamed = new Promise<void>((resolve) => {
  finished = resolve
})
const base = durableRetainedProvider(join(directory, 'provider.json'))
const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
  ...environment,
  session(id, options) {
    const session = environment.session!(id, options)
    return {
      ...session,
      async *events(options): AsyncIterable<AgentEnvironmentEvent> {
        let out = 0
        let waiting = options?.since
        for await (const event of recordedTurn(recording)) {
          if (waiting !== undefined) {
            if (event.id === waiting) waiting = undefined
            continue
          }
          yield event
          out += 1
          if (phase === 'kill' && out >= Number(killAfter)) {
            // Long enough for the group commit: a crash loses at most the last second.
            await new Promise((resolve) => setTimeout(resolve, 2_500))
            process.kill(process.pid, 'SIGKILL')
          }
        }
        yield { id: 'end', type: 'result', data: { finalText: 'finished', status: 'completed' } }
        finished()
      },
      async result() {
        await streamed
        return { ...(await session.result()), text: 'finished' }
      },
    }
  },
})
const provider: AgentEnvironmentProvider = {
  ...base,
  capabilities: async () => ({
    ...(await base.capabilities()),
    create: { runtimeAttachments: { mcp: true } },
  }),
  create: async (input) => wrap(await base.create(input)),
  get: async (id) => {
    const environment = await base.get!(id)
    return environment ? wrap(environment) : null
  },
}
const backend = { backend: 'provider' as const, provider }

// The first process picks the port, and the second takes it over.
const portFile = join(directory, 'port')
if (!existsSync(portFile)) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  writeFileSync(portFile, `${(probe.address() as AddressInfo).port}`)
  await new Promise((resolve) => probe.close(resolve))
}
const port = Number(readFileSync(portFile, 'utf8'))

let heap = 0
const sample = setInterval(() => {
  heap = Math.max(heap, process.memoryUsage().heapUsed)
}, 100)
const started = Date.now()
const { result } = await supervisePursuit(
  testAgentProfile('root', { harness: 'claude-code' }),
  'Look at the pictures.',
  {
    pursuitId: 'pictures',
    runId: 'pictures',
    runDir: join(directory, 'run'),
    backend,
    driverBackend: backend,
    budget: { maxTokens: 100_000_000, maxIterations: 1_000_000, deadlineMs: 3_600_000 },
    driverRetry: { enabled: false },
    continuation: testContinuation(),
    maxDepth: 0,
    coordination: {
      // The same address and keys in both processes, as a run's computer has: a turn is recovered only
      // under the request that started it.
      authentication: {
        signingKeys: { activeKeyId: 'proof', keys: { proof: 'proof-secret-'.repeat(4) } },
      },
      host: '127.0.0.1',
      port,
      publicUrl: () => `http://127.0.0.1:${port}/manager`,
    },
    finalizer: () => 'done',
    deliverable: { check: (value: unknown) => value === 'done' },
  },
)
clearInterval(sample)
process.stdout.write(
  `${JSON.stringify({
    kind: result.kind,
    ...(result.kind === 'winner' ? {} : { result }),
    seconds: Math.round((Date.now() - started) / 1000),
    peakHeapMB: Math.round(heap / 1e6),
    peakMemoryMB: Math.round(process.resourceUsage().maxRSS / 1000),
  })}\n`,
)
