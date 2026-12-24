import { appendFile } from 'node:fs/promises'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { Budget } from '../../src/runtime/supervise/types'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { testContinuation } from './continuation'

/** One process of a run: its root turn spends, then the process dies or the root submits. */
const { runDir, budget, usd, crash, reopen } = JSON.parse(process.argv[2] ?? '') as {
  runDir: string
  budget: Budget
  usd: number
  crash?: true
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
    maxDepth: 1,
    makeWorkerAgent: () => {
      throw new Error('this root never delegates')
    },
    deliverable: { describe: 'The word done.', check: (out: unknown) => out === 'done' },
    continuation,
    driveHarness: async ({ coordinationMcpUrl, scope }) => {
      const listed = await rpc(coordinationMcpUrl, 'tools/list', {})
      await appendFile(`${runDir}.turns`, `${JSON.stringify(listed)}\n`)
      await scope.meter({ iterations: 1, tokens: { input: 100, output: 0 }, usd, ms: 1 })
      if (crash) process.kill(process.pid, 'SIGKILL')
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
