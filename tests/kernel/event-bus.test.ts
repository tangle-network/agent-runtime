import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { describe, expect, it } from 'vitest'
import type { CoordinationEvent } from '../../src/mcp/tools/coordination-events'
import { createLeadIntake } from '../../src/mcp/tools/coordination-lead-intake'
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

  it('keeps cycles and shared objects, and changes only an event that holds half a character', async () => {
    const payload = (text: string) => {
      const shared = { text }
      const held: Record<string, unknown> = { first: shared, list: [shared, 1], when: new Date(0) }
      held.self = held
      return { type: 'question' as const, q: 'Which one?', held }
    }
    const bus = createEventBus(fakeClock())
    const intact = payload('whole 🏁')
    await bus.publish(intact)
    expect(bus.pull()).toBe(intact)

    const cut = payload('cut \ud83c')
    await bus.publish(cut)
    const { held } = bus.pull() as typeof cut
    expect(held.self).toBe(held)
    expect(held.first).toEqual({ text: 'cut \ufffd' })
    expect((held.list as unknown[])[0]).toBe(held.first)
    expect(held.when).toBe(cut.held.when)
    expect(cut.held.first).toEqual({ text: 'cut \ud83c' })
  })

  it('delivers an event nested deeper than the stack', async () => {
    let nested: object = { text: 'cut \ud83c' }
    for (let depth = 0; depth < 100_000; depth++) nested = { nested }
    const bus = createEventBus(fakeClock())
    await bus.publish({ type: 'question', nested })
    let at = bus.pull() as { nested?: object; text?: string }
    while (at.nested) at = at.nested
    expect(at.text).toBe('cut \ufffd')
  })

  it('delivers the outcome of a tool whose value contains itself', async () => {
    const bus = createEventBus<CoordinationEvent>(fakeClock())
    const intake = createLeadIntake({ opts: {} as never, bus, leadReceipts: new Map() })
    const value: Record<string, unknown> = { note: 'done' }
    value.self = value
    await intake.settleToolReceipt(intake.openToolReceipt('look'), { ok: true, value })
    const event = bus.pull(['tool-outcome']) as Extract<CoordinationEvent, { type: 'tool-outcome' }>
    const got = (event.outcome as { value: Record<string, unknown> }).value
    expect(got.note).toBe('done')
    expect(got.self).toBe(got)
    expect(intake.openReceiptCount()).toBe(0)
  })
})
