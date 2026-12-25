import { describe, expect, it } from 'vitest'
import { InMemoryFeedbackStore } from '../../src/mcp/feedback-store'
import { DelegationTaskQueue } from '../../src/mcp/task-queue'
import { createDelegateFeedbackHandler } from '../../src/mcp/tools/delegate-feedback'

describe('createDelegateFeedbackHandler', () => {
  it('isolates events by namespace', async () => {
    const queue = new DelegationTaskQueue()
    const store = new InMemoryFeedbackStore()
    const handler = createDelegateFeedbackHandler({ queue, store })
    await handler({
      refersTo: { kind: 'outcome', ref: 'x' },
      rating: { score: 0.5, notes: 'n' },
      by: 'user',
      namespace: 'a',
    })
    await handler({
      refersTo: { kind: 'outcome', ref: 'x' },
      rating: { score: 0.5, notes: 'n' },
      by: 'user',
      namespace: 'b',
    })
    expect((await store.list({ namespace: 'a' })).length).toBe(1)
    expect((await store.list({ namespace: 'b' })).length).toBe(1)
    expect((await store.list({ namespace: 'c' })).length).toBe(0)
  })
})
