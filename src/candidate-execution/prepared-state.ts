import {
  type AgentCandidateBenchmarkSuite,
  type AgentCandidateBenchmarkTask,
  type AgentCandidateWorkspaceManifestMaterial,
  agentCandidateBenchmarkSuiteSchema,
  agentCandidateBenchmarkTaskSchema,
  agentCandidateProfilePlanEvidenceSchema,
} from '@tangle-network/agent-interface'
import { verifyMaterializedProfileWorkspace, verifyMaterializedWorkspace } from './artifacts'
import {
  canonicalCandidateBytes,
  canonicalCandidateDigest,
  canonicalCandidateDocument,
  immutableCandidateValue,
  omitTopLevelDigest,
  sha256Bytes,
} from './digest'
import {
  parseProtectedExecutionPlanEvidence,
  parseProtectedMaterializationReceipt,
} from './execution-documents'
import { assertAgentCandidateExecutionRoots } from './execution-roots'
import { verifyTaskCheckout } from './git-materialize'
import { parseAgentCandidateProfileActivation } from './profile'
import { modelLimits } from './protected-model-port'
import type {
  AgentCandidateExecutionPorts,
  AgentCandidateExecutorWorkspaceFile,
  AgentCandidateProtectedModelActivation,
  AgentCandidateProtectedModelReservation,
  ProtectedCandidatePreparation,
  ProtectedCandidateRequest,
} from './types'
import { CANDIDATE_TRACE_ENV, CANDIDATE_TRACE_TAGS, preparedCandidateBrand } from './types'

export interface PreparedCandidateState {
  ports: AgentCandidateExecutionPorts
  bundle: ProtectedCandidatePreparation['bundle']
  benchmarkSuite: AgentCandidateBenchmarkSuite
  benchmarkTask: AgentCandidateBenchmarkTask
  executionId: string
  roots: ProtectedCandidatePreparation['roots']
  profilePlan: ProtectedCandidatePreparation['profilePlan']
  profileActivation: ProtectedCandidatePreparation['profileActivation']
  executionPlan: ProtectedCandidatePreparation['executionPlan']
  graphInvocation?: Uint8Array
  materializationReceipt: ProtectedCandidatePreparation['materializationReceipt']
  launch: ProtectedCandidatePreparation['launch']
  instruction: ProtectedCandidatePreparation['instruction']
  resolvedModel: ProtectedCandidatePreparation['resolvedModel']
  preparationId: string
  reservationExpiresAtMs: number
  cleanupTimeoutMs: number
  resultTimeoutMs: number
  modelReservation: AgentCandidateProtectedModelReservation
  executorInputs: {
    taskFiles: ReadonlyArray<{
      path: string
      mode: number
      bytes: Uint8Array
    }>
    candidateFiles?: ReadonlyArray<{
      path: string
      mode: number
      bytes: Uint8Array
    }>
    profileFiles: ReadonlyArray<{
      path: string
      mode: number
      root?: 'agent'
      bytes: Uint8Array
    }>
  }
  memoryReservation?: {
    preparationId: string
    accessDigest: `sha256:${string}`
    expiresAtMs: number
    effectiveNamespace: string
  }
  knowledge?: ProtectedCandidatePreparation['knowledge']
  trace: ProtectedCandidatePreparation['trace']
  memory: ProtectedCandidatePreparation['memory']
}

const stateByExecution = new WeakMap<ProtectedCandidatePreparation, PreparedCandidateState>()
const lifecycleByExecution = new WeakMap<
  ProtectedCandidatePreparation,
  {
    status:
      | 'prepared'
      | 'claiming'
      | 'claimed'
      | 'running'
      | 'settling'
      | 'disposing'
      | 'succeeded'
      | 'failed'
      | 'disposal-failed'
      | 'cleanup-failed'
      | 'disposed'
  }
>()

export function createPreparedCandidateExecution(
  input: PreparedCandidateState,
): ProtectedCandidatePreparation {
  const state = detachPreparedCandidateState(input)
  assertPrivateCandidateIntegrity(state)
  const prepared = Object.freeze({
    bundle: state.bundle,
    benchmark: Object.freeze({ suite: state.benchmarkSuite, task: state.benchmarkTask }),
    executionId: state.executionId,
    roots: state.roots,
    profilePlan: evidenceView(state.profilePlan),
    profileActivation: state.profileActivation,
    executionPlan: evidenceView(state.executionPlan),
    materializationReceipt: state.materializationReceipt,
    launch: state.launch,
    instruction: bytesView(state.instruction, 'bytes'),
    resolvedModel: state.resolvedModel,
    ...(state.knowledge ? { knowledge: knowledgeView(state.knowledge) } : {}),
    trace: state.trace,
    memory: state.memory,
    [preparedCandidateBrand]: true as const,
  })
  stateByExecution.set(prepared, state)
  lifecycleByExecution.set(prepared, { status: 'prepared' })
  return prepared
}

function getPreparedCandidateState(
  prepared: ProtectedCandidatePreparation,
): PreparedCandidateState {
  const state = stateByExecution.get(prepared)
  if (!state || prepared[preparedCandidateBrand] !== true) {
    throw new Error('execution must come from prepareAgentCandidateExecution')
  }
  return state
}

/** Revalidates the exact private bytes immediately before execution or finalization. */
export function assertPreparedCandidateIntegrity(
  prepared: ProtectedCandidatePreparation,
): PreparedCandidateState {
  const state = getPreparedCandidateState(prepared)
  assertPrivateCandidateIntegrity(state)
  return state
}

/** Atomically reserves this in-memory prepared value before the first await. */
export function beginPreparedCandidateClaim(
  prepared: ProtectedCandidatePreparation,
): PreparedCandidateState {
  const state = assertPreparedCandidateIntegrity(prepared)
  transitionLifecycle(prepared, ['prepared'], 'claiming')
  return state
}

/** Claim an unexecuted preparation for explicit resource disposal. */
export function beginPreparedCandidateDisposal(
  prepared: ProtectedCandidatePreparation,
): PreparedCandidateState {
  const state = assertPreparedCandidateIntegrity(prepared)
  transitionLifecycle(prepared, ['prepared', 'disposal-failed', 'cleanup-failed'], 'disposing')
  return state
}

export function markPreparedCandidateClaimed(prepared: ProtectedCandidatePreparation): void {
  transitionLifecycle(prepared, ['claiming'], 'claimed')
}

/** Reveal protected values only after the durable claim and workspace checks succeed. */
export function beginPreparedCandidateRun(
  prepared: ProtectedCandidatePreparation,
  modelAccess: AgentCandidateProtectedModelActivation,
  memoryAccess?: { env: Readonly<Record<string, string>> },
): { state: PreparedCandidateState; request: ProtectedCandidateRequest } {
  const state = assertPreparedCandidateIntegrity(prepared)
  assertProtectedEnvironment(state, modelAccess.env, memoryAccess?.env)
  transitionLifecycle(prepared, ['claimed'], 'running')
  const completeEnvironment = immutableCandidateValue({
    ...state.launch.env,
    ...modelAccess.env,
    ...(memoryAccess?.env ?? {}),
    ...state.trace.env,
  })
  const material = state.executionPlan.value.material
  const request = Object.freeze({
    executionId: state.executionId,
    benchmark: preparedBenchmark(state),
    inputs: Object.freeze({
      task: workspaceInputView(state.benchmarkTask.workspace, state.executorInputs.taskFiles),
      ...(material.candidateWorkspace && state.executorInputs.candidateFiles
        ? {
            candidate: workspaceInputView(
              material.candidateWorkspace,
              state.executorInputs.candidateFiles,
            ),
          }
        : {}),
      profile: Object.freeze({
        files: Object.freeze(
          state.executorInputs.profileFiles.map((file) => profileFileView(file)),
        ),
      }),
    }),
    roots: state.roots.execution,
    profilePlan: evidenceView(state.profilePlan),
    profileActivation: state.profileActivation,
    executionPlan: evidenceView(state.executionPlan),
    ...(state.graphInvocation ? { graphInvocation: Uint8Array.from(state.graphInvocation) } : {}),
    materializationReceipt: state.materializationReceipt,
    launch: immutableCandidateValue({ ...state.launch, env: completeEnvironment }),
    instruction: bytesView(state.instruction, 'bytes'),
    resolvedModel: state.resolvedModel,
    hardLimits: Object.freeze({ timeoutMs: state.executionPlan.value.material.limits.timeoutMs }),
    observedLimits: Object.freeze({ maxSteps: state.executionPlan.value.material.limits.maxSteps }),
    ...(state.knowledge ? { knowledge: knowledgeView(state.knowledge) } : {}),
    trace: state.trace,
    memory: state.memory,
  })
  return { state, request }
}

function preparedBenchmark(
  state: PreparedCandidateState,
): ProtectedCandidatePreparation['benchmark'] {
  return Object.freeze({ suite: state.benchmarkSuite, task: state.benchmarkTask })
}

export function consumePreparedCandidateExecution(
  prepared: ProtectedCandidatePreparation,
  outcome: 'succeeded' | 'failed' | 'disposed' | 'disposal-failed' | 'cleanup-failed',
): void {
  transitionLifecycle(
    prepared,
    outcome === 'disposed' || outcome === 'disposal-failed' ? ['disposing'] : ['settling'],
    outcome,
  )
}

export function beginPreparedCandidateSettlement(prepared: ProtectedCandidatePreparation): void {
  transitionLifecycle(prepared, ['claiming', 'claimed', 'running'], 'settling')
}

/** Rechecks every mutable staging byte immediately before handing control to an executor. */
export async function assertPreparedCandidateWorkspaces(
  state: PreparedCandidateState,
): Promise<void> {
  const plan = state.executionPlan.value.material
  await verifyMaterializedWorkspace(
    state.roots.staging.taskRoot,
    state.benchmarkTask.workspace.material,
    {
      ignoredProtectedRootEntries: ['.git', '.sidecar'],
    },
  )
  if (state.benchmarkTask.repository) {
    await verifyTaskCheckout(state.roots.staging.taskRoot, state.benchmarkTask.repository)
  }
  await verifyMaterializedProfileWorkspace(
    state.roots.staging.profileRoot,
    state.profilePlan.value.material,
  )
  if (plan.candidateWorkspace) {
    const candidateRoot = state.roots.staging.candidateRoot
    if (!candidateRoot) throw new Error('prepared candidate staging root is missing')
    await verifyMaterializedWorkspace(candidateRoot, plan.candidateWorkspace.material)
  } else if (state.roots.staging.candidateRoot !== undefined) {
    throw new Error('disabled candidate unexpectedly has a staging root')
  }
}

function detachPreparedCandidateState(input: PreparedCandidateState): PreparedCandidateState {
  const benchmarkSuite = immutableCandidateValue(
    agentCandidateBenchmarkSuiteSchema.parse(input.benchmarkSuite),
  )
  const benchmarkTask = immutableCandidateValue(
    agentCandidateBenchmarkTaskSchema.parse(input.benchmarkTask),
  )
  const profilePlan = immutableCandidateValue(
    agentCandidateProfilePlanEvidenceSchema.parse(input.profilePlan.value),
  )
  const profileActivation = parseAgentCandidateProfileActivation(
    input.profileActivation,
    profilePlan.digest,
  )
  const executionPlan = immutableCandidateValue(
    parseProtectedExecutionPlanEvidence(input.executionPlan.value),
  )
  const receiptValue = immutableCandidateValue(
    parseProtectedMaterializationReceipt(input.materializationReceipt.value),
  )
  const materializationReceipt = canonicalCandidateDocument(
    omitTopLevelDigest(receiptValue),
  ) as ProtectedCandidatePreparation['materializationReceipt']
  if (materializationReceipt.digest !== input.materializationReceipt.digest) {
    throw new Error('materialization receipt digest changed while sealing prepared execution')
  }
  return Object.freeze({
    ports: input.ports,
    bundle: input.bundle,
    benchmarkSuite,
    benchmarkTask,
    executionId: input.executionId,
    roots: immutableCandidateValue(input.roots),
    profilePlan: Object.freeze({
      value: profilePlan,
      bytes: Uint8Array.from(input.profilePlan.bytes),
      written: Object.freeze([...input.profilePlan.written]),
    }),
    profileActivation,
    executionPlan: Object.freeze({
      value: executionPlan,
      bytes: Uint8Array.from(input.executionPlan.bytes),
    }),
    ...(input.graphInvocation ? { graphInvocation: Uint8Array.from(input.graphInvocation) } : {}),
    materializationReceipt,
    launch: immutableCandidateValue(input.launch),
    instruction: Object.freeze({
      bytes: Uint8Array.from(input.instruction.bytes),
      delivery: immutableCandidateValue(input.instruction.delivery),
    }),
    resolvedModel: immutableCandidateValue(input.resolvedModel),
    preparationId: input.preparationId,
    reservationExpiresAtMs: input.reservationExpiresAtMs,
    cleanupTimeoutMs: input.cleanupTimeoutMs,
    resultTimeoutMs: input.resultTimeoutMs,
    modelReservation: immutableCandidateValue(input.modelReservation),
    executorInputs: Object.freeze({
      taskFiles: immutableExecutorFiles(input.executorInputs.taskFiles),
      ...(input.executorInputs.candidateFiles
        ? { candidateFiles: immutableExecutorFiles(input.executorInputs.candidateFiles) }
        : {}),
      profileFiles: immutableExecutorFiles(input.executorInputs.profileFiles),
    }),
    ...(input.memoryReservation
      ? { memoryReservation: immutableCandidateValue(input.memoryReservation) }
      : {}),
    ...(input.knowledge
      ? {
          knowledge: Object.freeze({
            candidate: immutableCandidateValue(input.knowledge.candidate),
            ...(input.knowledge.stateScope
              ? { stateScope: immutableCandidateValue(input.knowledge.stateScope) }
              : {}),
            snapshot: immutableCandidateValue(input.knowledge.snapshot),
            files: immutableExecutorFiles(input.knowledge.files),
            ...(input.knowledge.retrievalConfig
              ? { retrievalConfig: Uint8Array.from(input.knowledge.retrievalConfig) }
              : {}),
          }),
        }
      : {}),
    trace: immutableCandidateValue(input.trace),
    memory: immutableCandidateValue(input.memory),
  })
}

function assertPrivateCandidateIntegrity(state: PreparedCandidateState): void {
  assertAgentCandidateExecutionRoots(state.roots.execution)
  const bundleMaterial = omitTopLevelDigest(state.bundle)
  if (canonicalCandidateDigest(bundleMaterial) !== state.bundle.digest) {
    throw new Error('prepared candidate bundle no longer matches its digest')
  }
  assertPlanEvidence(state.profilePlan.value, state.profilePlan.bytes, 'profile plan')
  parseAgentCandidateProfileActivation(state.profileActivation, state.profilePlan.value.digest)
  assertPlanEvidence(state.executionPlan.value, state.executionPlan.bytes, 'execution plan')
  parseProtectedExecutionPlanEvidence(state.executionPlan.value)
  const invocation = state.executionPlan.value.material.launch.graph?.invocation
  const invocationBytes = state.graphInvocation
  if (
    invocation
      ? !invocationBytes ||
        invocation.sha256 !== sha256Bytes(invocationBytes) ||
        invocation.byteLength !== invocationBytes.byteLength
      : invocationBytes !== undefined
  ) {
    throw new Error('prepared graph invocation differs from the sealed execution plan')
  }

  const receipt = parseProtectedMaterializationReceipt(state.materializationReceipt.value)
  const receiptBytes = canonicalCandidateBytes(omitTopLevelDigest(receipt))
  if (
    canonicalCandidateDigest(omitTopLevelDigest(receipt)) !== state.materializationReceipt.digest ||
    !Buffer.from(receiptBytes).equals(Buffer.from(state.materializationReceipt.bytes))
  ) {
    throw new Error('prepared materialization receipt no longer matches its canonical bytes')
  }

  assertSignedBenchmarkInput(state)
  const instruction = Buffer.from(state.benchmarkTask.instruction, 'utf8')
  if (
    !Buffer.from(state.instruction.bytes).equals(instruction) ||
    JSON.stringify(state.instruction.delivery) !==
      JSON.stringify(state.executionPlan.value.material.instructionDelivery)
  ) {
    throw new Error('prepared instruction no longer matches the signed execution plan')
  }
  if (
    !/^candidate-preparation\.[A-Za-z0-9_-]{43}$/.test(state.preparationId) ||
    !Number.isSafeInteger(state.reservationExpiresAtMs) ||
    state.reservationExpiresAtMs <= 0 ||
    !Number.isSafeInteger(state.cleanupTimeoutMs) ||
    state.cleanupTimeoutMs <= 0 ||
    !Number.isSafeInteger(state.resultTimeoutMs) ||
    state.resultTimeoutMs <= 0 ||
    JSON.stringify(state.resolvedModel) !==
      JSON.stringify(state.executionPlan.value.material.model.resolved) ||
    state.modelReservation.digest !== state.executionPlan.value.material.model.access.grantDigest ||
    state.modelReservation.preparationId !== state.preparationId ||
    state.modelReservation.expiresAtMs !== state.reservationExpiresAtMs ||
    canonicalCandidateDigest(state.modelReservation.network) !==
      canonicalCandidateDigest(state.executionPlan.value.material.model.access.network) ||
    canonicalCandidateDigest(state.modelReservation.enforcedLimits) !==
      canonicalCandidateDigest(modelLimits(state.executionPlan.value.material.limits))
  ) {
    throw new Error('prepared model access no longer matches the signed execution plan')
  }
  assertExecutorInputs(state)
  assertPreparedKnowledge(state)
  if (
    (state.memory.mode === 'isolated' && !state.memoryReservation) ||
    (state.memory.mode === 'disabled' && state.memoryReservation)
  ) {
    throw new Error('prepared memory reservation does not match the signed execution plan')
  }
  if (
    state.memory.mode === 'isolated' &&
    state.memoryReservation &&
    (state.memoryReservation.preparationId !== state.preparationId ||
      state.memoryReservation.expiresAtMs !== state.reservationExpiresAtMs ||
      state.memoryReservation.effectiveNamespace !== state.memory.effectiveNamespace)
  ) {
    throw new Error('prepared memory reservation identity no longer matches the execution')
  }
  if (JSON.stringify(state.memory) !== JSON.stringify(state.executionPlan.value.material.memory)) {
    throw new Error('prepared memory no longer matches the signed execution plan')
  }

  const expectedTags = {
    [CANDIDATE_TRACE_TAGS.executionId]: state.executionId,
    [CANDIDATE_TRACE_TAGS.bundleDigest]: state.bundle.digest,
    [CANDIDATE_TRACE_TAGS.executionPlanDigest]: state.executionPlan.value.digest,
    [CANDIDATE_TRACE_TAGS.materializationReceiptDigest]: state.materializationReceipt.digest,
  }
  const expectedTraceEnvironment = {
    [CANDIDATE_TRACE_ENV.executionId]: state.executionId,
    [CANDIDATE_TRACE_ENV.bundleDigest]: state.bundle.digest,
    [CANDIDATE_TRACE_ENV.executionPlanDigest]: state.executionPlan.value.digest,
    [CANDIDATE_TRACE_ENV.materializationReceiptDigest]: state.materializationReceipt.digest,
    [CANDIDATE_TRACE_ENV.traceRunId]: state.trace.runId,
  }
  if (
    !state.trace.runId.startsWith(
      `${state.executionId}:attempt-${state.executionPlan.value.material.runCell.attempt}:`,
    ) ||
    canonicalCandidateDigest(state.trace.tags) !== canonicalCandidateDigest(expectedTags) ||
    canonicalCandidateDigest(state.trace.env) !== canonicalCandidateDigest(expectedTraceEnvironment)
  ) {
    throw new Error('prepared trace identity no longer matches the signed execution')
  }
}

function assertPlanEvidence(
  evidence:
    | ProtectedCandidatePreparation['profilePlan']['value']
    | ProtectedCandidatePreparation['executionPlan']['value'],
  bytes: Uint8Array,
  label: string,
): void {
  const expected = canonicalCandidateBytes(evidence.material)
  if (
    sha256Bytes(expected) !== evidence.digest ||
    !Buffer.from(expected).equals(Buffer.from(bytes)) ||
    evidence.artifact.sha256 !== evidence.digest ||
    evidence.artifact.byteLength !== bytes.byteLength ||
    !('content' in evidence.artifact) ||
    !Buffer.from(evidence.artifact.content, 'base64').equals(Buffer.from(bytes))
  ) {
    throw new Error(`prepared ${label} no longer matches its canonical bytes`)
  }
}

function evidenceView<T extends { value: unknown; bytes: Uint8Array }>(evidence: T): T {
  const bytes = Uint8Array.from(evidence.bytes)
  return Object.freeze({
    ...evidence,
    get bytes(): Uint8Array {
      return Uint8Array.from(bytes)
    },
  })
}

function bytesView<T extends { bytes: Uint8Array }>(value: T, key: 'bytes'): T {
  const bytes = Uint8Array.from(value.bytes)
  return Object.freeze({
    ...value,
    get [key](): Uint8Array {
      return Uint8Array.from(bytes)
    },
  })
}

export function knowledgeView(
  knowledge: NonNullable<ProtectedCandidatePreparation['knowledge']>,
): NonNullable<ProtectedCandidatePreparation['knowledge']> {
  const retrievalConfig = knowledge.retrievalConfig
    ? Uint8Array.from(knowledge.retrievalConfig)
    : undefined
  return Object.freeze({
    candidate: knowledge.candidate,
    ...(knowledge.stateScope ? { stateScope: immutableCandidateValue(knowledge.stateScope) } : {}),
    snapshot: knowledge.snapshot,
    files: Object.freeze(knowledge.files.map((file) => profileFileView(file))),
    ...(retrievalConfig
      ? {
          get retrievalConfig(): Uint8Array {
            return Uint8Array.from(retrievalConfig)
          },
        }
      : {}),
  })
}
function workspaceInputView(
  snapshot: ProtectedCandidateRequest['inputs']['task']['snapshot'],
  sourceFiles: PreparedCandidateState['executorInputs']['taskFiles'],
): ProtectedCandidateRequest['inputs']['task'] {
  return Object.freeze({
    snapshot,
    files: Object.freeze(sourceFiles.map((file) => executorFileView(file))),
  })
}

function profileFileView(source: {
  path: string
  mode: number
  root?: 'agent'
  bytes: Uint8Array
}): ProtectedCandidateRequest['inputs']['profile']['files'][number] {
  const bytes = Uint8Array.from(source.bytes)
  return Object.freeze({
    path: source.path,
    mode: source.mode,
    ...(source.root === 'agent' ? { root: 'agent' as const } : {}),
    get bytes(): Uint8Array {
      return Uint8Array.from(bytes)
    },
  })
}

function executorFileView(
  source: PreparedCandidateState['executorInputs']['taskFiles'][number],
): AgentCandidateExecutorWorkspaceFile {
  const bytes = Uint8Array.from(source.bytes)
  return Object.freeze({
    path: source.path,
    mode: source.mode,
    get bytes(): Uint8Array {
      return Uint8Array.from(bytes)
    },
  })
}

function assertExecutorInputs(state: PreparedCandidateState): void {
  const material = state.executionPlan.value.material
  assertWorkspaceExecutorFiles(
    state.executorInputs.taskFiles,
    state.benchmarkTask.workspace.material,
  )
  if (material.candidateWorkspace) {
    if (!state.executorInputs.candidateFiles) {
      throw new Error('prepared candidate executor files are missing')
    }
    assertWorkspaceExecutorFiles(
      state.executorInputs.candidateFiles,
      material.candidateWorkspace.material,
    )
  } else if (state.executorInputs.candidateFiles) {
    throw new Error('disabled candidate has executor files')
  }

  const expectedFiles = state.profilePlan.value.material.files
  if (state.executorInputs.profileFiles.length !== expectedFiles.length) {
    throw new Error('prepared profile executor files do not match the signed profile plan')
  }
  for (let index = 0; index < expectedFiles.length; index++) {
    const expected = expectedFiles[index]
    const actual = state.executorInputs.profileFiles[index]
    if (
      !expected ||
      !actual ||
      actual.path !== expected.relPath ||
      (actual.root ?? 'workspace') !== (expected.root ?? 'workspace') ||
      actual.mode !== expected.mode ||
      sha256Bytes(actual.bytes) !== expected.contentSha256
    ) {
      throw new Error('prepared profile executor files do not match the signed profile plan')
    }
  }
}

function assertPreparedKnowledge(state: PreparedCandidateState): void {
  const expected = state.bundle.knowledge
  const actual = state.knowledge
  if (!expected || !actual) {
    if (expected || actual)
      throw new Error('prepared knowledge does not match the candidate bundle')
    return
  }
  if (
    canonicalCandidateDigest(actual.candidate) !== canonicalCandidateDigest(expected.candidate) ||
    canonicalCandidateDigest(actual.stateScope ?? null) !==
      canonicalCandidateDigest(expected.stateScope ?? null) ||
    canonicalCandidateDigest(actual.snapshot) !== canonicalCandidateDigest(expected.snapshot) ||
    state.executionPlan.value.material.knowledgeManifestDigest !== expected.snapshot.digest
  ) {
    throw new Error('prepared knowledge identity does not match the candidate bundle')
  }
  assertWorkspaceExecutorFiles(actual.files, expected.snapshot.material)
  if (!expected.retrievalConfig || !actual.retrievalConfig) {
    if (expected.retrievalConfig || actual.retrievalConfig) {
      throw new Error('prepared knowledge retrieval config does not match the candidate bundle')
    }
    return
  }
  if (
    actual.retrievalConfig.byteLength !== expected.retrievalConfig.byteLength ||
    sha256Bytes(actual.retrievalConfig) !== expected.retrievalConfig.sha256
  ) {
    throw new Error('prepared knowledge retrieval config does not match the candidate bundle')
  }
}

export function assertWorkspaceExecutorFiles(
  actualFiles: PreparedCandidateState['executorInputs']['taskFiles'],
  expected: AgentCandidateWorkspaceManifestMaterial,
): void {
  if (actualFiles.length !== expected.files.length) {
    throw new Error('prepared workspace executor files do not match the signed manifest')
  }
  for (let index = 0; index < expected.files.length; index++) {
    const actual = actualFiles[index]
    const planned = expected.files[index]
    if (
      !actual ||
      !planned ||
      actual.path !== planned.path ||
      actual.mode !== planned.mode ||
      actual.bytes.byteLength !== planned.byteLength ||
      sha256Bytes(actual.bytes) !== planned.sha256
    ) {
      throw new Error('prepared workspace executor files do not match the signed manifest')
    }
  }
}

function assertSignedBenchmarkInput(state: PreparedCandidateState): void {
  const plan = state.executionPlan.value.material
  const cell = plan.runCell
  const binding = cell.kind === 'agent-candidate-run-cell' ? cell : cell.admission
  const suite = state.benchmarkSuite
  const task = state.benchmarkTask
  const receipt = state.materializationReceipt.value
  const cellIndex = binding.taskIndex * suite.reps + binding.repetition
  if (
    canonicalCandidateDigest(omitTopLevelDigest(suite)) !== suite.digest ||
    canonicalCandidateDigest(omitTopLevelDigest(task)) !== task.digest ||
    canonicalCandidateDigest(omitTopLevelDigest(cell)) !== cell.digest ||
    binding.bundleDigest !== state.bundle.digest ||
    binding.suiteDigest !== suite.digest ||
    binding.taskDigest !== task.digest ||
    suite.taskDigests[binding.taskIndex] !== task.digest ||
    suite.seeds[cellIndex] !== binding.seed ||
    binding.repetition >= suite.reps ||
    cell.attempt < 1 ||
    cell.attempt > task.attempt.maxAttempts
  ) {
    throw new Error('prepared candidate no longer matches its signed experiment cell')
  }
  const suiteBytes = canonicalCandidateBytes(omitTopLevelDigest(suite))
  const taskBytes = canonicalCandidateBytes(omitTopLevelDigest(task))
  if (
    receipt.benchmark.suite.digest !== suite.digest ||
    receipt.benchmark.suite.material.sha256 !== sha256Bytes(suiteBytes) ||
    receipt.benchmark.suite.material.byteLength !== suiteBytes.byteLength ||
    receipt.benchmark.task.digest !== task.digest ||
    receipt.benchmark.task.material.sha256 !== sha256Bytes(taskBytes) ||
    receipt.benchmark.task.material.byteLength !== taskBytes.byteLength
  ) {
    throw new Error('materialization receipt no longer matches its signed benchmark input')
  }
}

function immutableExecutorFiles<
  T extends { path: string; mode: number; root?: 'agent'; bytes: Uint8Array },
>(files: ReadonlyArray<T>): ReadonlyArray<T> {
  return Object.freeze(
    files.map((file) => Object.freeze({ ...file, bytes: Uint8Array.from(file.bytes) }) as T),
  )
}

function transitionLifecycle(
  prepared: ProtectedCandidatePreparation,
  expected: ReadonlyArray<
    | 'prepared'
    | 'claiming'
    | 'claimed'
    | 'running'
    | 'settling'
    | 'disposing'
    | 'succeeded'
    | 'failed'
    | 'disposal-failed'
    | 'cleanup-failed'
    | 'disposed'
  >,
  next:
    | 'claiming'
    | 'claimed'
    | 'running'
    | 'settling'
    | 'disposing'
    | 'succeeded'
    | 'failed'
    | 'disposal-failed'
    | 'cleanup-failed'
    | 'disposed',
): void {
  const lifecycle = lifecycleByExecution.get(prepared)
  if (!lifecycle || !expected.includes(lifecycle.status)) {
    throw new Error(`prepared candidate execution is already ${lifecycle?.status ?? 'unknown'}`)
  }
  lifecycle.status = next
}

function assertProtectedEnvironment(
  state: PreparedCandidateState,
  modelEnvironment: Readonly<Record<string, string>>,
  memoryEnvironment: Readonly<Record<string, string>> | undefined,
): void {
  const seen = new Set([...Object.keys(state.launch.env), ...Object.keys(state.trace.env)])
  for (const [name, value] of [
    ...Object.entries(modelEnvironment),
    ...Object.entries(memoryEnvironment ?? {}),
  ]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== 'string' || value.length < 8) {
      throw new Error('protected model activation contains an invalid environment binding')
    }
    if (seen.has(name)) {
      throw new Error(`protected model activation collides with environment binding ${name}`)
    }
    seen.add(name)
  }
}
