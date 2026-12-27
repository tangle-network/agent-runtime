import type { ServerResponse } from 'node:http'
import { ProxySecretReceiptSchema } from '@tangle-network/agent-interface'
import { grantedSecrets } from '../../helpers/granted-secrets'
import { attachments, localUrl, object } from './uncertain-create-protocol'

// The native peer acts as the box's HTTP proxy. Each lookup follows its original stored-secret
// grant; deleting and recreating a key cannot restore the grant, even if it has the same name.
export function managedGrantService(
  note: (kind: string, values?: Record<string, unknown>) => void,
  json: (response: ServerResponse, status: number, value: unknown) => void,
) {
  const grants = grantedSecrets()
  const ttlMs = new Map<string, number>()
  const declarations = new Map<string, Record<string, unknown>>()
  const receipts = new Map<string, ReturnType<typeof ProxySecretReceiptSchema.parse>>()
  const refresh = (sandboxId: string) => {
    const pin = grants.pinned(sandboxId)
    const binding = declarations.get(sandboxId)
    if (!pin || !binding) return
    const issued = Date.parse(pin.revision)
    const generation = (receipts.get(sandboxId)?.generation ?? 0) + 1
    receipts.set(
      sandboxId,
      ProxySecretReceiptSchema.parse({
        protocolVersion: 1,
        sandboxId,
        generation,
        status: 'installed',
        proxyAcknowledged: true,
        materializationAcknowledged: true,
        bindings: [
          {
            envName: pin.envName,
            secretRef: { kind: 'secret-ref', key: pin.name },
            grant: {
              protocolVersion: 1,
              grantId: `grant-${sandboxId}-${generation}`,
              sandboxId,
              epoch: 'test-computer',
              identity: {
                tenantId: 'fixture',
                issuerId: 'fixture',
                secretId: pin.id,
                revision: pin.revision,
              },
              scope: { hosts: binding.hosts },
              presentation: binding.presentation,
              placeholderFormat: 'opaque',
              issuedAt: new Date(issued).toISOString(),
              expiresAt: new Date(issued + (ttlMs.get(pin.name) ?? 120_000)).toISOString(),
            },
          },
        ],
      }),
    )
  }
  return {
    pin(environmentId: string, body: Record<string, unknown>) {
      if (!Array.isArray(body.proxySecrets) || !body.proxySecrets.length) return
      if (body.proxySecrets.length !== 1) throw new Error('Expected one manager coordination grant')
      declarations.set(environmentId, object(body.proxySecrets[0]))
      grants.pin(environmentId, body)
      refresh(environmentId)
      note('grant-pinned', { environmentId, pin: grants.pinned(environmentId) })
    },
    inspect: grants.pinned,
    receipt(id: string) {
      return receipts.get(id)
    },
    async secret(
      method: string,
      url: URL,
      body: Record<string, unknown>,
      response: ServerResponse,
    ) {
      const name =
        typeof body.name === 'string'
          ? body.name
          : decodeURIComponent(url.pathname.slice('/v1/secrets/'.length))
      const metadata = async () =>
        (await grants.secrets.list!()).map((record) => ({
          ...record,
          createdAt: record.updatedAt,
        }))
      try {
        if (method === 'GET') return json(response, 200, { secrets: await metadata() })
        if (method === 'DELETE') {
          await grants.secrets.delete(name, {
            expectedUpdatedAt: url.searchParams.get('expectedUpdatedAt') ?? undefined,
          })
          note('grant-deleted', { name })
          return json(response, 200, { name })
        }
        const operation = method === 'POST' ? grants.secrets.create : grants.secrets.update!
        if (typeof body.value !== 'string') throw new Error('Expected a synthetic test credential')
        await operation(name, body.value, body as Parameters<typeof operation>[2])
        const policy = Array.isArray(body.proxySecrets) ? object(body.proxySecrets[0]) : undefined
        if (typeof policy?.ttlSeconds === 'number') ttlMs.set(name, policy.ttlSeconds * 1000)
        if (method === 'PUT') {
          for (const id of declarations.keys()) if (grants.pinned(id)?.name === name) refresh(id)
        }
        return json(response, 200, {
          secret: (await metadata()).find((entry) => entry.name === name),
        })
      } catch (error) {
        return json(response, Number(object(error).status ?? 400), {
          code: 'CONFLICT',
          message: 'stored secret request refused',
        })
      }
    },
    connection(id: string, backend: Record<string, unknown>, routes: Record<string, string>) {
      const pin = grants.pinned(id)
      const holder = receipts.get(id)?.bindings[0]?.grant
      if (!pin || !holder || Date.parse(holder.expiresAt) <= Date.now())
        throw new Error('The computer has no unexpired, pinned grant')
      const [connection] = attachments(backend, { [pin.envName]: grants.presented(id) }, (raw) => {
        const source = new URL(raw)
        if (source.origin !== 'https://coordination.example.test')
          throw new Error('Unexpected coordination host')
        const target = routes[source.pathname.split('/')[2]!]
        if (!target) throw new Error('No local coordination route')
        return localUrl(target)
      })
      if (!connection) throw new Error('Missing manager coordination attachment')
      note('grant-presented', { environmentId: id, pin })
      return connection
    },
  }
}
