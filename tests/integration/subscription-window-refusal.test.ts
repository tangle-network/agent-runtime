import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEnvironmentEvent } from '@tangle-network/agent-interface/environment-provider'
import { expect, it } from 'vitest'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import {
  createProviderFailureLedger,
  failedTurnOutcome,
  sandboxEventFromEnvironmentEvent,
} from '../../src/runtime/environment-provider/provider-event-projection'
import {
  type DriverAttemptRecord,
  HarnessTurnFailedError,
} from '../../src/runtime/supervise/driver-attempt-evidence'
import { runDriverWithRetry } from '../../src/runtime/supervise/driver-retry'
import { executorFailure } from '../../src/runtime/supervise/executor-outcome'

const refusal =
  'opencode execution failed: 已达到 5 小时的使用上限。您的限额将在 2026-11-11 21:29:38 重置。 (exit code 1)'

/** The recorded cap as Sandbox delivers it once the opencode adapter types it: the sidecar's error
 *  frame carries the adapter's code and its +08:00 reset read as UTC (agent-container cli-events.ts). */
function sandboxRefusal(resetAt: string): HarnessTurnFailedError {
  const ledger = createProviderFailureLedger()
  const event: AgentEnvironmentEvent = {
    type: 'error',
    data: { message: refusal, code: 'provider_quota_exhausted', statusCode: 429, resetAt },
  }
  ledger.observe(event, sandboxEventFromEnvironmentEvent(event))
  return new HarnessTurnFailedError(
    'tangle-sandbox',
    executorFailure({ outcome: failedTurnOutcome(ledger.finish()) })!,
  )
}

it.each(['legacy', 'typed', 'rate', 'sandbox', 'spaced', 'mixed', 'unzoned'] as const)(
  'replays the recorded %s refusal through driver retry and a cold journal read',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'subscription-window-'))
    const file = join(directory, 'journal.jsonl')
    const journal = new FileSpawnJournal(file)
    const now = Date.parse('2026-11-11T09:55:19.195Z')
    const resetAt = '2026-11-11T13:29:38.000Z'
    const paused = new Error('replay reached its first capacity wait')
    let calls = 0
    const waits: number[] = []
    // The legacy refusal names its reset only in unzoned text and arrives with no seat chain to
    // ask: nothing can say when the seat serves, so the node stops after this one turn instead of
    // redriving the model blind. Every other mode names its wait.
    const stops = mode === 'legacy' || mode === 'unzoned'
    try {
      await journal.beginTree('root', new Date(now).toISOString())
      const replay = expect(
        runDriverWithRetry({
          now: () => now,
          signal: new AbortController().signal,
          budget: () => ({
            tokensLeft: 100,
            tokensKnown: true,
            cacheBreakdownKnown: true,
            usdLeft: 0,
            usdCapped: false,
            usdKnown: true,
            iterationsLeft: 100,
            deadlineMs: now + 5 * 3_600_000,
            reservedTokens: 0,
          }),
          progress: () => ({ poolTokensSpent: 0, settledCount: 0, submitted: false }),
          async drive() {
            calls++
            if (mode === 'sandbox') throw sandboxRefusal(resetAt)
            // A zoned reset written with a space, not 'T': the same instant, held as ISO.
            if (mode === 'spaced') throw sandboxRefusal('2026-11-11 13:29:38+00:00')
            // A typed failure without a reset beside the outcome's top-level one (agent-runtime
            // #2925, a served Factory OpenCode webhook): zoned, it is the reset; unzoned, none.
            if (mode === 'mixed' || mode === 'unzoned')
              throw new HarnessTurnFailedError('opencode', {
                error: refusal,
                errorCode: 'provider_quota_exhausted',
                statusCode: 429,
                failure: { kind: 'capacity' as const, code: 'provider_quota_exhausted' },
                resetAt: mode === 'mixed' ? resetAt : '2026-11-11 21:29:38',
              })
            throw new HarnessTurnFailedError('opencode', {
              error: mode === 'rate' ? '已达到速率限制，请您控制请求频率' : refusal,
              errorCode: mode === 'typed' ? 'provider_quota_exhausted' : 'rate_limit_error',
              statusCode: 429,
              ...(mode === 'typed'
                ? {
                    failure: {
                      kind: 'capacity' as const,
                      code: 'provider_quota_exhausted',
                      resetAt,
                    },
                  }
                : {}),
            })
          },
          async onAttempt(record) {
            await journal.appendEvent('root', {
              kind: 'driver-attempt',
              id: 'root',
              record,
              attemptId: `root:${record.attempt}`,
              seq: record.attempt,
              at: new Date(now).toISOString(),
            })
          },
          async sleep(ms) {
            waits.push(ms)
            throw paused
          },
        }),
      ).rejects
      if (stops) await replay.toMatchObject({ stop: 'terminal-error' })
      else await replay.toBe(paused)
      const records: DriverAttemptRecord[] = (await new FileSpawnJournal(file).loadTree(
        'root',
      ))!.flatMap((event) => (event.kind === 'driver-attempt' ? [event.record] : []))
      expect(calls).toBe(1)
      expect(records).toHaveLength(1)
      expect(waits).toHaveLength(stops ? 0 : 1)
      if (stops) expect(records[0]).toMatchObject({ stop: 'terminal-error' })
      const held = mode === 'typed' || mode === 'sandbox' || mode === 'spaced' || mode === 'mixed'
      expect(records[0]).toMatchObject({
        classification: 'unavailable',
        ...(mode === 'sandbox' || mode === 'spaced'
          ? {}
          : {
              unavailableSignal: mode === 'rate' ? 'rate_limit_error' : 'subscription-usage-limit',
            }),
        ...(held ? { resumeAt: resetAt, retryInMs: Date.parse(resetAt) - now } : {}),
      })
      if (!held) expect(records[0]?.resumeAt).toBeUndefined()
      if (held) expect(waits).toEqual([Date.parse(resetAt) - now])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)
