import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { expect, it, onTestFinished } from 'vitest'
import { startRetainedRun } from '../../src/runtime/retained-run-start'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { runDriverWithRetry } from '../../src/runtime/supervise/driver-retry'
import {
  FILES,
  partialProvisionPeer,
  provisionedWorkerRecord,
  superviseProvisionedWorker,
} from '../helpers/partial-provision-peer'
import { testAgentProfile } from '../kernel/test-agent-profile'

/** The local peer for one test. */
async function peerForTest(options?: Parameters<typeof partialProvisionPeer>[0]) {
  const peer = await partialProvisionPeer(options)
  onTestFinished(() => peer.close())
  return peer
}

/** The SDK's partial provision, found in a cause chain. */
function partialProvision(error: unknown): object | undefined {
  for (let link = error, steps = 0; link && typeof link === 'object' && steps < 12; steps++) {
    if (Reflect.get(link, 'code') === 'PROFILE_FILES_MATERIALIZE_INTERRUPTED') return link
    link = Reflect.get(link, 'cause')
  }
  return undefined
}

/** The id of the box the provider's `cleanupHandle` hands back, found anywhere in a cause chain. */
function handedBack(error: unknown): unknown {
  const queue: unknown[] = [error]
  for (let steps = 0; queue.length > 0 && steps < 24; steps++) {
    const link = queue.shift()
    if (!link || typeof link !== 'object') continue
    const handle: unknown = Reflect.get(link, 'cleanupHandle')
    if (handle && typeof handle === 'object') return Reflect.get(handle, 'id')
    const errors: unknown = Reflect.get(link, 'errors')
    if (Array.isArray(errors)) queue.push(...errors)
    queue.push(Reflect.get(link, 'cause'))
  }
  return undefined
}

/** One retained turn on `provider` under the key `partial-provision`, retried by the driver. */
async function driveRetainedTurn(
  provider: AgentEnvironmentProvider,
  directory: string,
  maxAttempts: number,
) {
  const records: DriverAttemptRecord[] = []
  let failure: unknown
  try {
    await runDriverWithRetry({
      async drive() {
        await startRetainedRun({
          provider,
          environment: {
            idempotencyKey: 'partial-provision',
            profile: testAgentProfile('worker', { resources: { files: FILES } }),
          },
          turn: { turnId: 'partial-turn', prompt: 'Read local evidence.' },
          materializationTimeoutMs: 30_000,
          journalRoot: join(directory, 'admissions'),
          onAdmission: async () => {},
        })
      },
      progress: () => ({ poolTokensSpent: 0, settledCount: 0, submitted: false }),
      budget: () => ({
        tokensLeft: 100,
        tokensKnown: true,
        cacheBreakdownKnown: true,
        usdLeft: 0,
        usdCapped: false,
        usdKnown: true,
        iterationsLeft: maxAttempts,
        deadlineMs: 0,
        reservedTokens: 0,
      }),
      signal: AbortSignal.timeout(100_000),
      policy: { initialBackoffMs: 1, maxBackoffMs: 1, transientOutageMs: 0, maxAttempts },
      async onAttempt(record) {
        records.push(record)
      },
    })
  } catch (error) {
    failure = error
  }
  return { records, failure }
}

it('a partial provision stops its turn without resending the spent key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'partial-provision-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const peer = await peerForTest()
  const { records, failure } = await driveRetainedTurn(peer.provider, directory, 4)
  console.info('partial provision driver boundary', { requests: peer.requests, records })

  // The created box was deleted, which spent its key, and that key was never sent again.
  expect(peer.creates).toEqual(['partial-provision'])
  expect(peer.deletes).toEqual(['sandbox-1'])
  // Started directly, the turn's failure is the SDK's own error, with no retained wrapper.
  expect(records).toMatchObject([
    { attempt: 1, classification: 'terminal', stop: 'terminal-error' },
  ])
  expect(partialProvision(failure)).toMatchObject({ status: 502 })
}, 120_000)

it('a partial provision whose delete failed replays its box under the same key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'partial-provision-kept-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const peer = await peerForTest({ deleteFails: true })
  const { records, failure } = await driveRetainedTurn(peer.provider, directory, 2)
  console.info('partial provision kept box', { requests: peer.requests, records })

  // The provider's delete failed, so it wrapped the partial provision in an AggregateError that
  // carries the box. The turn was sent again under the same key and Sandbox replayed that box:
  // there was no second box and no refusal, and nothing deleted it.
  expect(records[0]?.error).toContain('validation and cleanup both failed')
  expect(records).toMatchObject([
    { attempt: 1, classification: 'transient' },
    { attempt: 2, classification: 'transient' },
  ])
  expect(peer.creates).toEqual(['partial-provision', 'partial-provision'])
  expect(peer.outcomes).toEqual(['created', 'idempotent_replay'])
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(peer.standing()).toEqual(['sandbox-1'])
  // The failure still hands the caller that box.
  expect(partialProvision(failure)).toMatchObject({ status: 502 })
  expect(handedBack(failure)).toBe('sandbox-1')
}, 120_000)

/** Supervise the worker on `peer` in a run directory of its own, then read its records. */
async function superviseWorker(
  peer: Awaited<ReturnType<typeof partialProvisionPeer>>,
  prefix: string,
  maxAttempts = 4,
  maxCauseFailures?: number,
) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runDir = join(directory, 'run')
  await superviseProvisionedWorker({
    url: peer.url,
    runDir,
    maxAttempts,
    ...(maxCauseFailures === undefined ? {} : { maxCauseFailures }),
  })
  const record = await provisionedWorkerRecord(runDir)
  console.info(
    `${prefix} worker settlement`,
    JSON.stringify({ requests: peer.requests, attempts: record.attempts }),
  )
  return record
}

it('a worker whose box is partially provisioned settles down as infrastructure', async () => {
  const peer = await peerForTest()
  const { attempts, settled } = await superviseWorker(peer, 'partial-provision-worker-', 1)

  // One create per key, and no key after the first: the spent attempt stops at its refusal.
  expect(peer.creates).toHaveLength(1)
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(attempts).toMatchObject([
    { record: { attempt: 1, classification: 'terminal', pendingCause: 'request-rejected' } },
  ])
  // The platform owns it, with the Sandbox code and status, and it is infrastructure.
  expect(settled).toMatchObject({
    status: 'down',
    infra: true,
    failure: {
      code: 'request-rejected',
      owner: 'platform',
      providerCode: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED',
      providerStatus: 502,
    },
  })
  expect(settled).toHaveProperty('failure.cause', expect.stringContaining('INCOMPLETELY'))
}, 180_000)

it.each([
  {
    bound: 'worker attempts',
    maxAttempts: 2,
    maxCauseFailures: undefined,
    stop: 'terminal-error',
  },
  {
    bound: 'authored cause ceiling',
    maxAttempts: 4,
    maxCauseFailures: 2,
    stop: 'repeated-failure',
  },
])(
  'an identified and retired partial allocation is retried under a fresh key within the $bound',
  async ({ maxAttempts, maxCauseFailures, stop }) => {
    const peer = await peerForTest()
    const { attempts, nested, settled } = await superviseWorker(
      peer,
      'partial-provision-fresh-',
      maxAttempts,
      maxCauseFailures,
    )

    expect(peer.outcomes).toEqual(['created', 'created'])
    expect(new Set(peer.creates).size).toBe(2)
    expect(peer.deletes).toEqual(['sandbox-1', 'sandbox-2'])
    expect(peer.standing()).toEqual([])
    const intents = nested.flatMap((event) =>
      event.kind === 'execution-admitted' && event.admission.phase === 'intent'
        ? [event.admission.idempotencyKey]
        : [],
    )
    expect(intents).toEqual(peer.creates)
    // Both retirements are on file, and the one the driver may not follow also ends it.
    const abandoned = nested.filter((event) => event.kind === 'execution-abandoned')
    expect(abandoned).toMatchObject([
      { pendingCause: 'request-rejected', outcome: 'stopped' },
      { pendingCause: 'request-rejected', outcome: 'stopped', final: { stop } },
    ])
    expect(abandoned[0]).not.toHaveProperty('final')
    expect(attempts).toHaveLength(2)
    expect(settled).toMatchObject({
      status: 'down',
      infra: true,
      failure: { owner: 'platform', providerCode: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED' },
    })
  },
  180_000,
)

it('a failed lookup of a partial allocation cannot authorize its replacement', async () => {
  const peer = await peerForTest({ hideRetirement: true })
  const { attempts, nested, settled } = await superviseWorker(peer, 'partial-provision-unknown-', 2)
  expect(peer.requests).toContain('GET /v1/sandboxes/sandbox-1')
  expect(peer.outcomes).toEqual(['created'])
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(nested.filter((event) => event.kind === 'execution-abandoned')).toEqual([])
  expect(attempts).toHaveLength(1)
  expect(settled).toMatchObject({ status: 'down', infra: true })
}, 180_000)

it('a worker resends only the partially provisioned box its failed delete kept', async () => {
  const peer = await peerForTest({ deleteFails: true })
  const { nested, attempts, settled } = await superviseWorker(peer, 'partial-provision-kept-')

  // Every resend carried the first key and Sandbox replayed the first box: no second box, no
  // new key, no refusal. The provider's one failed delete is the only delete, so the box stands.
  expect(peer.creates.length).toBeGreaterThan(1)
  expect(new Set(peer.creates).size).toBe(1)
  const replays = peer.creates.slice(1).map(() => 'idempotent_replay')
  expect(peer.outcomes).toEqual(['created', ...replays])
  expect(peer.deletes).toEqual(['sandbox-1'])
  expect(peer.standing()).toEqual(['sandbox-1'])
  expect(attempts[0]).toMatchObject({ record: { attempt: 1, classification: 'transient' } })
  expect(attempts[0]).toHaveProperty('record.error', expect.stringContaining('cleanup both failed'))
  expect(nested.filter((event) => event.kind === 'execution-abandoned')).toEqual([])
  // The same write-batch timeout ends every attempt, so the driver stops on the repeated cause, a
  // definitive refusal of the intent rather than one still in doubt (driver-executor.ts).
  expect(attempts.at(-1)).toMatchObject({
    record: { stop: 'repeated-failure', pendingCause: 'transport' },
  })
  // The settlement is the platform's infrastructure failure and names the box that still stands.
  expect(settled).toMatchObject({
    status: 'down',
    infra: true,
    failure: { code: 'transport', owner: 'platform' },
  })
  expect(settled).toHaveProperty(
    'failure.cause',
    expect.stringContaining('Sandbox sandbox-1 is RUNNING but INCOMPLETELY PROVISIONED'),
  )
}, 180_000)
