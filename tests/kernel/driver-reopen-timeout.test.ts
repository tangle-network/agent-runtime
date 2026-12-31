import { expect, it } from 'vitest'
import {
  type DriverAttemptRecord,
  DriverAttemptsExhaustedError,
  HarnessTurnFailedError,
} from '../../src/runtime/supervise/driver-attempt-evidence'
import { type DriverRetryRun, runDriverWithRetry } from '../../src/runtime/supervise/driver-retry'

const REOPEN = 'RpcBridge request "thread/resume" timed out after 600000ms'
/** The same failure under Sandbox's own code, with the status its error catalog gives it. */
const CODED = {
  error: 'the saved conversation did not open',
  errorCode: 'session_rehydration_failed',
  statusCode: 409,
}
/** Another failure, typed as such, whose text quotes the reopening. */
const OTHERWISE_TYPED = {
  error: REOPEN,
  failure: { kind: 'caller', code: 'model_credential_refused' },
} as const
/** A conversation that grew too long, as OpenCode's failure prints it when no code survives. */
const TOO_LONG =
  'opencode execution failed: OpenCode prompt returned an invalid assistant message (APIError 400) (upstream code 1261): Prompt too long'
/** The two spellings in which one failure reached a lead, one attempt after the other. */
const twoSpellings = (text: string) => [`codex execution failed: ${text}`, text]

/** Drive a lead whose attempts fail with `errors` in turn while `workers` spend beside it. The run's
 *  check is unmet, so their spend is no progress toward it. With `contextTransition` the run has no
 *  check, so their spend is progress. */
async function drive(
  errors: readonly (string | typeof CODED | typeof OTHERWISE_TYPED)[],
  workers = 0,
  contextTransition?: DriverRetryRun['contextTransition'],
  stopSignal?: AbortSignal,
) {
  const attempts: DriverAttemptRecord[] = []
  let poolTokensSpent = 0
  let settledCount = 0
  const run = runDriverWithRetry({
    drive: async (attempt) => {
      if (attempt > 6) return
      poolTokensSpent += 100 * workers
      settledCount += workers
      const failure = errors[(attempt - 1) % errors.length]!
      throw new HarnessTurnFailedError(
        'tangle-sandbox',
        typeof failure === 'string' ? { error: failure } : failure,
      )
    },
    progress: () => ({
      poolTokensSpent,
      settledCount,
      submitted: false,
      ...(contextTransition === undefined ? { contract: 'unmet' as const } : {}),
    }),
    ...(contextTransition === undefined ? {} : { contextTransition }),
    budget: () => ({ tokensLeft: 1_000_000, iterationsLeft: 1_000, deadlineMs: 0 }) as never,
    signal: new AbortController().signal,
    ...(stopSignal === undefined ? {} : { stopSignal }),
    policy: { maxConsecutiveFailures: 40, initialBackoffMs: 0, maxBackoffMs: 0 },
    onAttempt: (record) => {
      attempts.push(record)
    },
  })
  const error = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  )
  return { attempts: attempts.filter((record) => record.error !== undefined), error }
}

it.each([0, 3])(
  'tries a conversation that could not be reopened once more, then stops and says so (%i workers at work)',
  async (workers) => {
    const { attempts, error } = await drive(twoSpellings(REOPEN), workers)
    expect(attempts).toHaveLength(2)
    expect(attempts.at(-1)).toMatchObject({
      stop: 'repeated-failure',
      failureKind: 'deterministic',
      madeProgress: false,
    })
    expect(error).toBeInstanceOf(DriverAttemptsExhaustedError)
    expect((error as Error).message).toContain('request "thread/resume" timed out after 600000ms')
  },
)

const HANDOFF = {
  handoff: {
    environmentId: 'environment-1',
    from: { sessionId: 'session-1', executionId: 'execution-2', resultRef: 'result-2' },
    lastTurn: { resultRef: 'result-1', at: '2026-12-30T18:28:33.000Z' },
    taskRef: 'task-1',
    journalRows: 9,
    budget: { tokensLeft: 1_000_000, deadlineMs: 0 },
  },
  lastTurn: 'Two of three parts are done.',
}

it('replaces a conversation once when no new one opens either, whatever its workers spend', async () => {
  const { attempts, error } = await drive([CODED], 3, async () => HANDOFF)
  expect(attempts.map((record) => record.contextTransition?.outcome)).toEqual([
    undefined,
    'started',
    'repeated',
  ])
  expect(attempts.map((record) => record.madeProgress)).toEqual([true, true, true])
  expect(error).toMatchObject({ stop: 'repeated-failure' })
})

it.each([
  // It is tried once more before its handoff is read.
  ['did not reopen', CODED, 2],
  ['grew too long', TOO_LONG, 1],
] as const)(
  'sends nothing again once the run was stopped: a conversation that %s',
  async (_, failure, sent) => {
    const before = await drive([failure], 0, async () => HANDOFF, AbortSignal.abort('accepted'))
    expect(before.attempts).toHaveLength(1)
    expect(before.error).toMatchObject({ stop: 'terminal-error' })

    const stop = new AbortController()
    const handoff = async () => {
      stop.abort('accepted')
      return HANDOFF
    }
    const during = await drive([failure], 0, handoff, stop.signal)
    // No new conversation starts.
    expect(during.attempts).toHaveLength(sent)
    expect(during.attempts.every((record) => record.contextTransition === undefined)).toBe(true)
    expect(during.error).toMatchObject({ stop: 'terminal-error' })
  },
)

it('leaves a conversation alone when its producer typed another failure', async () => {
  const { attempts } = await drive([OTHERWISE_TYPED], 0, async () => HANDOFF)
  expect(attempts).toHaveLength(1)
  expect(attempts[0]).toMatchObject({ classification: 'terminal' })
  expect(attempts[0]?.contextTransition).toBeUndefined()
})

it('keeps two failures apart that begin alike or differ in one word', async () => {
  for (const errors of [
    ['codex execution failed: the first kind', 'codex execution failed: the second kind'],
    // Only a known harness's name, and only where its own text starts, is framing.
    ['deploy execution failed: the disk is full', 'the disk is full'],
    ['step 2: codex execution failed: the disk is full', 'step 2: the disk is full'],
    ['cannot read /work/a/report.md', 'cannot read /work/b/report.md'],
  ]) {
    const { attempts, error } = await drive(errors)
    expect(error, errors[0]).toBeUndefined()
    expect(attempts, errors[0]).toHaveLength(6)
  }
})
