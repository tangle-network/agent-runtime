import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { HarnessTurnFailedError } from '../../src/runtime/supervise/driver-attempt-evidence'
import { testAgentProfile } from '../kernel/test-agent-profile'
import { testContinuation } from './continuation'

const [directory, phase] = process.argv.slice(2)
if (!directory || !phase) throw new Error('expected a run directory and phase')
const runId = 'reopened-allowance'
const { deadline: _deadline, ...continuation } = testContinuation()
const operator = phase.startsWith('operator-')
let dispatches = 0
const { result } = await supervisePursuit(testAgentProfile('root'), 'Deliver a checked result.', {
  runId,
  pursuitId: runId,
  runDir: join(directory, 'run'),
  ...(phase === 'recover' ? { resume: true } : {}),
  ...(operator ? { reopen: { operator: 'test-operator', operationId: phase, reason: phase } } : {}),
  budget: { maxTokens: 1000, maxIterations: 40 },
  continuation,
  driverRetry: { maxCauseFailures: 2, unavailablePauseMs: 1, maxUnavailablePauseMs: 1 },
  maxDepth: 0,
  makeWorkerAgent: () => {
    throw new Error('this driver never delegates')
  },
  driveHarness: async () => {
    dispatches += 1
    // Two capacity causes, counted apart: a Router upstream outage and a rate limit. (A seat's
    // usage limit counts toward no cause: it waits for its reset or seat, or stops at once.)
    const outage = (phase === 'crash' && dispatches === 1) || phase === 'operator-2'
    const code = outage ? 'upstream_unavailable' : 'rate_limit_error'
    await appendFile(join(directory, 'dispatches.jsonl'), `${JSON.stringify({ phase, code })}\n`)
    throw new HarnessTurnFailedError('opencode', {
      error: code,
      errorCode: code,
      statusCode: outage ? 503 : 429,
      failure: { kind: 'capacity', code },
    })
  },
  onDriverAttempt(record) {
    // The public observer runs after the durable attempt is written and before the run settles.
    if (phase === 'crash' && record.stop === 'repeated-failure')
      process.kill(process.pid, 'SIGKILL')
  },
})
if (result.kind !== 'no-winner') throw new Error('the refused driver unexpectedly won')
