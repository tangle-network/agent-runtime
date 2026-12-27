import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { ValidationError } from '../../errors'
import { errorHttpStatus } from './error-message'
import { COORDINATION_TOKEN_ENV } from './supervise-runtime-attachments'

/** The acknowledged revision of a manager's stored proxy credential. Contains no bearer. */
export interface ManagedWorkerGrant {
  readonly name: string
  readonly updatedAt: string
}

export async function releaseManagedWorkerGrant(
  provider: Pick<AgentEnvironmentProvider, 'secrets'>,
  grant: ManagedWorkerGrant,
): Promise<void> {
  const { name, updatedAt } = grant
  const suffix = name.slice(COORDINATION_TOKEN_ENV.length + 1)
  if (
    !name.startsWith(`${COORDINATION_TOKEN_ENV}_`) ||
    !/^[0-9A-F]{24}$/u.test(suffix) ||
    !Number.isFinite(Date.parse(updatedAt)) ||
    new Date(updatedAt).toISOString() !== updatedAt
  )
    throw new ValidationError('managed worker grant receipt has an invalid name or revision')
  const store = provider.secrets
  if (!store?.delete) throw new ValidationError('the provider cannot release the managed grant')
  try {
    await store.delete(name, { expectedUpdatedAt: updatedAt })
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause
    const status = errorHttpStatus(cause)
    if (status === 404) return
    // A conflict can also mean the store is busy. Only a different revision or confirmed
    // absence discharges the obligation; never retry a delete against the newer receipt.
    if ((status === 409 || status === 412) && store.list) {
      const current = (await store.list()).find((row) => row.name === name)
      if (
        !current ||
        (current.updatedAt instanceof Date &&
          Number.isFinite(current.updatedAt.getTime()) &&
          current.updatedAt.toISOString() !== updatedAt)
      )
        return
    }
    throw cause
  }
}
