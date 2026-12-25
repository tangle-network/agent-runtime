import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { Sandbox } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import { cancelRun } from '../../src/runtime/supervise/run-cancellation'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

function ofKind<K extends SpawnEvent['kind']>(
  events: readonly SpawnEvent[],
  kind: K,
): Array<Extract<SpawnEvent, { kind: K }>> {
  return events.filter((event): event is Extract<SpawnEvent, { kind: K }> => event.kind === kind)
}

/**
 * real-work-benchmark-20261202b, 18:30Z: a reopened run asked Sandbox to confirm its stopped root
 * box. The box has a caller-owned key, so only eu1 production-host-agent-08 can resume it, and that
 * host answered 503 with Retry-After 30 ("booting; memory committed"). Runtime abandoned the box
 * on that first answer and restored a 77 GB checkpoint into new boxes instead, which never came
 * up. The refusal here comes from a local server through the real Sandbox client, so the error
 * Runtime reads carries the SDK's own status, request id and Retry-After.
 *
 * - booting: the host refuses once with Retry-After, then resumes the box; the run must wait the
 *   named interval and continue in the kept box.
 * - refused: the host names a wait once, then refuses without one; the run retires the box and the
 *   journal names both answers and their request ids.
 * - budgeted: the host names a wait every time, and the press set `retainedResume.retryBudgetMs`
 *   to 0; the first answer's wait would overrun that budget, so the run retires the box after one
 *   lookup. Unset, the budget is unlimited (Drew, 2026-12-02: limits are settings, unlimited by
 *   default), which `booting` and `refused` run under.
 */
it.each(['booting', 'refused', 'budgeted'] as const)(
  'a resume answered 503 with Retry-After is retried before the kept box is abandoned (%s)',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), `resume-retry-${mode}-`))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = `resume-retry-${mode}`
    const runDir = join(directory, 'run')

    let hits = 0
    // Whether the host's answers name a wait, set per lookup.
    let namesWait = true
    // HTTP requests each lookup sent: Runtime asks the SDK for one, so its own 503 retry is off.
    const requestsPerLookup: number[] = []
    const server = createServer(async (request, response) => {
      for await (const _chunk of request) {
        // Drain the request before answering its refusal.
      }
      hits += 1
      response.writeHead(503, {
        'content-type': 'application/json',
        'x-request-id': `req-resume-${hits}`,
        ...(namesWait ? { 'retry-after': '1' } : {}),
      })
      response.end(
        JSON.stringify({
          error: {
            code: 'UNAVAILABLE',
            message: 'host booting; memory committed',
            retryable: true,
          },
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing HTTP boundary')
    const host = new Sandbox({
      apiKey: 'offline-not-a-secret',
      baseUrl: `http://127.0.0.1:${address.port}`,
      trustLocalCliAuth: false,
      directExec: false,
    })

    // first: the box runs one turn and settlement cannot destroy it (retention hold).
    // stopped: the reopened run's lookups of the kept box reach the booting host.
    let phase: 'first' | 'stopped' = 'first'
    let kept: string | undefined
    let lookups = 0
    const lookupTimes: number[] = []
    const native = nativeSeatProvider(directory, { recordOutput: true })
    const provider: AgentEnvironmentProvider = {
      ...native,
      capabilities: async () => ({
        ...(await native.capabilities()),
        create: { runtimeAttachments: { mcp: true } },
      }),
      get: async (id, options) => {
        if (phase === 'stopped' && id === kept) {
          lookups += 1
          lookupTimes.push(Date.now())
          // booting: the host answers once, then the box is up. refused: it answers every time.
          namesWait = mode === 'budgeted' || lookups === 1
          if (mode !== 'booting' || lookups === 1) {
            const before = hits
            try {
              // The Tangle provider forwards `retry` to the Sandbox client the same way.
              await host.get(
                id,
                options?.retry ? { retry: { attempts: options.retry.attempts } } : undefined,
              )
            } finally {
              requestsPerLookup.push(hits - before)
            }
          }
        }
        const environment = await native.get!(id, options)
        if (environment === null || phase !== 'first') return environment
        return {
          ...environment,
          destroy: async () => {
            throw Object.assign(new Error('sandbox is under retention hold'), {
              code: 'RETENTION_HOLD',
              status: 409,
            })
          },
        }
      },
    }
    const backend = { backend: 'provider' as const, provider }
    const profile = testAgentProfile('root', {
      harness: 'opencode',
      model: { provider: 'fixture', default: 'fixture/native' },
    })
    const receipts = async (): Promise<Array<{ control: { environmentId: string } }>> =>
      (await readFile(join(directory, 'native-receipts.jsonl'), 'utf8').catch(() => ''))
        .trim()
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line))
    const options = {
      pursuitId: runId,
      runId,
      runDir,
      backend,
      driverBackend: backend,
      budget: { maxTokens: 1000, maxIterations: 20 },
      driverRetry: { enabled: false },
      ...(mode === 'budgeted' ? { retainedResume: { retryBudgetMs: 0 } } : {}),
      // The refused box's delete is refused as well; nothing here depends on how long that is retried.
      teardownConfirmMs: 2_000,
      continuation: testContinuation(),
      maxDepth: 0,
      coordination: {
        authentication: {
          signingKeys: {
            activeKeyId: 'integration',
            keys: { integration: 'integration-secret-'.repeat(4) },
          },
        },
        publicUrl: (addr: { port: number }) => `http://127.0.0.1:${addr.port}/manager`,
      },
      finalizer: () => {
        if (phase === 'first')
          cancelRun(runDir, 'first-stop', { operator: 'integration', reason: 'stop first segment' })
        return 'done'
      },
      deliverable: {
        check: async (value: unknown) =>
          value === 'done' && phase === 'stopped' && (await receipts()).length >= 2,
      },
    }
    const journal = async () =>
      (await createFileRunContext(runDir).journal.loadTree(runId)) ?? ([] as SpawnEvent[])
    const task = 'Produce one checked native result.'

    await supervisePursuit(profile, task, options)
    kept = (await receipts())[0]?.control.environmentId
    expect(kept).toBeDefined()

    phase = 'stopped'
    const reopened = await supervisePursuit(profile, task, {
      ...options,
      reopen: { operator: 'integration', reason: 'continue checked work', operationId: 'reopen-1' },
    })
    expect(reopened.result.kind, JSON.stringify(reopened.result)).toBe('winner')
    expect(lookups).toBeGreaterThanOrEqual(mode === 'budgeted' ? 1 : 2)
    // The resume confirmation's lookups (one when the host boots or the budget is spent, two before
    // it retires the box) were one request each, so every answer and its Retry-After reached
    // Runtime. Later lookups of a retired box belong to settlement's destroy, which keeps the SDK's
    // own retry.
    const resumeCount = mode === 'refused' ? 2 : 1
    expect(requestsPerLookup.slice(0, resumeCount), JSON.stringify(requestsPerLookup)).toEqual(
      Array(resumeCount).fill(1),
    )
    // The second lookup waited out the named interval.
    if (mode !== 'budgeted') expect(lookupTimes[1]! - lookupTimes[0]!).toBeGreaterThanOrEqual(1_000)

    const events = await journal()
    const retired = ofKind(events, 'environment-teardown').filter((event) => event.retired === true)
    const ran = await receipts()
    expect(ran).toHaveLength(2)
    if (mode === 'booting') {
      // The run waited for the host and continued in the box only it could resume.
      expect(retired).toEqual([])
      expect(ran[1]?.control.environmentId).toBe(kept)
      return
    }
    // The host stopped naming a wait: the box was retired, and the journal says what each
    // attempt was answered and by which request.
    expect(ran[1]?.control.environmentId).not.toBe(kept)
    expect(retired).toMatchObject([{ environmentId: kept, destroyed: false }])
    const detail = retired[0]?.detail ?? ''
    expect(detail).toContain('host booting; memory committed')
    if (mode === 'budgeted') {
      // The first answer named a wait the press's budget could not hold: one attempt, then retired.
      expect(detail).toMatch(/request req-resume-1, retry-after 1000 ms/u)
      expect(detail).not.toContain('req-resume-2')
      return
    }
    expect(detail).toMatch(
      /attempt 1 refused after \d+ ms \(HTTP 503, [^)]*request req-resume-1, retry-after 1000 ms\)/u,
    )
    expect(detail).toMatch(
      /attempt 2 refused after \d+ ms \(HTTP 503, [^)]*request req-resume-2\)/u,
    )
  },
  240_000,
)
