import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import { type BusRecord, createEventBus } from '../../src/runtime'

type E =
  | { type: 'settled'; id: string }
  | { type: 'finding'; claim: string }
  | { type: 'question'; q: string }

// A monotonic clock so timestamp assertions are deterministic.
const fakeClock = () => {
  let t = 1000
  return () => t++
}

describe('event bus', () => {
  it('keeps an event invisible until awaited subscribers commit and reuses its stamp on retry', async () => {
    const bus = createEventBus<E>(fakeClock())
    const event = { type: 'settled', id: 'w1' } as const
    const attempts: BusRecord<E>[] = []
    let fail = true
    bus.subscribe((record) => {
      attempts.push(record)
      if (fail) throw new Error('product transaction unavailable')
    })

    await expect(bus.publish(event)).rejects.toThrow('product transaction unavailable')
    expect(bus.pending()).toBe(0)
    expect(bus.pullRecord()).toBeUndefined()
    expect(bus.history()).toEqual([])
    expect(bus.stats()).toEqual({ published: 0, pulled: 0, byKind: {} })

    fail = false
    await expect(bus.publish(event)).resolves.toMatchObject({ seq: 0, at: 1000, event })
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toBe(attempts[0])
    expect(bus.pullRecord()?.event).toBe(event)
    expect(bus.stats()).toEqual({ published: 1, pulled: 1, byKind: { settled: 1 } })
  })

  it('delivers an event whose text holds half a character, so its digest never ends the manager', async () => {
    const bus = createEventBus<E>(fakeClock())
    const digests: string[] = []
    bus.subscribe((record) => {
      digests.push(canonicalCandidateDigest(record.event))
    })
    await bus.publish({ type: 'question', q: 'Which one? \ud83c' })
    expect(bus.pull()).toEqual({ type: 'question', q: 'Which one? \ufffd' })
    expect(digests).toHaveLength(1)
  })
})
