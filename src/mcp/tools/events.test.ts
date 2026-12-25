import { describe, expect, it } from 'vitest'
import { ValidationError } from '../../errors'
import { createEventsTools, type McpEventRecord, type McpEventSource } from './events'

function chain(seed: Array<Partial<McpEventRecord> & { payload: unknown }>): McpEventSource {
  let digest: string | undefined
  const records = seed.map((item, index) => {
    const record: McpEventRecord = {
      sequence: item.sequence ?? index + 1,
      pursuitId: item.pursuitId ?? 'pursuit-1',
      kind: item.kind ?? 'event',
      observedAt: item.observedAt ?? index + 1,
      ...(digest !== undefined ? { previousDigest: digest } : {}),
      digest: `digest-${item.sequence ?? index + 1}`,
      payload: item.payload,
    }
    digest = record.digest
    return record
  })
  return { read: async () => records }
}

describe('events subscription tools over the native journal', () => {
  it('filters by kind, pages by limit, and replays history from fromSequence', async () => {
    const source = chain([
      { payload: { d: 1 }, kind: 'decision' },
      { payload: { e: 2 } },
      { payload: { d: 3 }, kind: 'decision' },
      { payload: { e: 4 } },
    ])
    const tools = createEventsTools({ eventSource: source })
    const subscribed = (await tools.subscribeTool.handler({
      key: 'k',
      fromSequence: 0,
      kinds: ['decision'],
    })) as {
      subscriptionId: string
    }
    const page = (await tools.fetchTool.handler({
      subscriptionId: subscribed.subscriptionId,
      limit: 1,
    })) as {
      records: McpEventRecord[]
    }
    expect(page.records.map((record) => record.sequence)).toEqual([1])
    await tools.ackTool.handler({ subscriptionId: subscribed.subscriptionId, sequence: 1 })
    const next = (await tools.fetchTool.handler({
      subscriptionId: subscribed.subscriptionId,
      limit: 10,
    })) as {
      records: McpEventRecord[]
    }
    expect(next.records.map((record) => record.sequence)).toEqual([3])
  })

  it('expires subscriptions lazily; resubscribe-by-key resumes the UNACKNOWLEDGED cursor, never the watermark', async () => {
    const source = chain([
      { payload: { type: 'a' } },
      { payload: { type: 'b' } },
      { payload: { type: 'c' } },
    ])
    let now = 1_000
    const tools = createEventsTools({ eventSource: source, now: () => now })
    const subscribed = (await tools.subscribeTool.handler({
      key: 'k',
      fromSequence: 0,
      ttlSeconds: 60,
    })) as { subscriptionId: string }
    const page = (await tools.fetchTool.handler({ subscriptionId: subscribed.subscriptionId })) as {
      records: McpEventRecord[]
    }
    expect(page.records).toHaveLength(3)
    await tools.ackTool.handler({ subscriptionId: subscribed.subscriptionId, sequence: 1 })
    now += 61_000
    await expect(
      tools.fetchTool.handler({ subscriptionId: subscribed.subscriptionId }),
    ).rejects.toBeInstanceOf(ValidationError)
    // Resubscribing WITHOUT fromSequence must resume at the acknowledged cursor (1),
    // not at the watermark (3): records 2 and 3 are still owed to this consumer.
    const resumed = (await tools.subscribeTool.handler({ key: 'k' })) as {
      subscriptionId: string
      cursor: number
    }
    expect(resumed.cursor).toBe(1)
    const redelivered = (await tools.fetchTool.handler({
      subscriptionId: resumed.subscriptionId,
    })) as {
      records: McpEventRecord[]
    }
    expect(redelivered.records.map((record) => record.sequence)).toEqual([2, 3])
    expect(await tools.unsubscribeTool.handler({ subscriptionId: resumed.subscriptionId })).toEqual(
      { subscriptionId: resumed.subscriptionId, removed: true },
    )
    expect(await tools.unsubscribeTool.handler({ subscriptionId: resumed.subscriptionId })).toEqual(
      { subscriptionId: resumed.subscriptionId, removed: false },
    )
  })

  it('refuses an acknowledgement beyond the journal high-watermark', async () => {
    const source = chain([{ payload: { type: 'a' } }, { payload: { type: 'b' } }])
    const tools = createEventsTools({ eventSource: source })
    const subscribed = (await tools.subscribeTool.handler({ key: 'k', fromSequence: 0 })) as {
      subscriptionId: string
    }
    await expect(
      tools.ackTool.handler({ subscriptionId: subscribed.subscriptionId, sequence: 99 }),
    ).rejects.toThrow(/beyond the journal high-watermark/)
    // The refused ack did not move the cursor: everything is still owed.
    const page = (await tools.fetchTool.handler({ subscriptionId: subscribed.subscriptionId })) as {
      records: McpEventRecord[]
      cursor: number
    }
    expect(page.cursor).toBe(0)
    expect(page.records.map((record) => record.sequence)).toEqual([1, 2])
    // A legit ack of the real watermark works.
    await tools.ackTool.handler({ subscriptionId: subscribed.subscriptionId, sequence: 2 })
  })

  it('refuses a page whose journal chain no longer links', async () => {
    const records = [
      {
        sequence: 1,
        pursuitId: 'p1',
        kind: 'event' as const,
        observedAt: 1,
        digest: 'd1',
        payload: {},
      },
      {
        sequence: 2,
        pursuitId: 'p1',
        kind: 'event' as const,
        observedAt: 2,
        previousDigest: 'd-tampered',
        digest: 'd2',
        payload: {},
      },
    ]
    const source: McpEventSource = { read: async () => records }
    const tools = createEventsTools({ eventSource: source })
    const subscribed = (await tools.subscribeTool.handler({ key: 'k', fromSequence: 0 })) as {
      subscriptionId: string
    }
    await expect(
      tools.fetchTool.handler({ subscriptionId: subscribed.subscriptionId }),
    ).rejects.toThrow(/chain verification failed/)
  })
})
