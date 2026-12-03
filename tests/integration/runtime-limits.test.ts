import { describe, expect, it } from 'vitest'
import { InMemorySpawnJournal } from '../../src/durable/in-memory-spawn-stores'
import { settleHarnessTranscript } from '../../src/runtime/harness-transcript'
import {
  RUNTIME_LIMITS,
  type RuntimeLimits,
  runtimeLimitsInEffect,
  supervise,
  withRuntimeLimits,
} from '../../src/runtime/index'
import { transientRetry } from '../../src/runtime/shared-box-retry'
import type { DriveHarness } from '../../src/runtime/supervise/supervisor-agent'
import { testContinuation } from '../helpers/continuation'
import { superviseForTest } from '../helpers/runtime-with-test-brain'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

/** What one root drive saw of the calls it made through the real sites. */
interface Observed {
  readonly inEffect: Readonly<Record<string, number | 'unlimited'>>
  /** Attempts `transientRetry` made at an operation that always fails with a transient 503. */
  readonly transientAttempts: number
  /** Whether a settle of a transcript that never finishes ended inside 2 s. */
  readonly settleEnded: boolean
}

async function callTool(
  url: string,
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
  args: Record<string, unknown>,
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  expect(response.status).toBe(200)
}

async function failingAttempts(): Promise<number> {
  let attempts = 0
  await transientRetry(
    async () => {
      attempts += 1
      throw Object.assign(new Error('platform_unavailable'), { status: 503 })
    },
    { delayMs: 1 },
  ).catch(() => undefined)
  return attempts
}

/** Settle an executor whose transcript never finishes; report whether the bound ended the wait. */
async function settleEnds(): Promise<boolean> {
  let finish!: () => void
  const never = new Promise<void>((resolve) => {
    finish = resolve
  })
  const settled = settleHarnessTranscript({ harnessTranscriptSettled: () => never })
  const ended = await Promise.race([
    settled.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
  ])
  finish()
  await settled
  return ended
}

/** One supervised run whose root drive calls the sites and submits. */
async function runObserving(runtimeLimits: RuntimeLimits | undefined): Promise<Observed> {
  let observed: Observed | undefined
  const drive: DriveHarness = async ({ coordinationMcpUrl, coordinationMcpHeaders }) => {
    if (observed !== undefined) return
    observed = {
      inEffect: runtimeLimitsInEffect(),
      transientAttempts: await failingAttempts(),
      settleEnded: await settleEnds(),
    }
    await callTool(coordinationMcpUrl, coordinationMcpHeaders, 'submit_result', {
      result: { done: true },
    })
  }
  await superviseForTest(
    testAgentProfile('root', { tools: runtimeToolDeclarations('submit_result') }),
    'observe the limits',
    {
      budget: { maxTokens: 20_000, maxIterations: 4 },
      perWorker: { maxTokens: 1000, maxIterations: 2 },
      makeLeafAgent: () => ({ name: 'unused', act: async () => undefined }),
      resolveDriveHarness: () => drive,
      coordination: { authentication: true },
      driverRetry: { enabled: false },
      wake: { debounceMs: 0 },
      journal: new InMemorySpawnJournal(),
      runId: `runtime-limits-${runtimeLimits === undefined ? 'default' : 'set'}`,
      deliverable: { check: () => true },
      continuation: testContinuation({ deadline: 1 }),
      ...(runtimeLimits === undefined ? {} : { runtimeLimits }),
    },
  )
  if (observed === undefined) throw new Error('the root drive never ran')
  return observed
}

describe('runtime limits', () => {
  it("reach the calls a run makes when set through supervise's runtimeLimits, and keep today's values when omitted", async () => {
    const set = await runObserving({
      'harness-transcript-settle-seconds': 0.05,
      'sandbox-transient-attempts': 2,
      'release-destroy-seconds': 'unlimited',
    })
    expect(set.transientAttempts).toBe(2)
    expect(set.settleEnded).toBe(true)
    expect(set.inEffect).toMatchObject({
      'harness-transcript-settle-seconds': 0.05,
      'sandbox-transient-attempts': 2,
      'release-destroy-seconds': 'unlimited',
      'durable-writer-silence-seconds': 180,
    })

    const omitted = await runObserving(undefined)
    expect(omitted.transientAttempts).toBe(5)
    // Today's six-minute settle bound: the wait is still open after 2 s.
    expect(omitted.settleEnded).toBe(false)
    expect(omitted.inEffect).toEqual(
      Object.fromEntries(
        RUNTIME_LIMITS.map((limit) => [
          limit.name,
          limit.default === Number.POSITIVE_INFINITY ? 'unlimited' : limit.default,
        ]),
      ),
    )
  })

  it("a run aborted from outside its context reads its own limits in the abort's listeners", async () => {
    // The caller's abort runs every abort listener synchronously in the CALLER's context. The
    // accepted-result grace is armed in one (driver-executor's onParentAbort), so it must read the
    // run's value there, not the default or another run's.
    const caller = new AbortController()
    let listening!: () => void
    const ready = new Promise<void>((resolve) => {
      listening = resolve
    })
    let seenInAbort: number | 'unlimited' | undefined
    const drive: DriveHarness = async ({ scope }) => {
      if (seenInAbort !== undefined || scope.signal.aborted) return
      scope.signal.addEventListener(
        'abort',
        () => {
          seenInAbort = runtimeLimitsInEffect()['accepted-result-silence-seconds']
        },
        { once: true },
      )
      listening()
      await new Promise<void>((resolve) =>
        scope.signal.addEventListener('abort', () => resolve(), { once: true }),
      )
    }
    const run = superviseForTest(
      testAgentProfile('root', { tools: runtimeToolDeclarations('submit_result') }),
      'wait for the caller',
      {
        budget: { maxTokens: 20_000, maxIterations: 4 },
        perWorker: { maxTokens: 1000, maxIterations: 2 },
        makeLeafAgent: () => ({ name: 'unused', act: async () => undefined }),
        resolveDriveHarness: () => drive,
        coordination: { authentication: true },
        driverRetry: { enabled: false },
        wake: { debounceMs: 0 },
        journal: new InMemorySpawnJournal(),
        runId: 'runtime-limits-caller-abort',
        deliverable: { check: () => true },
        continuation: testContinuation({ deadline: 1 }),
        signal: caller.signal,
        runtimeLimits: { 'accepted-result-silence-seconds': 7 },
      },
    )
    await ready
    // This test's own context holds no limits: the abort starts outside the run.
    expect(runtimeLimitsInEffect()['accepted-result-silence-seconds']).toBe(300)
    caller.abort(new Error('the caller stops the run'))
    await Promise.resolve(run).catch(() => undefined)
    expect(seenInAbort).toBe(7)
  })

  it("'unlimited' attempts repeat a transient failure until it changes", async () => {
    let attempts = 0
    const value = await withRuntimeLimits({ 'sandbox-transient-attempts': 'unlimited' }, () =>
      transientRetry(
        async () => {
          attempts += 1
          if (attempts < 8) throw Object.assign(new Error('bad gateway'), { status: 502 })
          return 'answered'
        },
        { delayMs: 1 },
      ),
    )
    expect({ value, attempts }).toEqual({ value: 'answered', attempts: 8 })
  })

  it('refuses an unknown name or an invalid value before the run starts', () => {
    const profile = testAgentProfile('root')
    const refusal = (runtimeLimits: unknown): string => {
      try {
        void supervise(profile, 'task', {
          budget: { maxTokens: 1, maxIterations: 1 },
          runtimeLimits: runtimeLimits as RuntimeLimits,
        })
      } catch (error) {
        return (error as Error).message
      }
      return 'accepted'
    }
    expect(refusal({ 'release-destroy-seconds': -1 })).toMatch(
      /release-destroy-seconds is -1; expected a number of seconds/,
    )
    expect(refusal({ 'release-destroy-seconds': 3_000_000 })).toMatch(
      /expected a number of seconds/,
    )
    expect(refusal({ 'sandbox-transient-attempts': 2.5 })).toMatch(
      /expected a positive integer of attempts/,
    )
    expect(refusal({ 'native-stop-seconds': 'lots' })).toMatch(/'unlimited', or null/)
    expect(refusal({ 'release-destroy-ms': 5 })).toMatch(/unknown limit "release-destroy-ms"/)
    expect(() => withRuntimeLimits({ 'native-stop-seconds': Number.NaN }, () => 1)).toThrow(
      /native-stop-seconds/,
    )
  })
})
