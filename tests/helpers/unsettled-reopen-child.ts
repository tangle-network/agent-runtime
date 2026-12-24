import { appendFile } from 'node:fs/promises'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { Agent, AgentSpec, Budget, Executor } from '../../src/runtime/supervise/types'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { testContinuation } from './continuation'

/** One process of a run: its root turn spends, then the process dies, or the root submits, or it
 *  starts a worker that never ends. */
const { runDir, budget, usd, crash, reopen, worker } = JSON.parse(process.argv[2] ?? '') as {
  runDir: string
  budget: Budget
  usd: number
  crash?: true
  worker?: Budget
  reopen?: { operator: string; reason: string; operationId: string; budget?: Budget }
}
const { deadline: _deadline, ...continuation } = testContinuation({ maxBarren: 2 })
const rpc = async (url: string, method: string, params: object) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const body = (await response.json()) as { error?: unknown; result?: Record<string, unknown> }
  if (body.error || body.result?.isError) throw new Error(JSON.stringify(body))
  return body.result
}

const endless = {
  runtime: 'endless-worker',
  execute: (_task, signal) =>
    (async function* () {
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })(),
  teardown: () => Promise.resolve({ destroyed: true }),
  resultArtifact: () => {
    throw new Error('this worker never ends')
  },
} as Executor<unknown>
const spec: AgentSpec = { profile: testAgentProfile('worker'), harness: null, executor: endless }

const { result } = await supervisePursuit(
  testAgentProfile('root', {
    harness: 'codex',
    tools: runtimeToolDeclarations('spawn_worker', 'submit_result'),
  }),
  'Deliver the word done.',
  {
    pursuitId: 'pursuit:unsettled',
    runId: 'unsettled-run',
    runDir,
    budget,
    ...(reopen === undefined ? {} : { reopen }),
    perWorker: { maxIterations: 4, maxTokens: 1_000, maxUsd: 1 },
    makeWorkerAgent: () =>
      ({ name: 'worker', act: async () => undefined, executorSpec: spec }) as Agent<
        unknown,
        unknown
      > & { executorSpec: AgentSpec },
    deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
    continuation,
    driveHarness: async ({ coordinationMcpUrl, scope }) => {
      const listed = await rpc(coordinationMcpUrl, 'tools/list', {})
      await appendFile(`${runDir}.turns`, `${JSON.stringify(listed)}\n`)
      await scope.meter({ iterations: 1, tokens: { input: 100, output: 0 }, usd, ms: 1 })
      if (crash) process.kill(process.pid, 'SIGKILL')
      if (worker) {
        await rpc(coordinationMcpUrl, 'tools/call', {
          name: 'spawn_worker',
          arguments: {
            profile: testAgentProfile('worker'),
            task: 'never end',
            label: 'worker',
            key: 'worker-1',
            budget: worker,
          },
        })
        return
      }
      await rpc(coordinationMcpUrl, 'tools/call', {
        name: 'submit_result',
        arguments: { result: 'done' },
      })
    },
  },
)
console.log(
  JSON.stringify({
    kind: result.kind,
    ...('reason' in result ? { reason: result.reason } : {}),
    spent: { input: result.spentTotal.tokens.input, usd: result.spentTotal.usd },
  }),
)
