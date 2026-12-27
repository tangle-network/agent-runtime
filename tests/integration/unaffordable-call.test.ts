import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_PROFILE_MATERIALIZATION_AXES } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished } from 'vitest'
import { supervise } from '../../src/runtime'
import {
  type DriverAttemptRecord,
  HarnessTurnFailedError,
} from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { zeroSpend } from '../../src/runtime/util'
import { testContinuation } from '../helpers/continuation'
import { testAgentProfile } from '../kernel/test-agent-profile'

/** The text three Disco plays of 23 and 24 December 2026 journaled as `transient`, which spent
 *  their retries on calls the router refused before they ran. */
const TOO_LITTLE =
  "opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 402) (upstream code balance_below_useful_answer): This key's remaining budget, after other in-flight requests, is below $2.4076"
const MONTH_SPENT =
  "opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 402) (upstream code monthly_budget_exhausted): This key's monthly budget is exhausted."
const OTHER_402 =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 402) (upstream code model_not_covered): This model is not covered by the plan'

/** Drive a root whose first `refused` turns the router refuses for money, and whose next one works. */
async function drive(error: string, refused: number, pauseRootStops: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'unaffordable-call-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runDir = join(directory, 'run')
  const context = createFileRunContext(runDir)
  const attempts: DriverAttemptRecord[] = []
  let turns = 0
  const result = await supervise(
    testAgentProfile('root', { harness: 'opencode' }),
    'Produce one checked result.',
    {
      runDir,
      runId: 'unaffordable-call',
      journal: context.journal,
      blobs: context.blobs,
      makeWorkerAgent: () => {
        throw new Error('a refused turn cannot delegate')
      },
      budget: { maxTokens: 1000, maxIterations: 40 },
      driveHarnessMaterialization: {
        name: 'unaffordable-call',
        axes: AGENT_PROFILE_MATERIALIZATION_AXES,
      },
      coordination: { host: '127.0.0.1', port: 0, authentication: true },
      driveHarness: async (driver) => {
        if (turns++ < refused) throw new HarnessTurnFailedError('opencode', { error })
        await driver.scope.meter({ ...zeroSpend(), tokens: { input: 5, output: 1 } })
        driver.onModelEvent?.()
      },
      driverRetry: { initialBackoffMs: 20, maxBackoffMs: 40, pauseRootStops },
      continuation: testContinuation(),
      maxDepth: 0,
      finalizer: () => 'done',
      deliverable: { check: async (value: unknown) => value === 'done' && turns > refused },
      onDriverAttempt: (record) => {
        attempts.push(record)
      },
    },
  )
  return { result, attempts, turns }
}

it('a root that pauses its stops waits briefly for money and goes on', async () => {
  const { result, attempts } = await drive(TOO_LITTLE, 4, true)
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  const refusals = attempts.filter((record) => record.error !== undefined)
  // More refusals in a row than any retry allowance, each a pause that names the stop it replaces.
  expect(refusals.map((record) => [record.replacesStop, record.retryInMs])).toEqual([
    ['budget-exhausted', 20],
    ['budget-exhausted', 40],
    ['budget-exhausted', 80],
    ['budget-exhausted', 160],
  ])
  for (const record of refusals) {
    expect(record).toMatchObject({
      classification: 'unavailable',
      unavailableSignal: 'balance_below_useful_answer',
      resumeAt: expect.any(String),
    })
    expect(record.error).toContain('balance_below_useful_answer')
    expect(record.error).toContain('$2.4076')
  }
}, 60_000)

it('a key whose monthly limit is used up makes the root wait too', async () => {
  const { result, attempts } = await drive(MONTH_SPENT, 1, true)
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  expect(attempts[0]).toMatchObject({
    classification: 'unavailable',
    unavailableSignal: 'monthly_budget_exhausted',
    replacesStop: 'budget-exhausted',
  })
}, 60_000)

it('any other root stops once its refusals repeat and nobody else is at work', async () => {
  const { result, attempts, turns } = await drive(TOO_LITTLE, 4, false)
  expect(result.kind).toBe('no-winner')
  expect(turns).toBe(3)
  expect(attempts.map((record) => record.stop)).toEqual([undefined, undefined, 'budget-exhausted'])
}, 60_000)

it('a 402 that names no shortage of money is retried as before', async () => {
  const { attempts } = await drive(OTHER_402, 1, true)
  expect(attempts[0]).toMatchObject({ classification: 'transient' })
  expect(attempts[0]).not.toHaveProperty('replacesStop')
}, 60_000)
