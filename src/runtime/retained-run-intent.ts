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
import { markBoxStanding } from './supervise/error-message'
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
    else await environment.destroy()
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

export function retainedCreateMaterial(
  environment: CreateAgentEnvironmentInput,
): Record<string, unknown> {
  const { workspace, resources } = environment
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
      environment.runtimeAttachments === undefined
        ? undefined
        : canonicalCandidateDigest(environment.runtimeAttachments),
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
  const { runtimeSecrets: _values, ...publicBackend } = backend ?? {}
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
      : input.providerOptions,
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
