/**
 * One process that hosts a supervised run whose lead is an agent in a box: `supervise` with only
 * `backend`, over the real Sandbox SDK and Tangle provider. Started again, it continues the run.
 *
 * usage: node sql-agent-lead-child.mjs <input as JSON>; prints the result
 */
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import type { SqlAdapter } from '../../../src/durable/sql-adapter'
import { createFencedSqlRunContext } from '../../../src/runtime/supervise/sql-run-context'
import { supervise } from '../../../src/runtime/supervise/supervise'
import { runtimeToolDeclarations } from '../../kernel/test-agent-profile'
import { TEST_LEASE } from './sql-adapter'
import { httpSqlAdapter } from './sql-http'

export interface SqlAgentLeadInput {
  readonly runId: string
  /** Names this process in both services' records. */
  readonly host: string
  readonly cloud: string
  /** The run's records: the SQL service, or a run directory to compare its memory with. */
  readonly records: { readonly sql: string } | { readonly runDir: string }
  /** Ask the store whether this process still owns the run before every write to a box. */
  readonly ownershipCheck: boolean
}

const input = JSON.parse(process.argv[2]!) as SqlAgentLeadInput
const peak = { rss: 0, heapUsed: 0 }
const sample = setInterval(() => {
  const { rss, heapUsed } = process.memoryUsage()
  peak.rss = Math.max(peak.rss, rss)
  peak.heapUsed = Math.max(peak.heapUsed, heapUsed)
  process.send?.({ peak })
}, 50)

let owner: unknown
let owns = async () => true
let sql: SqlAdapter | undefined
if ('sql' in input.records) {
  const service = httpSqlAdapter(input.records.sql, input.host)
  sql = {
    query: service.query,
    async exec(statement, params) {
      const result = await service.exec(statement, params)
      if (statement.includes(' SET owner = ?') && result.rowsAffected === 1) owner = params![0]
      return result
    },
  }
  owns = async () => {
    const [head] = await service.query<{ owner: string }>(
      'SELECT owner FROM agent_run_heads WHERE run_id = ?',
      [input.runId],
    )
    return head?.owner === owner
  }
}

/** One client for every call to a box, so one place can refuse a process that lost the run. */
class HostSandbox extends Sandbox {
  override async fetch(...[path, options, ...rest]: Parameters<Sandbox['fetch']>) {
    return super.fetch(path, await this.asHost(options), ...rest)
  }
  override async platformFetch(...[path, options]: Parameters<Sandbox['platformFetch']>) {
    return super.platformFetch(path, await this.asHost(options))
  }
  private async asHost(options: RequestInit = {}): Promise<RequestInit> {
    const reads = ['GET', 'HEAD'].includes((options.method ?? 'GET').toUpperCase())
    if (input.ownershipCheck && !reads && !(await owns()))
      throw new Error('this process no longer owns the run')
    const headers = new Headers(options.headers)
    headers.set('x-fixture-host', input.host)
    return { ...options, headers }
  }
}

try {
  const result = await supervise(
    {
      name: 'root',
      harness: 'opencode',
      model: { provider: 'openai', default: 'fixture-model' },
      tools: runtimeToolDeclarations('spawn_worker', 'observe_agent', 'submit_result'),
    },
    'Divide the work, then submit the answer.',
    {
      runId: input.runId,
      ...(sql
        ? { runContext: await createFencedSqlRunContext(sql, input.runId, TEST_LEASE) }
        : { runDir: (input.records as { runDir: string }).runDir }),
      backend: {
        backend: 'provider',
        provider: createTangleProvider({
          client: new HostSandbox({
            apiKey: 'local-fixture-not-a-secret',
            baseUrl: input.cloud,
            platformUrl: input.cloud,
            trustLocalCliAuth: false,
            directExec: false,
          }),
          requireNativeSessionCapture: false,
        }),
      },
      budget: { maxIterations: 200, maxTokens: 100_000, deadlineMs: 150_000 },
      perWorker: { maxIterations: 2, maxTokens: 1_000 },
      driverRetry: { initialBackoffMs: 10, maxBackoffMs: 10 },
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
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
clearInterval(sample)
process.disconnect?.()
process.exit()
