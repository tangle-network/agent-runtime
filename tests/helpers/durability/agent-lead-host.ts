/**
 * One host process of a supervised run: `supervisePursuit` with only `backend`, over the real
 * Sandbox SDK and Tangle provider, on a run folder. The lead is an agent in a box or a model loop
 * in this process. Started again on the same folder, it continues the run.
 *
 * usage: node agent-lead-host.mjs <input as JSON>; prints the result
 */
import { readFile } from 'node:fs/promises'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { SettledRunDirectoryError } from '../../../src/durable/settle-record'
import { FileSpawnJournal } from '../../../src/durable/spawn-journal/journal-store'
import { supervisePursuit } from '../../../src/durable/supervise-pursuit'
import { FileCoordinationLog } from '../../../src/runtime/supervise/coordination-log'
import { supervise } from '../../../src/runtime/supervise/supervise'
import { runtimeToolDeclarations } from '../../kernel/test-agent-profile'
import { testContinuation } from '../continuation'
import { rowNames } from './row-names'

/** Where this process stops itself: around one row, named as `rowNames` names it. */
export interface HostStop {
  readonly row: string
  readonly when: 'before' | 'after'
  readonly signal: 'SIGKILL' | 'SIGSTOP'
}
export interface AgentLeadHostInput {
  readonly runId: string
  /** Names this process in the Sandbox service's record. */
  readonly host: string
  readonly cloud: string
  readonly runDir: string
  /** False enters through `supervise`, which takes no lock on the folder. */
  readonly runLock: boolean
  /** `agent`: a coding agent in a box of its own. `model`: Runtime's own loop, in this process. */
  readonly lead: 'agent' | 'model'
  /** The run's dollar limit; a worker gets a tenth. */
  readonly maxUsd?: number
  readonly stop?: HostStop
}

/** A stop falls between the caller's request for a row and its write, or between the write and the
 *  caller's hearing of it. */
function stopAround({ row, when, signal }: HostStop) {
  let stopped = false
  const reach = (now: HostStop['when'], rows: readonly string[]) => {
    if (stopped || now !== when || !rows.includes(row)) return
    stopped = true
    process.kill(process.pid, signal)
  }
  const labels = new Map<string, string>()
  const journal = FileSpawnJournal.prototype
  const { appendEvent, appendEvents } = journal
  journal.appendEvent = async function (root, event) {
    const rows = rowNames([event], labels)
    reach('before', rows)
    await appendEvent.call(this, root, event)
    reach('after', rows)
  }
  journal.appendEvents = async function (root, events) {
    const rows = rowNames(events, labels)
    reach('before', rows)
    await appendEvents.call(this, root, events)
    reach('after', rows)
  }
  const log = FileCoordinationLog.prototype
  const { append } = log
  log.append = async function (runId, record, ownerId) {
    const rows = [`coordination:${record.event.type}`]
    reach('before', rows)
    await append.call(this, runId, record, ownerId)
    reach('after', rows)
  }
  return reach
}

/** One client for every call to a box, so the service's record names the process that asked. */
class HostSandbox extends Sandbox {
  constructor(
    config: ConstructorParameters<typeof Sandbox>[0],
    private readonly host: string,
  ) {
    super(config)
  }
  override async fetch(...[path, options, ...rest]: Parameters<Sandbox['fetch']>) {
    return super.fetch(path, this.named(options), ...rest)
  }
  override async platformFetch(...[path, options]: Parameters<Sandbox['platformFetch']>) {
    return super.platformFetch(path, this.named(options))
  }
  private named(options: RequestInit = {}): RequestInit {
    const headers = new Headers(options.headers)
    headers.set('x-fixture-host', this.host)
    return { ...options, headers }
  }
}

async function host(input: AgentLeadHostInput): Promise<unknown> {
  const reach = input.stop && stopAround(input.stop)
  const dollars = (share: number) =>
    input.maxUsd === undefined ? {} : { maxUsd: input.maxUsd * share }
  const common = {
    runId: input.runId,
    runDir: input.runDir,
    backend: {
      backend: 'provider' as const,
      provider: createTangleProvider({
        client: new HostSandbox(
          {
            apiKey: 'local-fixture-not-a-secret',
            baseUrl: input.cloud,
            platformUrl: input.cloud,
            trustLocalCliAuth: false,
            directExec: false,
          },
          input.host,
        ),
        requireNativeSessionCapture: false,
      }),
    },
    budget: { maxIterations: 200, maxTokens: 100_000, deadlineMs: 600_000, ...dollars(1) },
    perWorker: { maxIterations: 2, maxTokens: 1_000, ...dollars(0.1) },
    wake: { deadlineWarningMs: 0, debounceMs: 50 },
    driverRetry: { initialBackoffMs: 10, maxBackoffMs: 10 },
    retainedAtSettlement: 'release' as const,
  }
  const agentLead = {
    ...common,
    continuation: testContinuation(),
    deliverable: { check: (out: unknown) => (out as { answer?: string })?.answer === 'assembled' },
    coordination: {
      authentication: {
        signingKeys: { activeKeyId: 'test', keys: { test: 'test-secret-'.repeat(4) } },
      },
      publicUrl: async (address: { actorId: string; port: number }) => {
        const key = encodeURIComponent(address.actorId)
        await fetch(`${input.cloud}/fixture/coordinator`, {
          method: 'POST',
          body: JSON.stringify({ key, target: `http://127.0.0.1:${address.port}` }),
        })
        return `${input.cloud}/coordination/${key}`
      },
    },
  }
  const modelLead = {
    ...common,
    // Without a check of its own a worker's result is never valid, and the run selects none.
    resolveDeliverable: () => ({
      check: (out: unknown) =>
        / from box-\d+$/.test(String((out as { content?: unknown } | undefined)?.content)),
    }),
    router: { routerBaseUrl: `${input.cloud}/model/v1`, routerKey: 'local-fixture-not-a-secret' },
  }
  const agent = input.lead === 'agent'
  const options = agent ? agentLead : modelLead
  const profile = {
    name: 'root',
    harness: agent ? ('opencode' as const) : ('cli-base' as const),
    model: { provider: 'openai', default: 'fixture-model' },
    tools: runtimeToolDeclarations(
      'spawn_worker',
      'observe_agent',
      ...(agent ? (['submit_result'] as const) : []),
    ),
  }
  const task = 'Divide the work, then submit the answer.'
  if (!input.runLock) return supervise(profile, task, options)
  try {
    const { result } = await supervisePursuit(profile, task, { ...options, pursuitId: input.runId })
    reach?.('after', ['result'])
    return result
  } catch (error) {
    // The host before this one settled the run and died before it could say so.
    if (!(error instanceof SettledRunDirectoryError)) throw error
    return JSON.parse(await readFile(error.path, 'utf8'))
  }
}

const peak = { rss: 0, heapUsed: 0 }
setInterval(() => {
  const { rss, heapUsed } = process.memoryUsage()
  peak.rss = Math.max(peak.rss, rss)
  peak.heapUsed = Math.max(peak.heapUsed, heapUsed)
  process.send?.({ peak })
}, 50).unref()
try {
  const result = await host(JSON.parse(process.argv[2]!) as AgentLeadHostInput)
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.exit(0)
} catch (error) {
  console.error(error)
  process.exit(1)
}
