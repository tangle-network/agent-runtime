import { randomUUID } from 'node:crypto'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'

type Secrets = NonNullable<AgentEnvironmentProvider['secrets']>
type ProxySecrets = NonNullable<NonNullable<Parameters<Secrets['create']>[2]>['proxySecrets']>
type Stored = { id: string; value: string; updatedAt: Date; proxySecrets?: ProxySecrets }
type Grant = { readonly key: string; readonly id: string }

/**
 * Sandbox's stored secrets and the grants its boxes hold on them. A grant is pinned to the stored
 * secret's id at create, follows an update of that secret in place, and is dropped when the secret
 * is deleted or created again.
 */
export function grantedSecrets() {
  const store = new Map<string, Stored>()
  const grants = new Map<string, Map<string, Grant>>()
  let tick = 0
  const stamp = () => new Date(Date.now() + ++tick)
  const conflict = () => Object.assign(new Error('Secret already exists'), { status: 409 })
  const secrets: Secrets = {
    create: async (name, value, options) => {
      if (store.has(name)) throw conflict()
      const row: Stored = { id: randomUUID(), value, updatedAt: stamp() }
      if (options?.proxySecrets) row.proxySecrets = options.proxySecrets
      store.set(name, row)
      return { name, updatedAt: row.updatedAt }
    },
    update: async (name, value, options) => {
      const row = store.get(name)
      if (!row) throw Object.assign(new Error('Secret not found'), { status: 404 })
      if (
        options?.expectedUpdatedAt !== undefined &&
        options.expectedUpdatedAt !== row.updatedAt.toISOString()
      )
        throw conflict()
      row.value = value
      row.updatedAt = stamp()
      if (options?.proxySecrets) row.proxySecrets = options.proxySecrets
      return { name, updatedAt: row.updatedAt }
    },
    list: async () =>
      [...store].map(([name, row]) => ({
        name,
        updatedAt: row.updatedAt,
        ...(row.proxySecrets === undefined ? {} : { proxySecrets: row.proxySecrets }),
      })),
    delete: async (name, options) => {
      const stored = store.get(name)
      if (
        stored &&
        options?.expectedUpdatedAt &&
        options.expectedUpdatedAt !== stored.updatedAt.toISOString()
      )
        throw conflict()
      store.delete(name)
      return { name }
    },
  }
  return {
    secrets,
    /** Pin a new box's grants to the secrets its create names. */
    pin(environmentId: string, input: unknown): void {
      const pinned = new Map<string, Grant>()
      for (const binding of (input as { proxySecrets?: ProxySecrets }).proxySecrets ?? []) {
        const row = store.get(binding.secretRef.key)
        if (row) pinned.set(binding.envName, { key: binding.secretRef.key, id: row.id })
      }
      grants.set(environmentId, pinned)
    },
    pinned(environmentId: string) {
      const [entry] = grants.get(environmentId) ?? new Map<string, Grant>()
      if (!entry) return undefined
      const [envName, grant] = entry
      const row = store.get(grant.key)
      if (row?.id !== grant.id) return undefined
      return { envName, name: grant.key, id: grant.id, revision: row.updatedAt.toISOString() }
    },
    grantCount: (environmentId: string) => grants.get(environmentId)?.size,
    /** What the box's egress presents for its coordination bearer: the live value while the
     *  grant's source is the secret it was pinned to, else the unresolved placeholder. */
    presented(environmentId: string): string {
      const [entry] = grants.get(environmentId) ?? new Map<string, Grant>()
      if (!entry) return 'no-grant'
      const [envName, grant] = entry
      const row = store.get(grant.key)
      return row?.id === grant.id ? row.value : `placeholder-${envName}`
    },
  }
}
