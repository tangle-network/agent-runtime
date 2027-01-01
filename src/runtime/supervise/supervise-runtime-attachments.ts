import { setTimeout as delay } from 'node:timers/promises'
import {
  type AgentProfile,
  type AgentProfileMcpServer,
  canonicalCandidateDigest,
  ProxySecretsSchema,
} from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { ValidationError } from '../../errors'
import type { WorkerSpawnContext } from '../../mcp/tools/coordination-contracts'
import { COORDINATION_CLIENT_TOOL_TIMEOUT_MS } from '../../mcp/tools/coordination-request-context'
import { runWithin } from '../../mcp/tools/coordination-tool-timeout'
import { EarlierCredentialHeldError } from './coordination-credentials'
import type { CoordinationMcpHandle } from './coordination-mcp'
import { errMessage, errorHttpStatus, refusedOutright } from './error-message'
import type { ExecutorConfig } from './runtime'
import { recordScopeOwnerSecretLeft } from './scope-capabilities'
import type { DriverSessionState } from './supervise-driver-session'
import type { Scope } from './types'

export const peerMailMcpAlias = 'agent-runtime-peer-mail'

export function peerMailRuntimeAttachment(
  profile: AgentProfile,
  backend: ExecutorConfig,
  spawnContext: Pick<WorkerSpawnContext, 'peerMailUrl'> | undefined,
): Readonly<Record<string, AgentProfileMcpServer>> | undefined {
  const url = spawnContext?.peerMailUrl
  if (url === undefined || ['router', 'router-tools'].includes(backend.backend)) return undefined
  if (backend.backend === 'provider' && backend.shared)
    throw new ValidationError('provider peer mail requires a dedicated session')
  if (backend.backend !== 'provider' && backend.backend !== 'bridge')
    throw new ValidationError('peer mail requires a provider or bridge runtime attachment')
  if (profile.mcp?.[peerMailMcpAlias] !== undefined)
    throw new ValidationError('profile MCP alias agent-runtime-peer-mail is reserved')
  return Object.freeze({
    [peerMailMcpAlias]: Object.freeze({ transport: 'http', url }) as AgentProfileMcpServer,
  })
}

export const CLAUDE_CODE_ONE_HOUR_CACHE = 'ENABLE_PROMPT_CACHING_1H'

export async function storeCoordinationSecret(
  provider: AgentEnvironmentProvider,
  secrets: NonNullable<DriverSessionState['coordinationSecrets']>,
  name: string,
  bind: CoordinationMcpHandle['bindCredential'],
  policy: Pick<AgentProfile, 'proxySecrets'>,
): Promise<Pick<AgentProfile, 'proxySecrets'>> {
  const store = provider.secrets
  if (!store?.update || !store.list || !bind)
    throw new ValidationError('provider coordination requires acknowledged fenced secret renewal')
  const stamp = (receipt: unknown): string => {
    const date = (receipt as { updatedAt?: Date } | null)?.updatedAt
    if (!(date instanceof Date) || !Number.isFinite(date.getTime()))
      throw new ValidationError('provider secret receipt has no valid updatedAt')
    return date.toISOString()
  }
  let revision: string | undefined,
    adopted = false
  const prior = secrets.get(name)
  if (prior?.binding === bind && prior.ready) return prior.policy
  // One that never became ready may have reached the store without an answer. The next offer has the
  // same bearer, finds that row and takes it over.
  await prior?.stop()
  const entry = {
    provider: provider.name,
    policy,
    ready: false,
    binding: bind,
    lost: new AbortController(),
    stop: async () => {},
    release: async () => {
      const [stopped] = await Promise.allSettled([entry.stop()])
      try {
        if (revision) await store.delete(name, { expectedUpdatedAt: revision })
        else if ((await store.list!()).some((secret) => secret.name === name))
          throw new ValidationError('coordination custody has no acknowledged owned revision')
      } catch (error) {
        if (!(error instanceof Error) || errorHttpStatus(error) !== 404) throw error
      }
      secrets.delete(name)
      if (stopped.status === 'rejected') throw stopped.reason
    },
  }
  secrets.set(name, entry)
  const lost = (cause: unknown) => {
    entry.ready = false
    entry.lost.abort(cause)
  }
  try {
    entry.stop = await bind(async (headers) => {
      const value = headers.Authorization!.slice(7)
      let expectedUpdatedAt = revision
      if (!expectedUpdatedAt) {
        try {
          revision = stamp(await store.create(name, value, entry.policy))
          return
        } catch (error) {
          if (!(error instanceof Error) || errorHttpStatus(error) !== 409) throw error
          const stored = (await store.list!()).find((s) => s.name === name)
          expectedUpdatedAt = stamp(stored)
          if (stored?.proxySecrets !== undefined || stored?.exposeInBox) {
            const recovered = ProxySecretsSchema.parse(stored.proxySecrets)
            const authority = (bindings: AgentProfile['proxySecrets']) =>
              canonicalCandidateDigest(bindings?.map(({ ttlSeconds: _, ...binding }) => binding))
            if (stored.exposeInBox || authority(recovered) !== authority(policy.proxySecrets))
              throw new ValidationError('stored coordination policy has different authority')
            // Same authority, this process's lifetime: the run's deadline may have moved or gone.
            adopted = true
          }
        }
      }
      try {
        revision = stamp(await store.update!(name, value, { ...entry.policy, expectedUpdatedAt }))
      } catch (error) {
        // Sandbox stores before it re-keys, so a failed PUT can have moved the fence; this name is ours alone.
        if (entry.ready || adopted)
          revision = await store.list!().then(
            (rows) => stamp(rows.find((row) => row.name === name)),
            () => revision,
          )
        if (adopted && !entry.ready && !refusedOutright(error))
          throw new EarlierCredentialHeldError(error)
        throw error
      }
    }, lost)
    entry.ready = true
    return entry.policy
  } catch (cause) {
    // A retained row stays for the next attempt: its boxes hold it.
    if (adopted) {
      secrets.delete(name)
      throw cause
    }
    await entry.release().catch((cleanup) => {
      throw new AggregateError([cause, cleanup], 'coordination binding and cleanup failed')
    })
    throw cause
  }
}

/**
 * A manager that moved to `provider` gives up the secrets it stored elsewhere. Its last turn there is
 * committed, and after a restart no process would know of them. One that the store does not delete is
 * named as left, and the manager's end tries it again.
 */
export async function leaveOtherProviders(
  scope: Scope<unknown>,
  secrets: DriverSessionState['coordinationSecrets'],
  provider: string,
): Promise<void> {
  for (const [name, secret] of [...(secrets ?? [])]) {
    if (secret.provider === provider) continue
    secret.ready = false
    // Before the next provider's secret can be bound, and before it holds the bearer in use.
    await secret.stop()
    const detail = await deleteCoordinationSecret(secret.release, scope.rootDeadlineAtMs)
    const row = { provider: secret.provider, name, ...(detail === undefined ? {} : { detail }) }
    await recordScopeOwnerSecretLeft(scope, row).catch(() => undefined)
  }
}

/** Aborts when a box presents a bearer that is refused here. A secret lost before this turn is not
 *  one of its own: the turn bound another, maybe at another provider. */
export function coordinationSecretLost(
  secrets: DriverSessionState['coordinationSecrets'],
): AbortSignal {
  const inUse = [...(secrets?.values() ?? [])].filter(({ ready }) => ready)
  return AbortSignal.any(inUse.map(({ lost }) => lost.signal))
}

/** How long the end of a manager waits for the store to delete its secret. */
const SECRET_DELETE_MS = 5_000

/**
 * Delete a manager's secret at its end. Its value opens nothing once the manager's coordinator is
 * closed, so an unanswered delete is tried again only briefly, and never at the cost of the answer
 * the manager gave: at most half of what is left before `deadlineAtMs`. Returns why the secret may
 * still be stored.
 */
export async function deleteCoordinationSecret(
  release: () => Promise<unknown>,
  deadlineAtMs: number | undefined,
): Promise<string | undefined> {
  const left = (deadlineAtMs ?? Number.POSITIVE_INFINITY) - Date.now()
  const until = Date.now() + (left > 0 ? Math.min(SECRET_DELETE_MS, left / 2) : SECRET_DELETE_MS)
  let detail = 'the store did not answer in time'
  for (let pause = 250; ; pause *= 2) {
    try {
      await runWithin(release(), Math.max(1, until - Date.now()), detail)
      return undefined
    } catch (error) {
      detail = errMessage(error)
      const final = error instanceof ValidationError || refusedOutright(error)
      if (final || Date.now() + pause >= until) return detail
    }
    await delay(pause)
  }
}

/** The coordination bearer's env name; Bridge lifts exactly this one off a request into memory. */
export const COORDINATION_TOKEN_ENV = 'AGENT_RUNTIME_COORDINATION_TOKEN'

/** The one coordination attachment: an unauthenticated listener gets no header, and a credentialed
 * one only a reference to the bearer its backend receives beside it. */
export function coordinationRuntimeAttachment(url: string, key?: string) {
  return {
    transport: 'http' as const,
    url,
    ...(key === undefined
      ? {}
      : {
          headers: {
            Authorization: { kind: 'secret-ref' as const, key, format: 'bearer' as const },
          },
        }),
    metadata: { toolTimeoutMs: COORDINATION_CLIENT_TOOL_TIMEOUT_MS },
  }
}
