import { expect, it, vi } from 'vitest'
import { releaseManagedWorkerGrant } from '../../src/runtime/supervise/managed-worker-grant'
import { grantedSecrets } from '../helpers/granted-secrets'

it('a recovered cleanup cannot delete a later revision of the same stored manager grant', async () => {
  const { secrets } = grantedSecrets()
  const name = 'AGENT_RUNTIME_COORDINATION_TOKEN_0123456789ABCDEF01234567'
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
