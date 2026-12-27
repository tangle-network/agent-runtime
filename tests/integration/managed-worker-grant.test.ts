import { expect, it, vi } from 'vitest'
import type { CoordinationMcpHandle } from '../../src/runtime/supervise/coordination-mcp'
import { releaseManagedWorkerGrant } from '../../src/runtime/supervise/managed-worker-grant'
import { storeCoordinationSecret } from '../../src/runtime/supervise/supervise-runtime-attachments'
import { grantedSecrets } from '../helpers/granted-secrets'

const name = 'AGENT_RUNTIME_COORDINATION_TOKEN_0123456789ABCDEF01234567'

it('a recovered cleanup cannot delete a later revision of the same stored manager grant', async () => {
  const { secrets } = grantedSecrets()
  await secrets.create(name, 'first-fixture-value')
  const prior = (await secrets.list!())[0]!.updatedAt!.toISOString()
  await secrets.update!(name, 'second-fixture-value', { expectedUpdatedAt: prior })
  const current = (await secrets.list!())[0]!.updatedAt!.toISOString()
  const remove = vi.spyOn(secrets, 'delete')

  await releaseManagedWorkerGrant({ secrets }, { name, updatedAt: prior })
  expect(remove.mock.calls).toEqual([[name, { expectedUpdatedAt: prior }]])
  expect((await secrets.list!())[0]?.updatedAt?.toISOString()).toBe(current)

  await releaseManagedWorkerGrant({ secrets }, { name, updatedAt: current })
  expect(await secrets.list!()).toEqual([])
})

it('a returned manager cannot recreate its previous proxy grant in a different store', async () => {
  const first = grantedSecrets()
  const other = grantedSecrets()
  const held: Parameters<typeof storeCoordinationSecret>[1] = new Map()
  const bind =
    (value: string): NonNullable<CoordinationMcpHandle['bindCredential']> =>
    async (install) => {
      await install({ Authorization: `Bearer ${value}` })
      return async () => {}
    }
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
