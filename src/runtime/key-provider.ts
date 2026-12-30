/**
 * `KeyProvider` — API-key provisioning for adopted external MCP servers.
 *
 * An adopted server (a `connection` artifact, or a `buildableGenerator` remote
 * emit) usually needs a credential. The credential must never ride the profile
 * or the artifact — both are logged, diffed, and stored as audit records — so
 * the profile carries only a DECLARATIVE reference: `profile.mcp[key].env.ENV_VAR_NAME`
 * = `{ kind: 'secret-ref', key: 'PROVIDER_KEY_NAME', format? }`
 *
 * and the VALUE is resolved at materialize time (`materializeLocalMcp`'s
 * `keys` option) and injected straight into the spawned server child's env.
 * Values exist only in the child process env — never in the profile, the
 * artifact registry, an error message, or a log line (errors name the KEY
 * NAME only).
 *
 * Fail-closed at every hop: a declared secret with no provider, or a provider
 * that does not hold the named key, THROWS — booting an external server
 * keyless would fail opaquely mid-eval or silently score a broken candidate.
 *
 * `envKeyProvider` is the same-host default: it reads the process env, which
 * the operator loads via dotenvx (the secrets files never touch the repo).
 *
 * >>> REAL SECRET STORES PLUG IN HERE (flagged): the sandbox SDK's
 * `client.secrets` (`SecretsManager.get(name)`) and the platform hub's
 * short-lived capability tokens (`PlatformHubClient.mintToken` →
 * `{ ENV: token }`) both satisfy `KeyProvider` with a one-line adapter; both
 * need a live service, so neither is constructed here.
 */

import type {
  AgentProfileConfigValue,
  AgentProfileMcpServer,
  AgentProfileSecretRef,
} from '@tangle-network/agent-interface'
import { ValidationError } from '../errors'

/** Resolve named secrets. The ONE seam every secret store adapts to. */
export interface KeyProvider {
  /** The value for `name`, or `undefined` when this provider does not hold it. */
  get(name: string): Promise<string | undefined>
}

/** The env-backed provider: reads the (dotenvx-loaded) process env. Empty /
 *  whitespace-only values count as absent — fail loud, not with a blank key. */
export function envKeyProvider(env: Record<string, string | undefined> = process.env): KeyProvider {
  return {
    async get(name: string): Promise<string | undefined> {
      const value = env[name]
      return value !== undefined && value.trim().length > 0 ? value : undefined
    },
  }
}

/**
 * Resolve a declared secret-env map into the real env entries for a server
 * spawn. Fail-closed: no provider or a missing key throws, naming the KEY
 * NAME only (the value never appears in any message). `label` names the
 * server for the error (e.g. `profile.mcp['exa']`).
 */
async function resolveSecretEnv(
  secretEnv: Record<string, string>,
  keys: KeyProvider | undefined,
  label: string,
): Promise<Record<string, string>> {
  const entries = Object.entries(secretEnv)
  if (entries.length === 0) return {}
  if (!keys) {
    throw new ValidationError(
      `${label} declares secret env (${entries.map(([e]) => e).join(', ')}) but no KeyProvider was supplied — refusing to boot an external server keyless`,
    )
  }
  const resolved: Record<string, string> = {}
  for (const [envName, keyName] of entries) {
    const value = await keys.get(keyName)
    if (value === undefined) {
      throw new ValidationError(
        `${label}: the KeyProvider holds no value for '${keyName}' (wanted for env ${envName}) — provision the key or drop the grant`,
      )
    }
    resolved[envName] = value
  }
  return resolved
}

/** Apply a secret-ref's declared decoration to its resolved raw value. */
function formatSecretValue(value: string, format: AgentProfileSecretRef['format']): string {
  return format === 'bearer' ? `Bearer ${value}` : value
}

/** The spawn-ready strings for one stdio MCP server: profile config values
 *  resolved, secrets separated so the client can redact them. */
export interface ResolvedMcpServerLaunch {
  args?: string[]
  /** Public env, safe to appear in diagnostics. */
  env?: Record<string, string>
  /** Resolved secret env. Reaches only the child process; redacted everywhere else. */
  protectedEnv?: Record<string, string>
}

/**
 * Resolve a profile MCP server's `args`/`env` config values (interface ≥0.40
 * `AgentProfileConfigValue`) into the plain strings a spawn needs.
 *
 * Rules, all fail-closed:
 * - `args` must be public values. A secret-ref in argv is refused: argv is
 *   readable by every host process (/proc/PID/cmdline) and outside the
 *   protected-value redaction channel, so a secret there cannot be contained.
 * - `env` secret-refs resolve through the KeyProvider (missing provider or key
 *   throws, naming the KEY NAME only) and land in `protectedEnv`.
 * - `metadata.secretEnv`, the map read before 18.0, is refused: ignoring it would
 *   start the server without its key.
 */
export async function resolveMcpServerLaunch(
  server: AgentProfileMcpServer,
  keys: KeyProvider | undefined,
  label: string,
): Promise<ResolvedMcpServerLaunch> {
  if (server.metadata?.secretEnv != null) {
    throw new ValidationError(
      `${label}: metadata.secretEnv is not read; declare each secret as env.NAME = { kind: 'secret-ref', key }`,
    )
  }
  const args = server.args?.map((value: AgentProfileConfigValue, index: number): string => {
    if (value.kind !== 'public') {
      throw new ValidationError(
        `${label}.args[${index}] is a secret-ref ('${value.key}') — argv is readable by every host process and exempt from redaction; declare the secret in env instead`,
      )
    }
    return value.value
  })

  const publicEnv: Record<string, string> = {}
  const envSecretRefs: Record<string, string> = {}
  const envSecretFormats: Record<string, AgentProfileSecretRef['format']> = {}
  for (const [envName, value] of Object.entries(server.env ?? {})) {
    if (value.kind === 'public') {
      publicEnv[envName] = value.value
    } else {
      envSecretRefs[envName] = value.key
      envSecretFormats[envName] = value.format
    }
  }

  const resolvedRefs = await resolveSecretEnv(envSecretRefs, keys, label)
  const protectedEnv: Record<string, string> = Object.fromEntries(
    Object.entries(resolvedRefs).map(([envName, raw]) => [
      envName,
      formatSecretValue(raw, envSecretFormats[envName]),
    ]),
  )

  return {
    ...(args ? { args } : {}),
    ...(server.env ? { env: publicEnv } : {}),
    ...(Object.keys(protectedEnv).length > 0 ? { protectedEnv } : {}),
  }
}
