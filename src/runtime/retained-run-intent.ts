import type { ContextTransferRequest } from '@tangle-network/agent-interface'
import {
  agentWorkspaceSnapshotRefDigest,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentCapabilities,
  AgentTurnInput,
  CreateAgentEnvironmentInput,
} from '@tangle-network/agent-interface/environment-provider'
import { recordValue } from '../record-value'
import { assertProvenClose } from './environment-close-answer'
import { markBoxStanding } from './supervise/error-message'
import { peerMailMcpAlias } from './supervise/supervise-runtime-attachments'
import { promptOptionsFromAgentTurnInput } from './turn-input'

function definedMaterial(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

function recordNames(value: object | undefined): string[] | undefined {
  return value === undefined ? undefined : Object.keys(value).sort()
}

/** The provider owns the terms and active ledger. Runtime binds the exact create request. */
export function modelSendBudgetDigest(
  input: Pick<CreateAgentEnvironmentInput, 'providerOptions'> | undefined,
): string | undefined {
  const options = input?.providerOptions
  const request = options?.modelSendBudget
  if (options && Object.hasOwn(options, 'modelSendBudget') && request === undefined)
    throw new Error('The named model send authorization is missing its terms')
  return request === undefined ? undefined : canonicalCandidateDigest(request)
}

export function requireModelSendBudgetSupport(
  expected: string | undefined,
  capabilities: AgentEnvironmentCapabilities | undefined,
) {
  if (expected === undefined) return
  const create = capabilities?.create
  if (!create || !('modelSendBudget' in create) || create.modelSendBudget !== true)
    throw new Error('The provider cannot verify a model send authorization')
}

type CleanupOptions = {
  preserve?: boolean
  destroy?: (environment: AgentEnvironment) => Promise<void>
}

/** A lookup, a replay or an uncertain create never transfers ownership. Keep the key
 * replayable whenever its box still stands, including after failed cleanup. */
export async function rejectUnusedEnvironment(
  environment: AgentEnvironment,
  cause: unknown,
  options: CleanupOptions = {},
): Promise<never> {
  if (options.preserve || environment.creation !== 'created' || !environment.destroy)
    throw markBoxStanding(cause)
  try {
    if (options.destroy) await options.destroy(environment)
    else assertProvenClose(environment, await environment.destroy())
  } catch (cleanupError) {
    throw markBoxStanding(
      new AggregateError([cause, cleanupError], 'Environment setup and cleanup both failed'),
    )
  }
  throw cause
}

export async function verifyModelSendBudget(
  expected: string | undefined,
  environment: AgentEnvironment,
  options: CleanupOptions & { reattach?: boolean } = {},
) {
  if (options.reattach && expected === undefined) return
  const actual =
    'modelSendBudgetDigest' in environment ? environment.modelSendBudgetDigest : undefined
  if (actual === expected) return
  return rejectUnusedEnvironment(
    environment,
    new Error('The environment did not prove the requested model send authorization'),
    { ...options, preserve: options.preserve || options.reattach },
  )
}

/** Replay-only projection of the create identity persisted before Interface 5. */
export function legacyRetainedCreateMaterial(
  environment: CreateAgentEnvironmentInput,
): Record<string, unknown> {
  const { snapshot: _snapshot, ...workspace } = environment.workspace ?? {}
  return retainedCreateMaterial({
    ...environment,
    requestedId: undefined,
    egress: undefined,
    billingOwner: undefined,
    workspace: environment.workspace === undefined ? undefined : workspace,
  })
}

/** A worker's peer-mail address is a credential its parent's listener hands out, so a recovery
 *  cannot name it: like a secret's value, it is no part of what a replay must match. */
function withoutPeerMail<T>(attachments: T): T | undefined {
  const { mcp, ...rest } = recordValue(attachments) ?? {}
  if (!Object.hasOwn(recordValue(mcp) ?? {}, peerMailMcpAlias)) return attachments
  const { [peerMailMcpAlias]: _address, ...servers } = recordValue(mcp)!
  const kept = { ...rest, ...(Object.keys(servers).length === 0 ? {} : { mcp: servers }) }
  return Object.keys(kept).length === 0 ? undefined : (kept as T)
}

export function retainedCreateMaterial(
  environment: CreateAgentEnvironmentInput,
): Record<string, unknown> {
  const { workspace, resources } = environment
  const attachments = withoutPeerMail(environment.runtimeAttachments)
  return definedMaterial({
    placement: environment.metadata?.runtimeProviderPlacement,
    backend: environment.backend,
    requestedId: environment.requestedId,
    egress: environment.egress,
    billingOwner: environment.billingOwner,
    workspaceDigest: publicMaterialDigest(
      workspace,
      ['environment', 'image', 'repoUrl', 'gitRef', 'cwd', 'checkpoint'],
      workspace?.snapshot,
    ),
    resourcesDigest: publicMaterialDigest(resources, ['cpu', 'memoryMb', 'diskMb', 'gpu']),
    runtimeAttachmentsDigest:
      attachments === undefined ? undefined : canonicalCandidateDigest(attachments),
    name: environment.name,
    environmentVariableNames: recordNames(environment.env),
    secretNames:
      environment.secrets === undefined ? undefined : retainedSecretNames(environment.secrets),
    proxySecrets: environment.proxySecrets,
    metadataKeys: recordNames(environment.metadata),
    providerOptionNames: recordNames(environment.providerOptions),
    modelSendBudgetDigest: modelSendBudgetDigest(environment),
  })
}

type Material = Record<string, unknown>

/** The start of each part's own digest, by name, so a replay that conflicts can say which part
 *  changed. It is evidence for a reader: the request digest alone decides whether a replay matches. */
export function retainedPartDigests(groups: Record<string, Material>): string {
  return Object.entries(groups)
    .flatMap(([group, parts]) =>
      Object.entries(parts).flatMap(([name, value]) =>
        value === undefined
          ? []
          : [`${group}.${name}=${canonicalCandidateDigest(value).slice(7, 23)}`],
      ),
    )
    .sort()
    .join(' ')
}

/** The replay names the request the journal admitted, with different material: the same answer on
 *  every retry. `parts` names what changed, never a value. */
export class RetainedIntentConflictError extends Error {
  constructor(received: Material, expected: Material) {
    const { requestDigest: _request, runId: _run, partDigests: was, ...before } = received
    const { requestDigest: _expected, runId: _id, partDigests: is, ...now } = expected
    const read = (value: unknown) =>
      new Map(
        String(value ?? '')
          .split(' ')
          .map((entry) => entry.split('=') as [string, string]),
      )
    const differing = (a: Map<string, unknown>, b: Map<string, unknown>) =>
      [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name))
    const parts = [
      ...differing(new Map(Object.entries(before)), new Map(Object.entries(now))),
      ...(was === undefined ? [] : differing(read(was), read(is))),
    ]
    super(
      `retained run intent conflicts with replay material: ${parts.length === 0 ? 'the record does not say which part' : parts.join(', ')}`,
    )
    this.name = 'RetainedIntentConflictError'
  }
}

export function matchesRetainedIntent<T>(
  received: T,
  expected: T,
  expectedBudget: string | undefined,
  legacy: () => T,
) {
  const digest = canonicalCandidateDigest(received)
  if (digest === canonicalCandidateDigest(expected)) return true
  // A name-only option commitment cannot prove the terms of a later request.
  return expectedBudget === undefined && digest === canonicalCandidateDigest(legacy())
}

/** Add the retained ownership marker without attaching turn identity. */
export function retainedEnvironmentMetadata(
  metadata: Record<string, unknown> | undefined,
  idempotencyKey: string,
): Record<string, unknown> {
  return {
    ...metadata,
    retainedIdempotencyKey: idempotencyKey,
  }
}

function publicMaterialDigest(
  value: { providerOptions?: Record<string, unknown> } | undefined,
  fields: readonly string[],
  snapshot?: NonNullable<CreateAgentEnvironmentInput['workspace']>['snapshot'],
): string | undefined {
  if (value === undefined) return undefined
  const material = recordValue(value) ?? {}
  const selected = definedMaterial({
    ...Object.fromEntries(fields.map((field) => [field, material[field]])),
    snapshotDigest: snapshot === undefined ? undefined : agentWorkspaceSnapshotRefDigest(snapshot),
    providerOptionNames: recordNames(value.providerOptions),
  })
  return canonicalCandidateDigest(selected)
}

function retainedSecretNames(
  secrets: NonNullable<CreateAgentEnvironmentInput['secrets']>,
): NonNullable<CreateAgentEnvironmentInput['secrets']> {
  if (!Array.isArray(secrets)) return secrets === 'all' ? secrets : Object.keys(secrets).sort()
  if (secrets.every((entry) => typeof entry === 'string')) return [...secrets].sort()
  return [...secrets].sort((a, b) =>
    canonicalCandidateDigest(a).localeCompare(canonicalCandidateDigest(b)),
  )
}

/** Project one headless turn into the material that `freshTurnInput` forwards. */
export function retainedTurnMaterial(
  input: AgentTurnInput,
  contextTransfer: ContextTransferRequest | undefined,
  fields: Pick<AgentTurnInput, 'providerOptions'> = {},
): Record<string, unknown> {
  const backend = recordValue(input.providerOptions?.backend)
  if (backend && Object.hasOwn(backend, 'runtimeSecretNames'))
    throw new Error('retained backend runtimeSecretNames is runtime-owned')
  const secrets = recordValue(backend?.runtimeSecrets)
  if (
    backend?.runtimeSecrets !== undefined &&
    (!secrets || Object.values(secrets).some((value) => typeof value !== 'string'))
  ) {
    throw new Error('retained private replay material is not string-valued')
  }
  const { runtimeSecrets: _values, ...boundBackend } = backend ?? {}
  const attachments = withoutPeerMail(boundBackend.runtimeAttachments)
  const { runtimeAttachments: _bound, ...bareBackend } = boundBackend
  const publicBackend =
    attachments === undefined ? bareBackend : { ...bareBackend, runtimeAttachments: attachments }
  const { backend: _backend, ...otherOptions } = input.providerOptions ?? {}
  // Options that held only the address leave none behind, as in a turn that never had one.
  const publicOptions =
    attachments === boundBackend.runtimeAttachments
      ? input.providerOptions
      : Object.keys(publicBackend).length > 0
        ? { ...otherOptions, backend: publicBackend }
        : Object.keys(otherOptions).length > 0
          ? otherOptions
          : undefined
  return definedMaterial({
    prompt: input.prompt,
    parts: input.parts,
    toolChoice: input.toolChoice,
    model: input.model,
    previousRun: input.previousRun,
    profileDigest:
      input.profile === undefined ? undefined : canonicalAgentProfileDigest(input.profile),
    timeoutMs: input.timeoutMs,
    context: input.context,
    interactions: input.interactions,
    providerOptions: secrets
      ? {
          ...input.providerOptions,
          backend: {
            ...publicBackend,
            // Private values bind only names; every public backend field stays bound.
            runtimeSecretNames: Object.keys(secrets).sort(),
          },
        }
      : publicOptions,
    contextTransferRequestDigest: contextTransfer?.requestDigest,
    ...fields,
  })
}

export function retainedTurnForDispatch(turn: AgentTurnInput, env: CreateAgentEnvironmentInput) {
  if (recordValue(turn.providerOptions?.backend)?.runtimeSecrets === undefined) return turn
  const publicBackend = promptOptionsFromAgentTurnInput(turn).backend
  const profile = publicBackend?.profile === undefined ? env.profile : publicBackend.profile
  if (typeof profile === 'string' || !profile) return turn
  const backend: Record<string, unknown> = { ...publicBackend, profile }
  if (backend.type === undefined)
    backend.type = profile.harness === undefined ? env.backend : profile.harness
  return { ...turn, providerOptions: { ...turn.providerOptions, backend } }
}
