import { expect, it, vi } from 'vitest'
import type { CoordinationMcpHandle } from '../../src/runtime/supervise/coordination-mcp'
import { storeCoordinationSecret } from '../../src/runtime/supervise/supervise-runtime-attachments'
import { grantedSecrets } from '../helpers/granted-secrets'

const name = 'AGENT_RUNTIME_COORDINATION_TOKEN_0123456789ABCDEF01234567'

const bind =
  (value: string): NonNullable<CoordinationMcpHandle['bindCredential']> =>
  async (install) => {
    await install({ Authorization: `Bearer ${value}` })
    return async () => {}
  }

it('warm cleanup uses the last acknowledged revision and preserves a newer grant', async () => {
  const provider = grantedSecrets()
  const held: Parameters<typeof storeCoordinationSecret>[1] = new Map()
  await storeCoordinationSecret(provider, held, name, bind('first-fixture-value'), {}, 'fresh')
  const entry = held.get(name)!
  const prior = entry.revision()!
  await provider.secrets.update!(name, 'second-fixture-value', { expectedUpdatedAt: prior })
  const current = (await provider.secrets.list!())[0]!.updatedAt!.toISOString()
  const remove = vi.spyOn(provider.secrets, 'delete')
  await expect(entry.release()).rejects.toThrow()
  expect(remove.mock.calls).toEqual([[name, { expectedUpdatedAt: prior }]])
  expect((await provider.secrets.list!())[0]?.updatedAt?.toISOString()).toBe(current)
})

it('a returned manager cannot recreate its previous proxy grant in a different store', async () => {
  const first = grantedSecrets()
  const other = grantedSecrets()
  const held: Parameters<typeof storeCoordinationSecret>[1] = new Map()
  await storeCoordinationSecret(first, held, name, bind('first-fixture-value'), {}, 'fresh')
  await expect(
    storeCoordinationSecret(first, new Map(), name, bind('unrelated-fixture-value'), {}, 'fresh'),
  ).rejects.toThrow('already in use')
  const revision = held.get(name)!.revision()
  await expect(
    storeCoordinationSecret(other, held, name, bind('returned-fixture-value'), {}, 'return'),
  ).rejects.toThrow()
  expect(await other.secrets.list!()).toEqual([])
  expect(held.get(name)!.revision()).toBe(revision)
  await storeCoordinationSecret(first, held, name, bind('returned-fixture-value'), {}, 'return')
  expect(held.get(name)!.revision()).not.toBe(revision)
})
