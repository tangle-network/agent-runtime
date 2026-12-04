import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_PROFILE_MATERIALIZATION_AXES } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished } from 'vitest'
import { type DriveHarness, type RuntimeLimits, supervise } from '../../src/runtime'
import {
  type DriverAttemptRecord,
  HarnessTurnFailedError,
} from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { zeroSpend } from '../../src/runtime/util'
import { testContinuation } from '../helpers/continuation'
import { testAgentProfile } from '../kernel/test-agent-profile'

/** The refusal every node of real-work-benchmark-20261204a received (result.json, spawn journal),
 *  verbatim: Codex writes the apostrophe as U+2019 and names its reset without a timezone. */
const CODEX_USAGE_LIMIT =
  'codex execution failed: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 10th, 2026 7:51 AM.'

/** An infrastructure cause that is not a usage limit and repeats unchanged. (A cause the same input
 *  reproduces is deterministic, bounded by `same-deterministic-attempts` instead.) */
const UNCHANGED_FAILURE = 'codex execution failed: unexpected status code 502 from the model gateway'

/** A driver whose first `refusals` drives fail with `error`; every later drive is served. */
function refusingDriver(refusals: number, error: string) {
  let turns = 0
  let served = 0
  const driveHarness: DriveHarness = async (driver) => {
    turns += 1
    if (turns <= refusals) throw new HarnessTurnFailedError('tangle-sandbox', { error })
    served += 1
    await driver.scope.meter({ ...zeroSpend(), tokens: { input: 5, output: 1 } })
    driver.onModelEvent?.()
  }
  return { driveHarness, served: () => served }
}

async function run(
  name: string,
  refusals: number,
  error: string,
  options: {
    readonly runtimeLimits?: RuntimeLimits
    readonly deadlineMs?: number
    readonly maxCauseFailures?: number
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), `${name}-`))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runDir = join(directory, 'run')
  const context = createFileRunContext(runDir)
  const { driveHarness, served } = refusingDriver(refusals, error)
  const attempts: DriverAttemptRecord[] = []
  const result = await supervise(
    testAgentProfile(`${name}-root`, { harness: 'codex' }),
    'Produce one checked result.',
    {
      runDir,
      runId: name,
      journal: context.journal,
      blobs: context.blobs,
      makeWorkerAgent: () => {
        throw new Error('a refused turn cannot delegate')
      },
      budget: { maxTokens: 1000, maxIterations: 40, deadlineMs: options.deadlineMs ?? 0 },
      driveHarnessMaterialization: { name, axes: AGENT_PROFILE_MATERIALIZATION_AXES },
      coordination: { host: '127.0.0.1', port: 0, authentication: true },
      driveHarness,
      // Short waits, and no other bound ends the node first: only the same-cause stop is read.
      driverRetry: {
        initialBackoffMs: 10,
        maxBackoffMs: 20,
        unavailablePauseMs: 20,
        maxUnavailablePauseMs: 40,
        maxAttempts: 20,
        maxConsecutiveFailures: 20,
        ...(options.maxCauseFailures === undefined
          ? {}
          : { maxCauseFailures: options.maxCauseFailures }),
      },
      ...(options.runtimeLimits === undefined ? {} : { runtimeLimits: options.runtimeLimits }),
      continuation: testContinuation(),
      maxDepth: 0,
      finalizer: () => 'done',
      deliverable: { check: async (value: unknown) => value === 'done' && served() >= 1 },
      onDriverAttempt: (record) => {
        attempts.push(record)
      },
    },
  )
  return { result, failed: attempts.filter((record) => record.error !== undefined) }
}

/**
 * real-work-benchmark-20261204a: the Codex seat's usage ran out 2 h in. Each node read the refusal
 * as transient, and the unchanged-cause stop ended the root at its fifth attempt and four workers
 * at their second, so a 60-hour run settled no-winner. A usage limit is a pause: the node waits and
 * redrives its seat however many times it refuses, and resumes when the seat serves. With no
 * deadline it would wait for the seat indefinitely; the reset text names no timezone, so no wait is
 * taken from it.
 */
it('a Codex usage limit with the typographic apostrophe pauses until the seat serves, past the same-cause stop', async () => {
  const { result, failed } = await run('codex-usage-limit', 6, CODEX_USAGE_LIMIT)
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  expect(failed).toHaveLength(6)
  for (const record of failed) {
    expect(record).toMatchObject({
      classification: 'unavailable',
      unavailableSignal: 'subscription-usage-limit',
    })
    expect(record.stop).toBeUndefined()
    expect(record.cause).toBeUndefined()
    // Polled at the pause schedule, never held to the unzoned reset text (six days out).
    expect(record.retryInMs ?? 0).toBeLessThanOrEqual(40)
  }
}, 60_000)

it('a Codex usage limit is not counted under an authored maxCauseFailures either', async () => {
  const { result, failed } = await run('codex-usage-authored', 5, CODEX_USAGE_LIMIT, {
    deadlineMs: 120_000,
    maxCauseFailures: 2,
  })
  expect(result.kind, JSON.stringify(result)).toBe('winner')
  expect(failed.filter((record) => record.stop !== undefined)).toEqual([])
}, 60_000)

/** The unchanged-cause stop is the named limit `same-cause-attempts`: 3 by default, and off when
 *  a run sets it `'unlimited'` (Disco's `driver-max-cause-failures: off`). */
it.each([
  { limits: undefined, stopsAt: 3 },
  { limits: { 'same-cause-attempts': 5 } as const, stopsAt: 5 },
  { limits: { 'same-cause-attempts': 'unlimited' } as const, stopsAt: undefined },
])('an unchanged failure under same-cause-attempts $limits', async ({ limits, stopsAt }) => {
  const { result, failed } = await run('same-cause', 7, UNCHANGED_FAILURE, {
    ...(limits === undefined ? {} : { runtimeLimits: limits }),
  })
  if (stopsAt === undefined) {
    expect(result.kind, JSON.stringify(result)).toBe('winner')
    expect(failed).toHaveLength(7)
    expect(failed.filter((record) => record.stop !== undefined)).toEqual([])
  } else {
    expect(result.kind, JSON.stringify(result)).toBe('no-winner')
    expect(failed).toHaveLength(stopsAt)
    expect(failed.at(-1)).toMatchObject({ stop: 'repeated-failure' })
  }
}, 60_000)
