import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createSelectSeat } from '@tangle-network/sandbox'
import { expect, it } from 'vitest'
import { InMemorySpawnJournal } from '../../src/durable/in-memory-spawn-stores'
import { SeatChain, type SeatStage, type SelectSeat } from '../../src/runtime/supervise/seat-chain'
import { prepareExecutables, withFixture } from './fixtures/uncertain-create-harness'
import { object, readRecords } from './fixtures/uncertain-create-protocol'

const stage: SeatStage = {
  harness: 'codex',
  provider: 'offline',
  model: 'document-model',
  selector: { kind: 'all-eligible' },
}

async function returnedSeat(select: SelectSeat) {
  const journal = new InMemorySpawnJournal()
  await journal.beginTree('review', new Date().toISOString())
  return new SeatChain(
    { name: 'author', harness: 'codex', seats: [stage] },
    'revision',
    'review',
    journal,
    select,
    Date.now,
    undefined,
    undefined,
    [stage],
    { seat: { seat: 'original-account', stage, stageIndex: 0 }, environmentId: 'original-box' },
  )
}

it.each(['no-reset', 'recheck-only', 'unzoned'] as const)(
  'reports confirmed account exhaustion without inventing a reset (%s)',
  async (mode) => {
    const routes: unknown[] = []
    let confirmed = false
    const select = createSelectSeat({
      runId: 'review',
      minimumValidUntil: new Date(Date.now() + 60_000).toISOString(),
      client: {} as Parameters<typeof createSelectSeat>[0]['client'],
      async transport({ selection }) {
        routes.push(selection)
        return {
          ok: false,
          status: 429,
          body: {
            error: {
              code: 'provider_quota_exhausted',
              reason: 'exhausted',
              ...(mode !== 'no-reset' && { recheckAt: '2099-01-02T03:04:05.000Z' }),
            },
          },
        }
      },
      onResolution({ refusal }) {
        confirmed = refusal?.code === 'provider_quota_exhausted' && refusal.reason === 'exhausted'
      },
      createBackend() {
        throw new Error('A refused account cannot start a backend')
      },
    })
    const chain = await returnedSeat(async (request) => {
      const selected = await select(request)
      // The pinned SDK collapses resetAt and recheckAt in resumeAt. The account host can
      // confirm the reason independently, without promoting a local status check to a reset.
      if ('resumeAt' in selected && confirmed)
        return {
          ...selected,
          usageLimit: mode === 'unzoned' ? { resetAt: '2099-01-02T03:04:05' } : {},
        }
      return selected
    })
    await expect(chain.next()).rejects.toThrow(
      /^The original managed worker account has no usage left\.$/u,
    )
    expect(routes).toEqual([
      expect.objectContaining({
        nodeId: 'revision',
        resumeSeatId: 'original-account',
        retainedEnvironmentId: 'original-box',
      }),
    ])
  },
)

it('refuses a different account even when its model and provider would match', async () => {
  const chain = await returnedSeat(async () => ({
    seat: 'different-account',
    backend: { backend: 'provider', provider: 'fixture' },
  }))
  await expect(chain.next()).rejects.toThrow(
    'the selected managed worker seat or coordination authority changed',
  )
})

it('waits for a seat slot, then reports the original account limit to the assigning lead', async () => {
  const { bundle, executables } = await prepareExecutables()
  try {
    await withFixture(
      'managed-account-exhausted',
      executables,
      async (fixture) => {
        await fixture.control({ finish: true })
        await fixture.resume()
        await fixture.wait('lead observes the returned worker and finishes', async () =>
          fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        expect(object(object(fixture.outcomes().at(-1)?.result).result).kind).toBe('winner')
        const { boxes, requests } = await fixture.state()
        const author = boxes.find((box) => object(box.backend.profile).name === 'author')!
        const first = requests.find((row) => row.kind === 'lead-read-first')!
        const next = requests.find((row) => row.kind === 'lead-returned-draft')!
        const refusal = requests.find((row) => row.kind === 'lead-read-account-refusal')!
        expect(next.priorWorkerId).toBe(first.workerId)
        expect(refusal.workerId).toBe(next.workerId)
        expect(JSON.stringify(refusal.failure)).toContain(
          'The original managed worker account has no usage left. Its usage resets at 2099-01-02T03:04:05.000Z.',
        )
        const exact = {
          nodeId: next.workerId,
          stageIndex: 1,
          resumeSeatId: 'document-author',
          retainedEnvironmentId: author.id,
        }
        expect(readRecords(join(fixture.directory, 'account-selections.jsonl'))).toEqual([
          { nodeId: first.workerId, stageIndex: 0 },
          { nodeId: first.workerId, stageIndex: 1 },
          exact,
          exact,
        ])
        const events = await fixture.events()
        expect(events).toContainEqual(
          expect.objectContaining({ kind: 'seat-paused', id: next.workerId }),
        )
        expect(events.some((row) => row.kind === 'seat-segment' && row.id === next.workerId)).toBe(
          false,
        )
        expect(
          requests.filter((row) => row.kind === 'create' && row.profile === 'author'),
        ).toHaveLength(1)
        expect(
          requests.slice(requests.indexOf(first) + 1).some((row) => row.kind === 'create'),
        ).toBe(false)
        const physical = requests.filter((row) => row.environmentId === author.id)
        expect(physical.filter((row) => row.kind === 'resume')).toHaveLength(0)
        expect(physical.filter((row) => row.kind === 'dispatch')).toHaveLength(1)
      },
      { coordinator: false },
    )
  } finally {
    await rm(bundle, { recursive: true, force: true })
  }
}, 120_000)
