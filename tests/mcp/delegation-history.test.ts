import { describe, expect, it } from 'vitest'
import { DelegationTaskQueue } from '../../src/mcp/task-queue'
import {
  createDelegationHistoryHandler,
  validateDelegationHistoryArgs,
} from '../../src/mcp/tools/delegation-history'
import { delegationProfiles } from '../../src/mcp/types'

function settleTwice(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(() => setImmediate(() => resolve()))
  })
}

describe('validateDelegationHistoryArgs', () => {
  it('accepts every profile a delegation record can carry', () => {
    // Records written before 18.0 carry `ui-auditor`, and `delegate_ui_audit` was the only tool that
    // submitted to the queue. A filter that refuses it cannot read the history that exists.
    for (const profile of delegationProfiles) {
      expect(validateDelegationHistoryArgs({ profile })).toEqual({ profile })
    }
  })
})

describe('createDelegationHistoryHandler', () => {
  it('filters by namespace, profile, since', async () => {
    let ts = 1_700_000_000_000
    const queue = new DelegationTaskQueue({
      now: () => {
        ts += 1000
        return new Date(ts).toISOString()
      },
    })
    queue.submit({
      profile: 'coder',
      args: { goal: 'g', repoRoot: '/r' },
      namespace: 'a',
      run: async () => ({}) as never,
    })
    queue.submit({
      profile: 'researcher',
      args: { question: 'q', namespace: 'a' },
      namespace: 'a',
      run: async () => ({}) as never,
    })
    queue.submit({
      profile: 'coder',
      args: { goal: 'g2', repoRoot: '/r' },
      namespace: 'b',
      run: async () => ({}) as never,
    })
    await settleTwice()
    const handler = createDelegationHistoryHandler({ queue })
    const all = await handler({})
    expect(all.delegations.length).toBe(3)
    const aOnly = await handler({ namespace: 'a' })
    expect(aOnly.delegations.length).toBe(2)
    expect(aOnly.delegations.every((entry) => entry.namespace === 'a')).toBe(true)
    const coderOnly = await handler({ profile: 'coder' })
    expect(coderOnly.delegations.every((entry) => entry.profile === 'coder')).toBe(true)
    expect(coderOnly.delegations.length).toBe(2)
  })
})
