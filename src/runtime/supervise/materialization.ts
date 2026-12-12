import { randomUUID } from 'node:crypto'
import {
  agentProfileSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
  type Sha256Digest,
} from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import type { AgentIdentity } from '@tangle-network/agent-trace-contract'
import { ValidationError } from '../../errors'
import { observedModelHasSnapshot } from '../model-identity'
import { snapshotProviderObservations } from '../provider-observation-snapshot'
import { detachedSnapshot } from './snapshot'
import type {
  ExecutionBindingReceipt,
  Executor,
  ExecutorExecutionBinding,
  ExecutorMaterialization,
  MaterializedExecutionIdentity,
  ProfileMaterializationReceipt,
  ProviderModelAttemptEvidence,
  ProviderModelExecutionEvidence,
  Runtime,
  UnknownMaterializationReason,
} from './types'

type RuntimeOwnedExecutorMaterialization =
  | {
      readonly kind: 'known'
      readonly declaration: ExecutorMaterialization
      readonly binding?: ExecutorExecutionBinding
    }
  | {
      /** A Runtime-owned external executor whose exact launch is known, but whose remote
       * materializer has not yet returned its terminal acknowledgement. This private state lets
       * Runtime validate the planned authority before execution without presenting it as proof
       * that the remote process actually used that plan. */
      readonly kind: 'pending'
      readonly runtime: Runtime
      readonly declaration: ExecutorMaterialization
      readonly binding: ExecutorExecutionBinding
    }
  | { readonly kind: 'deferred'; readonly runtime: Runtime }

interface RuntimeOwnedExecutorMaterializationRef {
  current: RuntimeOwnedExecutorMaterialization
}

const runtimeOwnedExecutorMaterializations = new WeakMap<
  object,
  RuntimeOwnedExecutorMaterializationRef
>()
interface ScopeOwnerControl {
  readonly provider: AgentEnvironmentProvider
}
const runtimeOwnedScopeOwners = new WeakMap<
  object,
  { runtime: Runtime; control?: ScopeOwnerControl }
>()
interface ProviderEvidenceState {
  readonly attempts: Array<{
    readonly observations: string[]
    providerReportedModels?: string[]
    nativeReportedModels?: string[]
    identityConflict?: boolean
    providerDispatch?: 'not_started'
    authoritativeModel?: true
    sameNativeTurn?: true
  }>
  dispatchesNoProvider?: true
}
const runtimeOwnedExecutorProviderEvidenceState = new WeakMap<object, ProviderEvidenceState>()
const noProviderDispatch = Object.freeze({
  status: 'known' as const,
  attempts: Object.freeze([]),
  models: Object.freeze([]),
})
const runtimeOwnedDriveHarnessProviderEvidenceState = new WeakMap<
  object,
  ProviderModelExecutionEvidence
>()

interface KnownReceiptInput {
  readonly authoredProfileDigest: Sha256Digest
  readonly runtime: Runtime
  readonly declaration: ExecutorMaterialization
}

interface UnknownReceiptInput {
  readonly authoredProfileDigest?: Sha256Digest
  readonly runtime: Runtime
  readonly reason: UnknownMaterializationReason
}

const declarationKeys = new Set([
  'effectiveProfile',
  'authoredProfile',
  'backend',
  'model',
  'resources',
  'execution',
  'materializer',
  'plan',
  'platformAttachments',
])

/**
 * Bind a declaration to a runtime-owned executor without putting an attestable method on the
 * public Executor interface. This module is not a package export: arbitrary caller executors stay
 * unknown even if they add a lookalike `materialization()` property.
 */
export function attestRuntimeOwnedExecutor<Out>(
  executor: Executor<Out>,
  declaration: ExecutorMaterialization,
  binding?: ExecutorExecutionBinding,
): Executor<Out> {
  runtimeOwnedExecutorMaterializations.set(executor as object, {
    current: Object.freeze({
      kind: 'known',
      declaration: detachedSnapshot(declaration, 'runtime-owned executor materialization'),
      ...(binding === undefined
        ? {}
        : {
            binding: detachedSnapshot(binding, 'runtime-owned executor execution binding'),
          }),
    }),
  })
  ensureProviderEvidenceState(executor)
  return executor
}

/** Brand an external Runtime executor whose exact remote materialization is provable only after
 * its terminal protocol acknowledgement. The declaration is a planned authority check, never a
 * known receipt; callers must finalize this same object after validating the acknowledgement. */
export function attestRuntimeOwnedPendingExecutor<Out>(
  executor: Executor<Out>,
  runtime: Runtime,
  declaration: ExecutorMaterialization,
  binding: ExecutorExecutionBinding,
): Executor<Out> {
  runtimeOwnedExecutorMaterializations.set(executor as object, {
    current: Object.freeze({
      kind: 'pending',
      runtime,
      declaration: detachedSnapshot(declaration, 'pending executor materialization'),
      binding: detachedSnapshot(binding, 'pending executor execution binding'),
    }),
  })
  return executor
}

/** Replace a private pending brand with terminally acknowledged evidence. A caller-owned executor
 * cannot enter this path because only this module can create the pending WeakMap entry. */
export function finalizeRuntimeOwnedPendingExecutor<Out>(
  executor: Executor<Out>,
  declaration: ExecutorMaterialization,
  binding: ExecutorExecutionBinding,
): Executor<Out> {
  const ref = runtimeOwnedExecutorMaterializations.get(executor as object)
  if (ref?.current.kind !== 'pending' || ref.current.runtime !== executor.runtime) {
    throw new ValidationError(
      'executor materialization: terminal acknowledgement has no matching Runtime-owned pending executor',
    )
  }
  ref.current = Object.freeze({
    kind: 'known',
    declaration: detachedSnapshot(declaration, 'runtime-owned executor materialization'),
    binding: detachedSnapshot(binding, 'runtime-owned executor execution binding'),
  })
  return executor
}

/** Mark a runtime-owned orchestration executor whose exact leaf declaration is published through
 * its private nested Scope before the first backend inference. Arbitrary executors cannot opt in. */
export function attestRuntimeOwnedDeferredExecutor<Out>(
  executor: Executor<Out>,
  runtime: Runtime,
): Executor<Out> {
  runtimeOwnedExecutorMaterializations.set(executor as object, {
    current: Object.freeze({ kind: 'deferred', runtime }),
  })
  return executor
}

/** Preserve the runtime-owned attestation when a trusted wrapper changes result semantics only. */
export function inheritRuntimeOwnedExecutorAttestation<In, Out>(
  source: Executor<In>,
  wrapper: Executor<Out>,
): Executor<Out> {
  const ref = runtimeOwnedExecutorMaterializations.get(source as object)
  if (ref !== undefined) {
    runtimeOwnedExecutorMaterializations.set(wrapper as object, ref)
  }
  const providerState = ensureProviderEvidenceState(source)
  runtimeOwnedExecutorProviderEvidenceState.set(wrapper as object, providerState)
  return wrapper
}

function ensureProviderEvidenceState<Out>(executor: Executor<Out>): ProviderEvidenceState {
  const existing = runtimeOwnedExecutorProviderEvidenceState.get(executor as object)
  if (existing !== undefined) return existing
  const state: ProviderEvidenceState = { attempts: [] }
  runtimeOwnedExecutorProviderEvidenceState.set(executor as object, state)
  return state
}

const runtimeOwnedExecutorPreparations = new WeakMap<object, Promise<void>>()

/**
 * Let a trusted wrapper finish deciding what it is before Scope reads its attestation: Scope awaits
 * `preparation` after the spawn commits and before it reads the materialization brand. A memoizing
 * wrapper uses it to learn whether it replays a stored result or runs its inner executor.
 */
export function prepareRuntimeOwnedExecutor<Out>(
  executor: Executor<Out>,
  preparation: Promise<void>,
): Executor<Out> {
  // Scope observes a rejection when it awaits; an executor Scope never readies must not crash.
  preparation.catch(() => undefined)
  runtimeOwnedExecutorPreparations.set(executor as object, preparation)
  return executor
}

/** The preparation a trusted wrapper registered, if any. */
export function runtimeOwnedExecutorPreparation<Out>(
  executor: Executor<Out>,
): Promise<void> | undefined {
  return runtimeOwnedExecutorPreparations.get(executor as object)
}

/** Record that this built-in executor does not open a Runtime-managed provider session. */
export function attestRuntimeOwnedNoProviderDispatch<Out>(executor: Executor<Out>): Executor<Out> {
  ensureProviderEvidenceState(executor).dispatchesNoProvider = true
  return executor
}

/** Read a declaration only when Runtime itself branded this exact executor object. */
export function runtimeOwnedExecutorMaterialization<Out>(
  executor: Executor<Out>,
): ExecutorMaterialization | undefined {
  const attestation = runtimeOwnedExecutorMaterializations.get(executor as object)?.current
  return attestation?.kind === 'known' ? attestation.declaration : undefined
}

/** Read one attempt binding only from the private brand on this exact executor object. */
export function runtimeOwnedExecutorExecutionBinding<Out>(
  executor: Executor<Out>,
): ExecutorExecutionBinding | undefined {
  const attestation = runtimeOwnedExecutorMaterializations.get(executor as object)?.current
  return attestation?.kind === 'known' ? attestation.binding : undefined
}

/** Read a planned external declaration only for Runtime's private pending brand. This is useful for
 * pre-execution authority checks, but must never be turned into a known durable receipt. */
export function runtimeOwnedPendingExecutorMaterialization<Out>(executor: Executor<Out>):
  | {
      readonly runtime: Runtime
      readonly declaration: ExecutorMaterialization
      readonly binding: ExecutorExecutionBinding
    }
  | undefined {
  const attestation = runtimeOwnedExecutorMaterializations.get(executor as object)?.current
  return attestation?.kind === 'pending'
    ? {
        runtime: attestation.runtime,
        declaration: attestation.declaration,
        binding: attestation.binding,
      }
    : undefined
}

/** Read the expected leaf runtime only for a privately branded deferred orchestration executor. */
export function runtimeOwnedDeferredExecutorRuntime<Out>(
  executor: Executor<Out>,
): Runtime | undefined {
  const attestation = runtimeOwnedExecutorMaterializations.get(executor as object)?.current
  return attestation?.kind === 'deferred' ? attestation.runtime : undefined
}

/** Propagate trust from a built-in driver adapter to the Agent and recursive executor it owns. */
export function attestRuntimeOwnedScopeOwner<T extends object>(
  owner: T,
  runtime: Runtime,
  control?: ScopeOwnerControl,
): T {
  runtimeOwnedScopeOwners.set(owner, { runtime, ...(control === undefined ? {} : { control }) })
  return owner
}

/** A trusted owner's existing provider control remains available before any execution turn. */
export function runtimeOwnedScopeOwnerControl(owner: object): ScopeOwnerControl | undefined {
  return runtimeOwnedScopeOwners.get(owner)?.control
}

/** Return a built-in scope owner's expected concrete leaf runtime; caller-owned functions/Agents
 * deliberately have no entry even if they add lookalike fields. */
export function runtimeOwnedScopeOwnerRuntime(owner: object): Runtime | undefined {
  return runtimeOwnedScopeOwners.get(owner)?.runtime
}

/** Mark one provider inference attempt on a Runtime-owned executor. */
export function recordRuntimeOwnedProviderAttemptStart<Out>(
  executor: Executor<Out>,
  sameNativeTurn?: 'same-native-turn',
): void {
  const state = ensureProviderEvidenceState(executor)
  state.attempts.push({ observations: [], ...(sameNativeTurn && { sameNativeTurn: true }) })
}

/** Mark the current attempt as rejected before provider dispatch.
 *
 * The caller may use this only after consuming the Router-owned
 * `provider_dispatch: "not_started"` fact. Any other error stays an empty,
 * unknown attempt and must not be upgraded here.
 */
export function recordRuntimeOwnedProviderDispatchNotStarted<Out>(executor: Executor<Out>): void {
  const state = ensureProviderEvidenceState(executor)
  const attempt = state.attempts.at(-1)
  if (attempt === undefined) {
    throw new ValidationError('provider dispatch rejection arrived before an attempt started')
  }
  if (attempt.observations.length > 0 || attempt.identityConflict === true) {
    throw new ValidationError(
      'provider dispatch rejection arrived after provider identity evidence was observed',
    )
  }
  attempt.providerDispatch = 'not_started'
}

/** Record a trusted served model on the current provider attempt. */
export function recordRuntimeOwnedProviderModel<Out>(
  executor: Executor<Out>,
  model: string,
  options?: { reportedByProvider: true } | { reportedByNativeHarness: true },
): void {
  const state = runtimeOwnedExecutorProviderEvidenceState.get(executor as object)
  const attempt = state?.attempts.at(-1)
  if (attempt === undefined) {
    throw new ValidationError('provider model observation arrived before an attempt started')
  }
  if (options && 'reportedByNativeHarness' in options) {
    attempt.nativeReportedModels ??= []
    if (attempt.nativeReportedModels.at(-1) !== model) attempt.nativeReportedModels.push(model)
    return
  }
  if (options?.reportedByProvider) {
    attempt.providerReportedModels ??= []
    const reported = attempt.providerReportedModels
    if (reported.at(-1) !== model) reported.push(model)
  } else attempt.authoritativeModel = true
  if (attempt.observations.at(-1) !== model) attempt.observations.push(model)
}

/** Convert process-local provider observations into a frozen, replayable evidence value. */
export function runtimeOwnedExecutorProviderEvidence<Out>(
  executor: Executor<Out>,
  turnStartingAt?: number,
): ProviderModelExecutionEvidence | undefined {
  const state = runtimeOwnedExecutorProviderEvidenceState.get(executor as object)
  if (state === undefined) return undefined
  if (state.attempts.length === 0) {
    return turnStartingAt === undefined && state.dispatchesNoProvider === true
      ? noProviderDispatch
      : undefined
  }
  // A native model control can admit another model before the same turn's spend is committed.
  // Keep those observations with their original metering boundary.
  let observed = state.attempts
  if (turnStartingAt !== undefined) {
    if (turnStartingAt >= observed.length) return undefined
    let end = turnStartingAt + 1
    while (observed[end]?.sameNativeTurn) end += 1
    observed = observed.slice(turnStartingAt, end)
  }
  const attempts: ReadonlyArray<ProviderModelAttemptEvidence> =
    snapshotProviderObservations(observed)
  const models = Object.freeze([...new Set(attempts.flatMap((attempt) => attempt.observations))])
  const missing = observed.some(
    (attempt) =>
      attempt.providerDispatch !== 'not_started' &&
      (attempt.observations.length === 0 ||
        (!attempt.authoritativeModel && !attempt.observations.some(observedModelHasSnapshot))),
  )
  const conflict = attempts.some((attempt) => attempt.identityConflict === true)
  const served = attempts.some((attempt) => attempt.observations.length > 0)
  return Object.freeze(
    missing || conflict || !served
      ? {
          status: 'unknown' as const,
          attempts,
          models,
          reason: conflict
            ? ('provider-model-conflict' as const)
            : ('provider-model-missing' as const),
        }
      : { status: 'known' as const, attempts, models },
  )
}

/** Mark the current provider attempt unusable after conflicting served identity metadata. */
export function recordRuntimeOwnedProviderIdentityConflict<Out>(executor: Executor<Out>): void {
  const state = ensureProviderEvidenceState(executor)
  const attempt = state.attempts.at(-1)
  if (attempt === undefined) {
    throw new ValidationError('provider identity conflict arrived before an attempt started')
  }
  attempt.identityConflict = true
}

/** Attach one executor's provider evidence to a Runtime-owned root drive for final projection. */
export function recordRuntimeOwnedDriveHarnessProviderEvidence(
  owner: object,
  evidence: ProviderModelExecutionEvidence | undefined,
): void {
  if (evidence === undefined) return
  const prior = runtimeOwnedDriveHarnessProviderEvidenceState.get(owner)
  if (prior === undefined) {
    runtimeOwnedDriveHarnessProviderEvidenceState.set(owner, evidence)
    return
  }
  const attempts = Object.freeze([...prior.attempts, ...evidence.attempts])
  const models = Object.freeze([...new Set([...prior.models, ...evidence.models])])
  const missing = [prior, evidence].some(
    (record) =>
      record.status === 'unknown' &&
      record.attempts.some((attempt) => attempt.providerDispatch !== 'not_started'),
  )
  const conflict = attempts.some((attempt) => attempt.identityConflict === true)
  const served = attempts.some((attempt) => attempt.observations.length > 0)
  runtimeOwnedDriveHarnessProviderEvidenceState.set(
    owner,
    Object.freeze(
      missing || conflict || !served
        ? {
            status: 'unknown' as const,
            attempts,
            models,
            reason: conflict
              ? ('provider-model-conflict' as const)
              : ('provider-model-missing' as const),
          }
        : { status: 'known' as const, attempts, models },
    ),
  )
}

/** Read provider evidence recorded by a Runtime-owned root drive. */
export function runtimeOwnedDriveHarnessProviderEvidence(
  owner: object,
): ProviderModelExecutionEvidence | undefined {
  return runtimeOwnedDriveHarnessProviderEvidenceState.get(owner)
}

/** Build one kernel-owned known receipt from a data-only executor declaration. */
export function knownMaterializationReceipt(
  input: KnownReceiptInput,
): ProfileMaterializationReceipt {
  const declaration = detachedSnapshot(input.declaration, 'executor materialization')
  assertExactDeclaration(declaration)
  const effectiveProfile = agentProfileSchema.safeParse(declaration.effectiveProfile)
  if (!effectiveProfile.success) {
    throw new ValidationError('executor materialization: effectiveProfile must be an AgentProfile')
  }
  const authoredProfile =
    declaration.authoredProfile === undefined
      ? effectiveProfile
      : agentProfileSchema.safeParse(declaration.authoredProfile)
  if (!authoredProfile.success) {
    throw new ValidationError('executor materialization: authoredProfile must be an AgentProfile')
  }
  assertNonEmpty(declaration.backend, 'backend')
  assertNonEmpty(declaration.materializer, 'materializer')
  assertNonEmpty(declaration.execution?.kind, 'execution.kind')
  assertNonEmpty(declaration.execution?.id, 'execution.id')
  assertModel(declaration.model)
  assertResources(declaration.resources)

  let effectiveProfileDigest: Sha256Digest
  let materializationPlanDigest: Sha256Digest
  let platformAttachmentsDigest: Sha256Digest | undefined
  try {
    effectiveProfileDigest = canonicalAgentProfileDigest(effectiveProfile.data)
    if (canonicalAgentProfileDigest(authoredProfile.data) !== input.authoredProfileDigest) {
      throw new ValidationError(
        'executor materialization: authoredProfile conflicts with the admitted AgentProfile',
      )
    }
    materializationPlanDigest = canonicalCandidateDigest(jsonWireSnapshot(declaration.plan))
    platformAttachmentsDigest =
      declaration.platformAttachments === undefined
        ? undefined
        : canonicalCandidateDigest(jsonWireSnapshot(declaration.platformAttachments))
  } catch (error) {
    throw new ValidationError(
      'executor materialization: profile, plan, and attachments must be finite RFC 8785 JSON',
      { cause: error },
    )
  }

  return Object.freeze({
    status: 'known' as const,
    authoredProfileDigest: input.authoredProfileDigest,
    effectiveProfileDigest,
    materializationPlanDigest,
    ...(platformAttachmentsDigest === undefined ? {} : { platformAttachmentsDigest }),
    runtime: input.runtime,
    backend: declaration.backend,
    model: declaration.model,
    resources:
      declaration.resources ??
      ({ status: 'unknown', reason: 'executor-did-not-report-applied-resources' } as const),
    execution: declaration.execution,
    materializer: declaration.materializer,
  })
}

/** Build an explicit unknown receipt without fabricating any executor-owned identity. */
export function unknownMaterializationReceipt(
  input: UnknownReceiptInput,
): ProfileMaterializationReceipt {
  return Object.freeze({
    status: 'unknown' as const,
    ...(input.authoredProfileDigest === undefined
      ? {}
      : { authoredProfileDigest: input.authoredProfileDigest }),
    runtime: input.runtime,
    reason: input.reason,
  })
}

/** Mint a process-unique attempt id before executor construction. */
export function newExecutionAttemptId(nodeId: string): string {
  return `${nodeId}:attempt:${randomUUID()}`
}

/** Build the immutable safe receipt for a full, transient execution binding. */
export function knownExecutionBindingReceipt(
  materialization: ProfileMaterializationReceipt,
  bindingInput: ExecutorExecutionBinding,
): ExecutionBindingReceipt {
  const binding = detachedSnapshot(bindingInput, 'executor execution binding')
  assertNonEmpty(binding.attemptId, 'binding.attemptId')
  assertSafeDescriptor(binding.descriptor)
  let materializationReceiptDigest: Sha256Digest
  let bindingDigest: Sha256Digest
  try {
    materializationReceiptDigest = canonicalCandidateDigest(materialization)
    // Bind the exact JSON document a backend receives. Optional AgentProfile fields are represented
    // as `undefined` in memory but omitted by JSON transport; normalize that one distinction while
    // rejecting every non-finite/non-data value instead of silently coercing it.
    bindingDigest = canonicalCandidateDigest(jsonWireSnapshot(binding.binding))
  } catch (error) {
    throw new ValidationError('executor binding must be finite RFC 8785 JSON', { cause: error })
  }
  return Object.freeze({
    status: 'known' as const,
    attemptId: binding.attemptId,
    materializationReceiptDigest,
    bindingDigest,
    descriptor: binding.descriptor,
  })
}

/** Preserve an attempt boundary even when its caller-owned transport cannot be attested. */
export function unknownExecutionBindingReceipt(
  materialization: ProfileMaterializationReceipt,
  attemptId: string,
  reason: UnknownMaterializationReason,
  execution?: MaterializedExecutionIdentity,
): ExecutionBindingReceipt {
  assertNonEmpty(attemptId, 'binding.attemptId')
  return Object.freeze({
    status: 'unknown' as const,
    attemptId,
    materializationReceiptDigest: canonicalCandidateDigest(materialization),
    reason,
    ...(execution === undefined ? {} : { execution: Object.freeze({ ...execution }) }),
  })
}

/** Derive an authored-profile digest without turning non-canonical input into a fake identity. */
export function authoredProfileDigest(profile: unknown): Sha256Digest | undefined {
  try {
    return canonicalAgentProfileDigest(agentProfileSchema.parse(profile))
  } catch {
    return undefined
  }
}

/**
 * Who acted, as a trace span says it: the authored profile's canonical digest, its name, the model
 * and harness it declares, and a digest of its skill set. `profileDigest` is the digest the spawn
 * journal already recorded for the node, passed so the span and the journal name the same agent.
 * A field the profile does not declare stays absent; input that is not an AgentProfile yields only
 * the recorded digest, if any.
 */
export function authoredAgentIdentity(profile: unknown, profileDigest?: string): AgentIdentity {
  const parsed = agentProfileSchema.safeParse(profile)
  if (!parsed.success) return profileDigest === undefined ? {} : { profileDigest }
  const authored = parsed.data
  const digest = profileDigest ?? authoredProfileDigest(authored)
  const skills = authored.resources?.skills
  let skillsDigest: string | undefined
  try {
    skillsDigest = skills && skills.length > 0 ? canonicalCandidateDigest(skills) : undefined
  } catch {
    skillsDigest = undefined
  }
  return {
    ...(digest === undefined ? {} : { profileDigest: digest }),
    ...(authored.name ? { profileName: authored.name } : {}),
    ...(authored.model?.default ? { model: authored.model.default } : {}),
    ...(authored.harness ? { harness: authored.harness } : {}),
    ...(skillsDigest === undefined ? {} : { skillsDigest }),
  }
}

function assertExactDeclaration(value: ExecutorMaterialization): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError('executor materialization: declaration must be an object')
  }
  const unknown = Object.keys(value).filter((key) => !declarationKeys.has(key))
  if (unknown.length > 0) {
    throw new ValidationError(
      `executor materialization: unknown declaration fields: ${unknown.sort().join(', ')}`,
    )
  }
  if (!Object.hasOwn(value, 'plan')) {
    throw new ValidationError('executor materialization: plan is required')
  }
}

function assertModel(model: ExecutorMaterialization['model']): void {
  if (typeof model !== 'object' || model === null || Array.isArray(model)) {
    throw new ValidationError('executor materialization: model must be a known/unknown identity')
  }
  const keys = Object.keys(model).sort()
  if (model.status === 'known') {
    if (keys.join(',') !== 'id,status') {
      throw new ValidationError('executor materialization: known model accepts only status and id')
    }
    assertNonEmpty(model.id, 'model.id')
    return
  }
  if (model.status === 'unknown') {
    if (keys.join(',') !== 'reason,status') {
      throw new ValidationError(
        'executor materialization: unknown model accepts only status and reason',
      )
    }
    assertNonEmpty(model.reason, 'model.reason')
    return
  }
  throw new ValidationError('executor materialization: model.status must be known or unknown')
}

function assertResources(resources: ExecutorMaterialization['resources']): void {
  if (resources === undefined) return
  if (typeof resources !== 'object' || resources === null || Array.isArray(resources)) {
    throw new ValidationError('executor materialization: resources must be a known/unknown report')
  }
  const keys = Object.keys(resources).sort().join(',')
  if (resources.status === 'unknown') {
    if (keys !== 'reason,status') {
      throw new ValidationError(
        'executor materialization: unknown resources accepts only status and reason',
      )
    }
    assertNonEmpty(resources.reason, 'resources.reason')
    return
  }
  if (resources.status !== 'known') {
    throw new ValidationError('executor materialization: resources.status must be known or unknown')
  }
  const sizes: Record<string, unknown> = {
    cpu: resources.cpu,
    memoryMb: resources.memoryMb,
    diskMb: resources.diskMb,
  }
  const allowed = new Set([...Object.keys(sizes), 'accelerator', 'origin', 'observedAt', 'status'])
  const stray = Object.keys(resources).filter((key) => !allowed.has(key))
  if (stray.length > 0) {
    throw new ValidationError(
      `executor materialization: known resources accepts only ${[...allowed].sort().join(', ')}: ${stray.sort().join(', ')}`,
    )
  }
  const positive = (value: unknown, integer: boolean) =>
    Number.isFinite(value as number) &&
    (value as number) > 0 &&
    (!integer || Number.isInteger(value))
  for (const [field, value] of Object.entries(sizes).filter(([, v]) => v !== undefined)) {
    if (!positive(value, field !== 'cpu')) {
      throw new ValidationError(
        `executor materialization: resources.${field} must be a positive ${field === 'cpu' ? 'number' : 'integer'}`,
      )
    }
  }
  if (resources.accelerator !== undefined) {
    const accelerator = resources.accelerator
    assertNonEmpty(accelerator.kind, 'resources.accelerator.kind')
    if (!positive(accelerator.count, true)) {
      throw new ValidationError(
        'executor materialization: resources.accelerator.count must be a positive integer',
      )
    }
    if (accelerator.memoryMb !== undefined && !positive(accelerator.memoryMb, true)) {
      throw new ValidationError(
        'executor materialization: resources.accelerator.memoryMb must be a positive integer',
      )
    }
  }
  if (Object.values(sizes).every((v) => v === undefined) && resources.accelerator === undefined) {
    throw new ValidationError(
      'executor materialization: known resources needs at least one of cpu, memoryMb, diskMb, accelerator',
    )
  }
  if (!['estimated', 'measured', 'reported'].includes(resources.origin)) {
    throw new ValidationError(
      'executor materialization: resources.origin must be estimated, measured or reported',
    )
  }
  assertNonEmpty(resources.observedAt, 'resources.observedAt')
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`executor materialization: ${field} must be a non-empty string`)
  }
}

function assertSafeDescriptor(descriptor: ExecutorExecutionBinding['descriptor']): void {
  if (typeof descriptor !== 'object' || descriptor === null || Array.isArray(descriptor)) {
    throw new ValidationError('executor binding: descriptor must be an object')
  }
  for (const [key, value] of Object.entries(descriptor)) {
    if (/(url|uri|token|key|secret|bearer|credential|authorization)/i.test(key)) {
      throw new ValidationError(`executor binding: unsafe descriptor key ${JSON.stringify(key)}`)
    }
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      throw new ValidationError(
        `executor binding: descriptor ${JSON.stringify(key)} must be scalar`,
      )
    }
    if (typeof value === 'string' && (value.includes('://') || value.includes('@'))) {
      throw new ValidationError(
        `executor binding: descriptor ${JSON.stringify(key)} contains transport or credential text`,
      )
    }
  }
}

function jsonWireSnapshot(value: unknown, path = '$'): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ValidationError(`executor binding: ${path} must be finite`)
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      if (item === undefined) {
        throw new ValidationError(`executor binding: ${path}[${index}] cannot be undefined`)
      }
      return jsonWireSnapshot(item, `${path}[${index}]`)
    })
  }
  if (typeof value !== 'object' || value === null) {
    throw new ValidationError(`executor binding: ${path} must be JSON data`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ValidationError(`executor binding: ${path} must be a plain object`)
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined) continue
    out[key] = jsonWireSnapshot(item, `${path}.${key}`)
  }
  return out
}

/**
 * The provider-identity evidence for ONE attempt, from the served model alone. `unknown` with a
 * `provider-model-missing` reason when the attempt produced no model, because an attempt that
 * cannot name what served it is not evidence that nothing did.
 */
export function providerAttemptEvidence(model: string | undefined): ProviderModelExecutionEvidence {
  const attempts = Object.freeze([
    Object.freeze({ observations: Object.freeze(model === undefined ? [] : [model]) }),
  ])
  const models = Object.freeze(model === undefined ? [] : [model])
  return Object.freeze(
    model === undefined
      ? { status: 'unknown' as const, attempts, models, reason: 'provider-model-missing' as const }
      : { status: 'known' as const, attempts, models },
  )
}
