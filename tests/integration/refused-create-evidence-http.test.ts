import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { startRetainedRun } from '../../src/runtime/retained-run-start'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { runDriverWithRetry } from '../../src/runtime/supervise/driver-retry'
import { registry } from './fixtures/uncertain-create-protocol'

/** A credential-shaped value the Sandbox echoed into a refusal body; it must never be persisted. */
const ECHOED_SECRET = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`

/**
 * real-work-benchmark-20261202b's second reopen (18:29Z) ended "did not materialize an
 * environment after 3 creates" with no status, body or request id on the error or in the spawn
 * journal, so nobody could say which host refused or why. Each create here crosses the real
 * Sandbox client and Tangle provider to a server that refuses it with a catalogued, retryable
 * failure, a request id and a body; the persisted attempt must carry all three per create.
 */
it.each([
  { status: 500, code: 'OPERATION_FAILED', attempts: 3, slowMs: 0 },
  // A full region says no late, and the bound cuts off the client's next request.
  { status: 503, code: 'CAPACITY_EXHAUSTED', attempts: 1, slowMs: 6_500 },
])(
  'a create refused with $code after $slowMs ms records $attempts attempts, each with its status, request id and redacted body',
  async (refusal) => {
    const directory = await mkdtemp(join(tmpdir(), 'refused-create-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const requests: string[] = []
    let creates = 0
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) {
        // Drain the request before answering its refusal.
      }
      requests.push(`${request.method} ${request.url}`)
      const path = new URL(request.url ?? '/', 'http://fixture').pathname
      // The provider reads the backend registry and capabilities before it creates.
      if (path === '/v1/backends' || path === '/v1/capabilities') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(path === '/v1/backends' ? registry : {}))
        return
      }
      if (request.method === 'POST' && path === '/v1/sandboxes') creates += 1
      if (refusal.slowMs > 0) {
        if (creates > 1) return // Never answered.
        await sleep(refusal.slowMs)
      }
      response.writeHead(refusal.status, {
        'content-type': 'application/json',
        ...(refusal.status === 503 && { 'retry-after': '1' }),
        'x-request-id': `req-create-${creates}`,
      })
      response.end(
        JSON.stringify({
          error: {
            code: refusal.code,
            // agent-eval replaces a credential-shaped value whole, and Runtime redacts per line, so
            // the echoed credential's line is dropped and the reason on its own line survives.
            message: `No host has capacity for this sandbox\ncaller ${ECHOED_SECRET}`,
            retryable: true,
          },
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    )
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing HTTP boundary')
    const url = `http://127.0.0.1:${address.port}`
    const provider = createTangleProvider({
      client: new Sandbox({
        apiKey: 'offline-not-a-secret',
        baseUrl: url,
        platformUrl: url,
        trustLocalCliAuth: false,
        directExec: false,
      }),
      // The client's own limit, far past the bound where the bound is what ends the create.
      readyTimeoutMs: refusal.slowMs > 0 ? 60_000 : 2_000,
    })

    const records: DriverAttemptRecord[] = []
    let failure: unknown
    try {
      await runDriverWithRetry({
        async drive() {
          await startRetainedRun({
            provider,
            environment: {
              idempotencyKey: 'refused-create',
              profile: {
                name: 'fetch-pr',
                harness: 'opencode',
                model: { provider: 'offline', default: 'offline-test-model' },
              },
            },
            turn: { turnId: 'refused-turn', prompt: 'Read local evidence.' },
            materializationTimeoutMs: 8_000,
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
          iterationsLeft: 1,
          deadlineMs: 0,
          reservedTokens: 0,
        }),
        signal: AbortSignal.timeout(60_000),
        policy: { initialBackoffMs: 1, maxBackoffMs: 1, transientOutageMs: 0, maxAttempts: 1 },
        async onAttempt(record) {
          records.push(record)
        },
      })
    } catch (error) {
      failure = error
    }

    expect(failure).toBeDefined()
    expect(requests).toContain('POST /v1/sandboxes')
    const record = records[0]
    expect(record, JSON.stringify(records)).toBeDefined()
    // The driver's own record (journaled as `driver-attempt`) names the refusal and its request.
    expect(record?.error).toContain(`HTTP ${refusal.status}`)
    expect(record?.error).toMatch(/request req-create-\d+/u)
    expect(record?.error).toContain('No host has capacity')
    // Every create the runtime made is kept, each with what the server answered.
    const attempts = record?.createAttempts ?? []
    expect(attempts.length, JSON.stringify(record)).toBe(refusal.attempts)
    for (const [index, attempt] of attempts.entries()) {
      expect(attempt).toMatchObject({
        attempt: index + 1,
        status: refusal.status,
        code: refusal.code,
      })
      expect(attempt.requestId).toMatch(/^req-create-\d+$/u)
      expect(attempt.error).toContain('No host has capacity')
    }
    // Redaction ran on every persisted copy of the body.
    expect(JSON.stringify(records)).not.toContain(ECHOED_SECRET)
    expect(record?.error).toContain('[REDACTED:github-token]')
    expect(String(failure instanceof Error ? failure.message : failure)).not.toContain(
      ECHOED_SECRET,
    )
  },
  90_000,
)
