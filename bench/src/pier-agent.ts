/** Pier transport for a runtime-prepared immutable candidate execution. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import type {
  AgentCandidateBenchmarkGraderPort,
  AgentCandidateExecutionClaimStore,
  AgentCandidateExecutionFormat,
  AgentCandidateExecutorFinalCapture,
  AgentCandidateExecutorRequest,
  AgentCandidateExecutorStopRequest,
  AgentCandidateExecutorPort,
  AgentCandidateOutputArtifactPort,
  AgentCandidateProtectedRunCapture,
  AgentCandidateRunFinalization,
  ExecutePreparedAgentCandidateOptions,
  PreparedAgentCandidateExecution,
} from '@tangle-network/agent-runtime/candidate-execution'

import {
  captureAgentCandidateTaskPatch,
  executePreparedAgentCandidate,
} from '@tangle-network/agent-runtime/candidate-execution'
import { canonicalJson, type TraceStore } from '@tangle-network/agent-eval'

const adapterImportPath = 'pier_agents.tangle_candidate:TangleCandidateAgent'
const sha256Pattern = /^sha256:[a-f0-9]{64}$/

interface StagePreparedPierCandidateOptions<
  Format extends AgentCandidateExecutionFormat = 'experiment',
> {
  readonly prepared: PreparedAgentCandidateExecution<Format>
  /** Evaluator-owned directory persisted with the Pier trial. */
  readonly directory: string
  /** Exact Pier package version pinned by the experiment contract. */
  readonly pierVersion: string
}

export interface StagedPierCandidateExecution {
  readonly executionId: string
  readonly directory: string
  readonly taskDirectory: string
  readonly candidateDirectory?: string
  readonly profileDirectory: string
  readonly planPath: string
  readonly receiptPath: string
  /** Evaluator-owned copy of the exact graph invocation when the controller supports it. */
  readonly graphInvocationPath?: string
  readonly agentArgs: readonly string[]
  /** Executor-only model and trace bindings; never present on the prepared object or disk. */
  readonly evaluatorEnv: Readonly<Record<string, string>>
  /** One prepared execution is exactly one Pier trial attempt. */
  readonly attemptArgs: readonly ['--n-attempts', '1', '--max-retries', '0']
}

export interface PierCandidateTerminationAcknowledgement {
  /** The Pier process has exited and has been reaped. */
  readonly processExited: true
  /** Every task container created for this one trial has been removed. */
  readonly containersRemoved: true
}

export interface PierCandidateTrialHandle {
  /** Non-secret durable identity shared with a fresh evaluator process. */
  readonly identity: PierCandidateTrialIdentity
  /** Resolves only after the Pier process exits and its task container is gone. */
  readonly result: Promise<PierCandidateTrialResult>
  /** Idempotently kill/reap Pier and remove its task container, then acknowledge their death. */
  readonly terminateAndWait: () => Promise<PierCandidateTerminationAcknowledgement>
}

export type PierCandidateTrialIdentity = Readonly<AgentCandidateExecutorStopRequest>

/**
 * Evaluator-owned lifecycle whose stop path works without the process-local
 * handle returned by `start`.
 */
export interface PierCandidateTrialController<
  Format extends AgentCandidateExecutionFormat = 'experiment',
> {
  /** This controller runs the sealed graph through the protected Pier trial. */
  readonly graphDispatch?: true
  /** This controller can launch the signed profile as a leaf of the sealed graph. */
  readonly graphLeafDispatch?: true
  start(
    staged: StagedPierCandidateExecution,
    context: {
      readonly request: AgentCandidateExecutorRequest<Format>
      readonly traceStore: TraceStore
      readonly signal: AbortSignal
      readonly deadlineAtMs: number
    },
  ): PierCandidateTrialHandle
  terminateAndWait(
    identity: PierCandidateTrialIdentity,
  ): Promise<PierCandidateTerminationAcknowledgement>
  /** Read immutable official bytes after termination; undefined proves no result was emitted. */
  captureResult(identity: PierCandidateTrialIdentity): Promise<PierCandidateTrialResult | undefined>
}

/** Evaluator-owned bytes captured from one completed official Pier trial. */
export interface PierCandidateTrialResult {
  /** Parsed value of the exact `result.json` bytes. */
  readonly value: unknown
  /** Exact official `result.json` bytes used as grader evidence. */
  readonly resultBytes: Uint8Array
  /** Exact `/logs/artifacts/model.patch` bytes emitted before official tests. */
  readonly taskPatch: Uint8Array
  /** Retained evaluator graph record. Agent metadata and stdout cannot supply this field. */
  readonly graphExecution?: AgentCandidateExecutorFinalCapture['graphExecution']
  /** The trusted coordinator reached a graph deliverable that may be independently graded. */
  readonly graphDelivered?: boolean
  /** Evaluator-side observation of the signed native graph leaf. */
  readonly nativeEvidence?: Uint8Array
}

export interface PierCandidateOfficialResult {
  readonly value: unknown
  readonly bytes: Uint8Array
}

type RuntimeGraderInput = Parameters<AgentCandidateBenchmarkGraderPort['run']>[0]
type RuntimeGraderResult = Awaited<ReturnType<AgentCandidateBenchmarkGraderPort['run']>>

/** Executes the exact admitted grader bytes against the official Pier result. */
export interface PierCandidateGraderPort {
  readonly name: string
  readonly version: string
  readonly artifact: AgentCandidateBenchmarkGraderPort['artifact']
  run(input: RuntimeGraderInput & {
    readonly officialResult: PierCandidateOfficialResult
  }): Promise<RuntimeGraderResult>
}

export interface ExecutePreparedPierCandidateOptions<
  Format extends AgentCandidateExecutionFormat = 'experiment',
> extends StagePreparedPierCandidateOptions<Format> {
  readonly traceStore: TraceStore
  /** Durable one-shot store shared by every process capable of running this benchmark. */
  readonly claimStore: AgentCandidateExecutionClaimStore
  readonly outputArtifacts: AgentCandidateOutputArtifactPort
  readonly grader: PierCandidateGraderPort
  /**
   * Starts exactly one Pier trial synchronously and persists its non-secret
   * process/container identity before returning.
   */
  readonly controller: PierCandidateTrialController<Format>
}

/** Recovery-only runtime executor for an expired attempt owned by another process. */
export function createPierCandidateRecoveryExecutor<Format extends AgentCandidateExecutionFormat>(
  controller: PierCandidateTrialController<Format>,
): AgentCandidateExecutorPort<Format> {
  return {
    execute: async () => {
      throw new Error('recovery-only Pier executor cannot start a candidate')
    },
    stop: async (request) => {
      assertTerminationAcknowledged(
        await controller.terminateAndWait({
          executionId: request.executionId,
          executionPlanDigest: request.executionPlanDigest,
        }),
      )
      return { stopped: true }
    },
    capture: async (request) => {
      const result = await controller.captureResult(request)
      if (!result) return {}
      return {
        evidence: Buffer.from(
          canonicalJson({
            schemaVersion: 1,
            kind: 'pier-candidate-recovery-capture',
            executionPlanDigest: request.executionPlanDigest,
            officialResult: Buffer.from(result.resultBytes).toString('base64'),
            taskPatch: Buffer.from(result.taskPatch).toString('base64'),
          }),
        ),
      }
    },
  }
}

interface PierResultLike {
  exception_info?: unknown
  agent_result?: unknown
}

function sha256(bytes: Uint8Array): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

function nonEmpty(value: string, label: string): string {
  if (!value || value.includes('\0')) throw new Error(`${label} must be non-empty without NUL`)
  return value
}

function absoluteHostPath(value: string, label: string): string {
  if (!isAbsolute(value)) throw new Error(`${label} must be an absolute host path`)
  return resolve(value)
}

function digest(value: string, label: string): string {
  if (!sha256Pattern.test(value)) throw new Error(`${label} is not a SHA-256 digest`)
  return value
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function parseExactJson(bytes: Uint8Array, label: string): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch (error) {
    throw new Error(`${label} bytes are not UTF-8 JSON`, { cause: error })
  }
}

function safeRelativePath(value: string, label: string): string {
  const parts = value.split('/')
  if (
    !value ||
    value.includes('\0') ||
    value.includes('\\') ||
    isAbsolute(value) ||
    parts.some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error(`${label} must be a canonical relative POSIX path`)
  }
  return value
}

async function assertRealDirectory(path: string, label: string): Promise<void> {
  const stats = await lstat(path)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory`)
  }
  // A symlinked PREFIX is the OS's own doing on macOS, where a temp root lives under /var, a
  // symlink to /private/var. The directory itself must still be real, which the lstat above
  // and this one both require.
  const resolvedStats = await lstat(await realpath(path))
  if (!resolvedStats.isDirectory() || resolvedStats.isSymbolicLink()) {
    throw new Error(`${label} must resolve to a real directory`)
  }
}

interface ExpectedExecutorFile {
  readonly path: string
  readonly mode: number
  readonly sha256: string
  readonly byteLength?: number
}

async function materializeExecutorFiles(
  root: string,
  files: AgentCandidateExecutorRequest['inputs']['profile']['files'],
  expected: readonly ExpectedExecutorFile[],
  label: string,
): Promise<void> {
  const expectedByPath = new Map(expected.map((file) => [file.path, file]))
  if (expectedByPath.size !== expected.length || files.length !== expected.length) {
    throw new Error(`${label} file set differs from signed evidence`)
  }

  await mkdir(root, { mode: 0o700 })
  await assertRealDirectory(root, label)
  for (const file of files) {
    const relative = safeRelativePath(file.path, `${label} file path`)
    const identity = expectedByPath.get(relative)
    if (!identity) throw new Error(`${label} contains unsigned file ${relative}`)
    if (
      file.mode !== identity.mode ||
      sha256(file.bytes) !== identity.sha256 ||
      (identity.byteLength !== undefined && file.bytes.byteLength !== identity.byteLength)
    ) {
      throw new Error(`${label} file ${relative} differs from signed evidence`)
    }

    const target = join(root, relative)
    const parent = dirname(target)
    if (parent !== root) await mkdir(parent, { recursive: true, mode: 0o700 })
    await writeFile(target, file.bytes, { flag: 'wx', mode: 0o600 })
    await chmod(target, file.mode)
    const stats = await lstat(target)
    if (
      !stats.isFile() ||
      stats.isSymbolicLink() ||
      stats.nlink !== 1 ||
      (stats.mode & 0o777) !== file.mode
    ) {
      throw new Error(`${label} file ${relative} is not a singly-linked regular file`)
    }
  }
}

function protectedEnvironment(
  prepared: PreparedAgentCandidateExecution<AgentCandidateExecutionFormat>,
  request: AgentCandidateExecutorRequest<AgentCandidateExecutionFormat>,
): Readonly<Record<string, string>> {
  const protectedEntries: Array<readonly [string, string]> = []
  for (const [name, value] of Object.entries(request.launch.env)) {
    const publicValue = prepared.launch.env[name]
    if (publicValue === undefined) {
      protectedEntries.push([name, value])
    } else if (publicValue !== value) {
      throw new Error(`executor request changed signed public environment ${name}`)
    }
  }
  for (const name of Object.keys(prepared.launch.env)) {
    if (!(name in request.launch.env)) {
      throw new Error(`executor request omitted signed public environment ${name}`)
    }
  }
  return Object.freeze(Object.fromEntries(protectedEntries))
}

async function stageKnowledge(
  directory: string,
  prepared: PreparedAgentCandidateExecution<AgentCandidateExecutionFormat>,
  request: AgentCandidateExecutorRequest<AgentCandidateExecutionFormat>,
): Promise<string[]> {
  const knowledge = request.knowledge
  const declared = prepared.bundle.knowledge
  if (!knowledge && !declared) return []
  if (!knowledge || !declared || knowledge.snapshot.digest !== declared.snapshot.digest)
    throw new Error('Pier knowledge input differs from the prepared bundle')

  const { digest: bundleDigest, ...material } = prepared.bundle
  const bundleBytes = Buffer.from(canonicalJson(material), 'utf8')
  if (sha256(bundleBytes) !== bundleDigest)
    throw new Error('Pier bundle bytes do not match their sealed digest')
  const bundlePath = join(directory, 'knowledge-bundle.json')
  const knowledgeDir = join(directory, 'knowledge')
  const files = knowledge.files.map((file) => ({ ...file, path: `files/${file.path}` }))
  const expected = declared.snapshot.material.files.map((file) => ({
    ...file,
    path: `files/${file.path}`,
  }))
  if (declared.retrievalConfig && knowledge.retrievalConfig) {
    files.push({ path: 'retrieval.json', mode: 0o644, bytes: knowledge.retrievalConfig })
    expected.push({
      path: 'retrieval.json',
      mode: 0o644,
      sha256: declared.retrievalConfig.sha256,
      byteLength: declared.retrievalConfig.byteLength,
    })
  } else if (declared.retrievalConfig || knowledge.retrievalConfig) {
    throw new Error('Pier retrieval configuration differs from the prepared bundle')
  }
  await materializeExecutorFiles(knowledgeDir, files, expected, 'knowledge executor input')
  // The evaluator-side adapter reads this to verify the snapshot and optional retrieval
  // configuration against the already signed bundle digest. It never enters the container.
  await writeFile(bundlePath, bundleBytes, { mode: 0o600, flag: 'wx' })
  await mkdir(join(knowledgeDir, 'files'), { mode: 0o700, recursive: true })
  return [
    '--agent-kwarg',
    `knowledge_bundle_path=${bundlePath}`,
    '--agent-kwarg',
    `knowledge_dir=${knowledgeDir}`,
  ]
}

/**
 * Persist the runtime's exact canonical bytes and return only Pier transport
 * arguments. No benchmark-specific plan or candidate-authored telemetry exists.
 */
/** @internal Package-private transport seam exercised by adapter tests. */
export async function stagePreparedPierCandidateExecution(
  options: StagePreparedPierCandidateOptions<AgentCandidateExecutionFormat>,
  request: AgentCandidateExecutorRequest<AgentCandidateExecutionFormat>,
  graphDispatch?: true,
): Promise<StagedPierCandidateExecution> {
  const { prepared } = options
  const graph = request.executionPlan.value.material.launch.graph
  if (graph && graphDispatch !== true) {
    throw new Error('this Pier process adapter cannot execute a sealed graph invocation')
  }
  nonEmpty(options.pierVersion, 'pierVersion')
  const directory = absoluteHostPath(options.directory, 'directory')
  await mkdir(directory, { mode: 0o700 })
  await assertRealDirectory(directory, 'directory')
  if (request.memory.mode !== 'disabled') {
    throw new Error('Pier transport does not yet implement protected isolated memory')
  }
  const taskDirectory = join(directory, 'task')
  const candidateDirectory = request.inputs.candidate ? join(directory, 'candidate') : undefined
  const profileDirectory = join(directory, 'profile')
  await materializeExecutorFiles(
    taskDirectory,
    request.inputs.task.files,
    request.inputs.task.snapshot.material.files,
    'task executor input',
  )
  if (request.inputs.candidate && candidateDirectory) {
    await materializeExecutorFiles(
      candidateDirectory,
      request.inputs.candidate.files,
      request.inputs.candidate.snapshot.material.files,
      'candidate executor input',
    )
  }
  await materializeExecutorFiles(
    profileDirectory,
    request.profileActivation.files.map((file) => ({
      path: file.path,
      mode: file.mode,
      bytes: Buffer.from(file.content, 'utf8'),
    })),
    request.profilePlan.value.material.files.map((file) => ({
      path: file.relPath,
      mode: file.mode,
      sha256: file.contentSha256,
    })),
    'profile executor input',
  )

  const planDigest = digest(request.executionPlan.value.digest, 'execution plan digest')
  if (sha256(request.executionPlan.bytes) !== planDigest) {
    throw new Error('prepared execution-plan bytes do not match their runtime digest')
  }
  assert.deepEqual(
    parseExactJson(request.executionPlan.bytes, 'execution plan'),
    request.executionPlan.value.material,
    'prepared execution-plan bytes differ from runtime material',
  )

  const receiptDigest = digest(
    request.materializationReceipt.digest,
    'materialization receipt digest',
  )
  if (sha256(request.materializationReceipt.bytes) !== receiptDigest) {
    throw new Error('prepared materialization-receipt bytes do not match their runtime digest')
  }
  const { digest: _receiptDigest, ...receiptMaterial } = request.materializationReceipt.value
  assert.deepEqual(
    parseExactJson(request.materializationReceipt.bytes, 'materialization receipt'),
    receiptMaterial,
    'prepared receipt bytes differ from runtime material',
  )

  const planPath = join(directory, 'execution-plan.json')
  const receiptPath = join(directory, 'materialization-receipt.json')
  const graphInvocationPath = graph
    ? await stageGraphInvocation(directory, graph.invocation, request.graphInvocation)
    : undefined
  await Promise.all([
    writeFile(planPath, request.executionPlan.bytes, { mode: 0o600, flag: 'wx' }),
    writeFile(receiptPath, request.materializationReceipt.bytes, { mode: 0o600, flag: 'wx' }),
  ])

  const agentArgs = [
    '--agent-import-path',
    adapterImportPath,
    '--model',
    nonEmpty(request.resolvedModel.requested, 'resolved requested model'),
    '--agent-kwarg',
    `plan_path=${planPath}`,
    '--agent-kwarg',
    `receipt_path=${receiptPath}`,
    '--agent-kwarg',
    `expected_receipt_digest=${receiptDigest}`,
    '--agent-kwarg',
    `trace_run_id=${nonEmpty(request.trace.runId, 'trace run id')}`,
    '--agent-kwarg',
    `task_dir=${taskDirectory}`,
    '--agent-kwarg',
    `profile_dir=${profileDirectory}`,
    '--agent-kwarg',
    `pier_version=${options.pierVersion}`,
  ]
  if (candidateDirectory !== undefined) {
    agentArgs.push('--agent-kwarg', `candidate_dir=${candidateDirectory}`)
  }
  agentArgs.push(...(await stageKnowledge(directory, prepared, request)))

  return {
    executionId: request.executionId,
    directory,
    taskDirectory,
    ...(candidateDirectory ? { candidateDirectory } : {}),
    profileDirectory,
    planPath,
    receiptPath,
    ...(graphInvocationPath ? { graphInvocationPath } : {}),
    agentArgs,
    evaluatorEnv: protectedEnvironment(prepared, request),
    attemptArgs: ['--n-attempts', '1', '--max-retries', '0'],
  }
}

async function stageGraphInvocation(
  directory: string,
  artifact: { sha256: string; byteLength: number },
  bytes: Uint8Array | undefined,
): Promise<string> {
  if (!bytes || bytes.byteLength !== artifact.byteLength || sha256(bytes) !== artifact.sha256) {
    throw new Error('Pier graph invocation bytes differ from the sealed plan')
  }
  const path = join(directory, 'graph-invocation.json')
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx' })
  return path
}

function exceptionType(value: unknown): string | undefined {
  const info = value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined
  for (const key of ['exception_type', 'type', 'name']) {
    if (typeof info?.[key] === 'string') return info[key]
  }
  return undefined
}

/** Read only identity and termination from Pier; usage always comes from agent-eval. */
/** @internal Package-private result parser exercised by adapter tests. */
export function protectedCaptureFromPierResult(
  request: AgentCandidateExecutorRequest<AgentCandidateExecutionFormat>,
  value: unknown,
): AgentCandidateProtectedRunCapture {
  const result = record(value, 'Pier trial result') as PierResultLike
  const agentResult = record(result.agent_result, 'Pier agent_result')
  const metadata = record(agentResult.metadata, 'Pier agent_result.metadata')
  const expected = {
    executionId: request.executionId,
    bundleDigest: request.materializationReceipt.value.bundleDigest,
    executionPlanDigest: request.executionPlan.value.digest,
    materializationReceiptDigest: request.materializationReceipt.digest,
  }
  for (const [name, identity] of Object.entries(expected)) {
    if (metadata[name] !== identity) {
      throw new Error(`Pier result ${name} does not match the prepared execution`)
    }
  }

  const reported = record(metadata.termination, 'Pier termination')
  const type = exceptionType(result.exception_info)
  if (type?.includes('AgentTimeout')) {
    return {
      executionId: request.executionId,
      termination: {
        kind: 'timeout',
        timeoutMs: request.hardLimits.timeoutMs,
      },
    }
  }
  if (type?.includes('Cancelled') || reported.kind === 'cancelled') {
    return { executionId: request.executionId, termination: { kind: 'cancelled' } }
  }
  if (reported.kind === 'exit' && Number.isInteger(reported.exitCode)) {
    return {
      executionId: request.executionId,
      termination: { kind: 'exit', exitCode: reported.exitCode as number },
    }
  }
  throw new Error(`Pier result has no recognized truthful termination${type ? ` (${type})` : ''}`)
}

function sealPierTrialResult(value: PierCandidateTrialResult): PierCandidateTrialResult {
  if (!(value.resultBytes instanceof Uint8Array) || !(value.taskPatch instanceof Uint8Array)) {
    throw new Error('Pier trial result must contain raw result and patch bytes')
  }
  const parsed = parseExactJson(value.resultBytes, 'Pier result.json')
  assert.deepEqual(parsed, value.value, 'Pier parsed result differs from result.json bytes')
  const resultBytes = Uint8Array.from(value.resultBytes)
  const taskPatch = Uint8Array.from(value.taskPatch)
  const graph = value.graphExecution
  if (graph && !(graph.record instanceof Uint8Array)) {
    throw new Error('Pier graph execution requires raw evaluator record bytes')
  }
  const graphExecution = graph && Object.freeze({ ...graph, record: Uint8Array.from(graph.record) })
  const nativeEvidence = value.nativeEvidence && Uint8Array.from(value.nativeEvidence)
  return Object.freeze({
    value: parsed,
    get resultBytes(): Uint8Array {
      return Uint8Array.from(resultBytes)
    },
    get taskPatch(): Uint8Array {
      return Uint8Array.from(taskPatch)
    },
    ...(graphExecution ? { graphExecution } : {}),
    ...(value.graphDelivered === undefined ? {} : { graphDelivered: value.graphDelivered }),
    ...(nativeEvidence ? { nativeEvidence } : {}),
  })
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  return new Error(`Pier candidate execution aborted${reason ? `: ${String(reason)}` : ''}`)
}

function assertTerminationAcknowledged(
  acknowledgement: PierCandidateTerminationAcknowledgement,
): void {
  if (acknowledgement.processExited !== true || acknowledgement.containersRemoved !== true) {
    throw new Error('Pier termination did not acknowledge process and container death')
  }
}

/** @internal Package-private cancellation seam exercised by adapter tests. */
export async function awaitAbortableTrial<T>(
  trial: Omit<PierCandidateTrialHandle, 'result'> & { readonly result: Promise<T> },
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    assertTerminationAcknowledged(await trial.terminateAndWait())
    throw abortReason(signal)
  }

  return await new Promise<T>((resolveResult, reject) => {
    let settled = false
    let aborting = false
    const settle = (callback: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = (): void => {
      aborting = true
      void trial.terminateAndWait().then(
        (acknowledgement) => {
          try {
            assertTerminationAcknowledged(acknowledgement)
            settle(() => reject(abortReason(signal)))
          } catch (error) {
            settle(() => reject(error))
          }
        },
        (error) => settle(() => reject(new Error('Pier termination failed', { cause: error }))),
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    trial.result.then(
      (result) => {
        if (!aborting && !signal.aborted) settle(() => resolveResult(result))
      },
      (error) => {
        if (!aborting && !signal.aborted) settle(() => reject(error))
      },
    )
  })
}

/** Bind Pier and its separate verifier to Runtime's prepared experiment cell. */
export function createPierCandidateExecutionOptions<Format extends AgentCandidateExecutionFormat>(
  options: ExecutePreparedPierCandidateOptions<Format>,
): ExecutePreparedAgentCandidateOptions<Format> {
  const trials = new Map<
    string,
    { readonly handle: PierCandidateTrialHandle; result?: PierCandidateTrialResult }
  >()
  const officialResults = new Map<string, PierCandidateTrialResult>()
  const trialIdentity = (executionId: string, executionPlanDigest: string): string =>
    JSON.stringify([executionId, executionPlanDigest])
  const executor: AgentCandidateExecutorPort<Format> = {
    ...(options.controller.graphDispatch ? { graphDispatch: true } : {}),
    execute: async (request, context) => {
      context.signal.throwIfAborted()
      if (
        request.executionId !== options.prepared.executionId ||
        request.materializationReceipt.digest !== options.prepared.materializationReceipt.digest
      ) {
        throw new Error('Pier executor received a different prepared candidate')
      }
      const staged = await stagePreparedPierCandidateExecution(
        options,
        request,
        options.controller.graphDispatch,
      )
      context.signal.throwIfAborted()
      const identity = trialIdentity(request.executionId, request.executionPlan.value.digest)
      if (trials.has(identity)) throw new Error('Pier trial identity is already active')
      const startedAt = Date.now()
      const trial = options.controller.start(staged, {
        request,
        traceStore: context.traceStore,
        signal: context.signal,
        deadlineAtMs: context.deadlineAtMs,
      })
      if (
        trial.identity.executionId !== request.executionId ||
        trial.identity.executionPlanDigest !== request.executionPlan.value.digest
      ) {
        assertTerminationAcknowledged(await trial.terminateAndWait())
        throw new Error('Pier controller returned a different durable trial identity')
      }
      const active = { handle: trial } as {
        readonly handle: PierCandidateTrialHandle
        result?: PierCandidateTrialResult
      }
      trials.set(identity, active)
      const result = sealPierTrialResult(await awaitAbortableTrial(trial, context.signal))
      const endedAt = Math.max(startedAt, Date.now())
      active.result = result
      officialResults.set(request.executionId, result)
      const capture = protectedCaptureFromPierResult(request, result.value)
      // Custom controllers may already retain a terminal trace. The standard task controller
      // supplies official results; the execution boundary records its observed trial interval.
      if (!(await context.traceStore.getRun(request.trace.runId))) {
        await context.traceStore.appendRun({
          runId: request.trace.runId,
          scenarioId: request.benchmark.task.scenario.id,
          startedAt,
          endedAt,
          status:
            capture.termination.kind === 'exit' && capture.termination.exitCode === 0
              ? 'completed'
              : 'failed',
          tags: request.trace.tags,
        })
      }
      return capture
    },
    stop: async (request) => {
      assertTerminationAcknowledged(
        await options.controller.terminateAndWait({
          executionId: request.executionId,
          executionPlanDigest: request.executionPlanDigest,
        }),
      )
      return { stopped: true }
    },
    capture: async (request, context) => {
      const identity = trialIdentity(request.executionId, request.executionPlanDigest)
      const active = trials.get(identity)
      let result = active?.result
      if (!result && active) {
        try {
          result = sealPierTrialResult(await active.handle.result)
        } catch {
          result = undefined
        }
      }
      if (!result) {
        const recovered = await options.controller.captureResult(request)
        result = recovered ? sealPierTrialResult(recovered) : undefined
      }
      if (!result) return {}
      if (result.graphExecution && result.graphDelivered === false) {
        trials.delete(identity)
        officialResults.delete(request.executionId)
        return { graphExecution: result.graphExecution, ...(result.nativeEvidence ? { evidence: result.nativeEvidence } : {}) }
      }
      officialResults.set(request.executionId, result)
      const task = options.prepared.benchmark.task
      const outcome = task.outcome
      if (outcome.kind !== 'workspace') {
        throw new Error('Pier candidate execution requires a workspace task outcome')
      }
      const repository = task.repository
      if (!repository) throw new Error('Pier workspace task is missing repository identity')
      const taskOutcome = await captureAgentCandidateTaskPatch({
        repositoryRoot: options.prepared.roots.staging.taskRoot,
        baseCommit: repository.baseCommit,
        baseTree: repository.baseTree,
        patch: result.taskPatch,
        signal: context.signal,
      })
      trials.delete(identity)
      return {
        taskOutcome,
        ...(result.graphExecution ? { graphExecution: result.graphExecution } : {}),
        ...(result.nativeEvidence ? { evidence: result.nativeEvidence } : {}),
      }
    },
  }
  const grader: AgentCandidateBenchmarkGraderPort = {
    name: options.grader.name,
    version: options.grader.version,
    artifact: options.grader.artifact,
    run: async (input) => {
      const official = officialResults.get(input.executionId)
      if (!official) throw new Error('Pier official result is missing for executable grading')
      try {
        return await options.grader.run({
          ...input,
          officialResult: {
            value: parseExactJson(official.resultBytes, 'Pier result.json'),
            bytes: Uint8Array.from(official.resultBytes),
          },
        })
      } finally {
        officialResults.delete(input.executionId)
      }
    },
  }
  return {
    executor,
    grader,
    outputArtifacts: options.outputArtifacts,
    traceStore: options.traceStore,
    claimStore: options.claimStore,
  }
}

/** Execute and finalize through the runtime's only gradable candidate path. */
export async function executePreparedPierCandidate<Format extends AgentCandidateExecutionFormat>(
  options: ExecutePreparedPierCandidateOptions<Format>,
): Promise<AgentCandidateRunFinalization> {
  return await executePreparedAgentCandidate(
    options.prepared,
    createPierCandidateExecutionOptions(options),
  )
}
