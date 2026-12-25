import { describe, expect, it } from 'vitest'
import {
  createInMemoryWorkspaceStore,
  createMemoryTools,
  workspaceStoreContractCases,
} from '../../src/workspace-store'

describe('in-memory workspace store contract', () => {
  for (const contractCase of workspaceStoreContractCases(
    () => {
      let nextId = 0
      return createInMemoryWorkspaceStore({
        newId: () => `41110000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
      })
    },
    { idempotentOperations: true },
  )) {
    it(contractCase.name, contractCase.run)
  }
})

describe('workspace tools', () => {
  it('takes identity from the trusted turn, never from arguments', async () => {
    const store = createInMemoryWorkspaceStore()
    const [remember] = createMemoryTools({
      store,
      activeTurn: async () => ({ workspaceId: 'w', memberId: 'alice', role: 'member' }),
    })
    await expect(
      remember!.run({ text: 'x', kind: 'fact', scope: 'me', memberId: 'bob' }),
    ).rejects.toThrow()
    const saved = (await remember!.run({ text: 'x', kind: 'fact', scope: 'me' })) as {
      path: string
    }
    expect(saved.path.startsWith('/memories/members/alice/')).toBe(true)
  })
})
