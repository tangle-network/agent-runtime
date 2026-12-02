import { CostLedger, type CostLedgerHandle } from '@tangle-network/agent-eval'
import { assertProposalFindings, type ProposalFinding } from '@tangle-network/agent-eval/analyst'
import { campaignScenarioIdentity } from '@tangle-network/agent-eval/campaign'
import {
  type CandidateExperimentExecutionInput,
  type CompareCandidateExperimentOptions,
  measuredComparisonFromAgentProfileImprovementExperiment,
  measuredComparisonFromCandidateExperiment,
  runCandidateExperiment,
  type Scenario,
  sealCandidateExperiment,
  verifyAgentProfileImprovementExperimentComparison,
  verifyCandidateExperiment,
  verifyCandidateExperimentComparison,
} from '@tangle-network/agent-eval/contract'
import type {
  AgentCandidateBenchmarkCellRef,
  AgentCandidateBenchmarkSuite,
  AgentCandidateBenchmarkTask,
  AgentCandidateBundle,
  AgentCandidateExperiment,
  AgentCandidateExperimentMaterial,
  AgentCandidateExperimentMeasurement,
  AgentCandidateLineage,
  AgentCandidateMaterializationReceipt,
  AgentCandidateRunCell,
  AgentCandidateSearchMaterializationReceipt,
  AgentImprovementMeasuredComparison,
  AgentImprovementProposal,
  AgentProfile,
  AgentProfileImprovementSuiteInputs,
  CandidateExecutionEvidence,
  Sha256Digest,
} from '@tangle-network/agent-interface'
import {
  agentCandidateMaterializationReceiptSchema,
  agentCandidateRunReceiptSchema,
  agentImprovementSourceSchema,
  candidateExecutionEvidenceSchema,
  numbersApproximatelyEqual,
} from '@tangle-network/agent-interface'
import { runAnalystLoop } from '../analyst-loop'
import type { RunAnalystLoopOpts, RunAnalystLoopResult } from '../analyst-loop/types'
import {
  canonicalCandidateBytes,
  canonicalCandidateDigest,
  canonicalCandidateDocument,
  immutableCandidateValue,
  omitTopLevelDigest,
  verifyCanonicalCandidateDocument,
} from '../candidate-execution/digest'
import {
  type CandidateExecutionPlacement,
  executePlacedCandidate,
} from '../candidate-execution/execute'
import {
  type PrepareAgentCandidateExecutionOptions,
  prepareAgentCandidateExecution,
} from '../candidate-execution/prepare'
import {
  assertCandidateProfileBinding,
  createAgentCandidateProfileActivation,
  materializeAgentCandidateProfilePlan,
  parseAgentCandidateProfileActivation,
  parseExactAgentProfile,
} from '../candidate-execution/profile'
import type {
  AgentCandidateExecutionPorts,
  AgentCandidateRunFinalization,
  AgentCandidateTaskExecution,
} from '../candidate-execution/types'
import {
  verifiedResourceTextByDigest,
  verifyAgentCandidateBundle,
} from '../candidate-execution/verify'
import { assertProfileTrainingIsHeldOut } from '../improvement/candidate-validation'
import { rethrowAfterCleanup } from '../improvement/cleanup'
import {
  type ImproveMethodResult,
  type ImproveOptions,
  type ImproveResult,
  type ImproveSearchResult,
  improve,
} from '../improvement/improve'
import { methodQualityPasses } from '../improvement/method-execution'
import { createAgentImprovementProposal } from './activation'
import { assertReleaseScenariosAreFresh } from './improvement-experiment-lineage'
import { isAgentProfileMeasuredSurface } from './improvement-surfaces'
import {
  assertNoCallerOptimizationReceipt,
  attachOptimizationActivationReceipt,
  createOptimizationActivationReceipt,
} from './optimization-receipt'
import {
  completeImprovementSearchAccounting,
  createProfileImprovementCostLedger,
  type ImprovementSearchAccounting,
  measureProfileImprovementCandidate,
  type ProposeAgentProfileImprovementHeldResult,
  type ProposeAgentProfileImprovementIncompleteResult,
  type ProposeAgentProfileImprovementOptions,
  type ProposeAgentProfileImprovementResult,
  profileImprovementHold,
  profileImprovementMetadata,
  profileImprovementModelBinding,
  profilePolicyWithBudget,
  profileStateDigest,
  profileTaskScenarioIdentity,
  type RecordAgentProfileImprovementOptions,
  type RecordedAgentProfileImprovementResult,
  type RecordOnlyAgentProfileImprovementOptions,
  sealProfileImprovementBenchmark,
} from './profile-improvement-experiment'

export interface AgentCandidateExperimentCellPlacement {
  executionId: string
  attempt?: number
  executionRoots: AgentCandidateTaskExecution['executionRoots']
  stagingRoots: AgentCandidateTaskExecution['stagingRoots']
  ports: AgentCandidateExecutionPorts
  preparation?: PrepareAgentCandidateExecutionOptions
  /** A transport may bind its ports to the verified preparation for this cell. */
  execution: CandidateExecutionPlacement<'experiment'>
}

export interface RunAgentCandidateExperimentOptions
  extends Omit<
    CompareCandidateExperimentOptions,
    'experiment' | 'measurements' | 'measurement' | 'preparation'
  > {
  experiment: AgentCandidateExperiment
  placeCell: (
    input: CandidateExperimentExecutionInput,
  ) => AgentCandidateExperimentCellPlacement | Promise<AgentCandidateExperimentCellPlacement>
  maxConcurrency?: number
  /** Work before this call. Omit when this function is only measuring a sealed experiment. */
  preparation?: CompareCandidateExperimentOptions['preparation']
  /** Shared account when preparation and held-out work have one customer budget. */
  costLedger?: CostLedgerHandle
  signal?: AbortSignal
}

export interface RunAgentCandidateExperimentResult {
  experiment: AgentCandidateExperiment
  measurements: AgentCandidateExperimentMeasurement[]
  evaluation: AgentImprovementMeasuredComparison
}

export interface ExecuteAgentCandidateExperimentCellOptions
  extends CandidateExperimentExecutionInput,
    AgentCandidateExperimentCellPlacement {}

export interface VerifyCandidateExecutionEvidenceOptions {
  experiment: AgentCandidateExperiment
  arm: 'baseline' | 'candidate'
  benchmarkCell: AgentCandidateBenchmarkCellRef
  seed: number
  attempt?: number
  resolvedResources?: ReadonlyMap<Sha256Digest, string>
}

/** A failed baseline or candidate cell with its complete Runtime failure result. */
class AgentCandidateExperimentCellExecutionError extends Error {
  readonly finalization: Extract<AgentCandidateRunFinalization, { succeeded: false }>

  constructor(finalization: Extract<AgentCandidateRunFinalization, { succeeded: false }>) {
    super(`candidate experiment cell failed: ${finalization.reason}`)
    this.name = 'AgentCandidateExperimentCellExecutionError'
    this.finalization = finalization
  }
}

type CreateAgentImprovementMeasuredComparisonOptions = CompareCandidateExperimentOptions

export type AgentImprovementAnalysisOptions = Omit<
  RunAnalystLoopOpts,
  | 'runId'
  | 'inputs'
  | 'improvementProposalSource'
  | 'knowledgeProposalSource'
  | 'onEvent'
  | 'log'
  | 'costLedger'
  | 'costPhase'
  | 'signal'
> & {
  inputs: Omit<RunAnalystLoopOpts['inputs'], 'judgeInput'> & { judgeInput?: never }
}

type WithProposalFindings<T> = T extends unknown
  ? Omit<T, 'findings'> & { findings?: readonly ProposalFinding[] }
  : never

export interface ProposeAgentImprovementOptions<TScenario extends Scenario, TArtifact> {
  runId: string
  profile: AgentProfile
  analysis: AgentImprovementAnalysisOptions
  improvement: WithProposalFindings<ImproveOptions<TScenario, TArtifact>>
  buildExperiment: (input: {
    analysis: RunAnalystLoopResult
    improvement: ImproveResult<TScenario, TArtifact>
  }) => AgentImprovementExperimentMaterial | Promise<AgentImprovementExperimentMaterial>
  placeCell: RunAgentCandidateExperimentOptions['placeCell']
  maxConcurrency?: number
  signal?: AbortSignal
  candidate?: AgentImprovementMeasuredComparison['candidate']
  metadata?: AgentImprovementMeasuredComparison['metadata']
  now?: () => Date
}

/** Product-supplied experiment material. Runtime supplies optimizer ancestry and the final digest. */
export type AgentImprovementExperimentMaterial = Omit<
  AgentCandidateExperimentMaterial,
  'candidateLineage'
>

export interface ProposeAgentImprovementResult<TScenario extends Scenario, TArtifact> {
  analysis: RunAnalystLoopResult
  improvement: ImproveResult<TScenario, TArtifact>
  experiment: AgentCandidateExperiment
  measurements: AgentCandidateExperimentMeasurement[]
  proposal: AgentImprovementProposal
}

function sealAgentImprovementExperiment<TScenario extends Scenario, TArtifact>(
  material: AgentImprovementExperimentMaterial,
  improvement: ImproveResult<TScenario, TArtifact>,
): AgentCandidateExperiment {
  assertRuntimeOwnedExperimentFieldsAbsent(material)
  // Bundle ancestry names the frozen proposal baseline; the optimizer run identifies its full search history.
  const candidateLineage: AgentCandidateLineage = {
    source: 'optimizer',
    parentDigests: [material.baseline.digest],
    runIds: [improvement.lineage.runId],
    developmentSplitDigest: improvement.lineage.developmentSplitDigest,
  }
  const experiment = sealCandidateExperiment({ ...material, candidateLineage })
  assertCandidateReleaseWorkIsFresh(experiment, improvement)
  return experiment
}

function assertRuntimeOwnedExperimentFieldsAbsent(
  material: AgentImprovementExperimentMaterial,
): void {
  if (material === null || typeof material !== 'object' || Array.isArray(material)) {
    throw new Error('agent improvement experiment material must be an object')
  }
  const supplied = ['candidateLineage', 'digest'].filter((field) => Object.hasOwn(material, field))
  if (supplied.length > 0) {
    throw new Error(
      `agent improvement experiment material must not supply Runtime-owned fields: ${supplied.join(', ')}`,
    )
  }
}

/** Execute both arms of one immutable experiment and derive its paired result. */
export async function runAgentCandidateExperiment(
  options: RunAgentCandidateExperimentOptions,
): Promise<RunAgentCandidateExperimentResult> {
  const experiment = verifyCandidateExperiment(options.experiment)
  const preparation = options.preparation ?? {
    wallDurationMs: 0,
    cost: { usd: 0, provenance: 'observed' as const },
  }
  const costLedger =
    options.costLedger ??
    (experiment.policy.budgetUsd === undefined
      ? undefined
      : new CostLedger({ costCeilingUsd: experiment.policy.budgetUsd }))
  const run = await runCandidateExperiment({
    experiment,
    ...(options.maxConcurrency === undefined ? {} : { maxConcurrency: options.maxConcurrency }),
    ...(costLedger ? { costLedger } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    execute: async (input) => {
      const placement = await options.placeCell(input)
      return await executeAgentCandidateExperimentCell({ ...input, ...placement })
    },
  })
  const evaluation = createAgentImprovementMeasuredComparison({
    experiment,
    measurements: run.measurements,
    preparation,
    measurement: run.measurement,
    runId: options.runId,
    ...(options.candidate ? { candidate: options.candidate } : {}),
    ...(options.generationsExplored === undefined
      ? {}
      : { generationsExplored: options.generationsExplored }),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  })
  return { experiment, measurements: run.measurements, evaluation }
}

/** Execute one exact arm, task, repetition, seed, and attempt through Runtime. */
export async function executeAgentCandidateExperimentCell(
  options: ExecuteAgentCandidateExperimentCellOptions,
): Promise<CandidateExecutionEvidence> {
  const experiment = verifyCandidateExperiment(options.experiment)
  const bundle = experiment[options.arm]
  assertExactExperimentInput(options, experiment, bundle)
  const attempt = options.attempt ?? 1
  if (attempt > options.task.attempt.maxAttempts) {
    throw new Error('candidate experiment attempt exceeds the signed task policy')
  }
  const runCell = canonicalCandidateDocument<AgentCandidateRunCell>({
    kind: 'agent-candidate-run-cell',
    experimentDigest: experiment.digest,
    arm: options.arm,
    bundleDigest: bundle.digest,
    suiteDigest: options.benchmarkCell.suiteDigest,
    taskDigest: options.task.digest,
    taskIndex: options.benchmarkCell.taskIndex,
    repetition: options.benchmarkCell.repetition,
    seed: options.seed,
    attempt,
  }).value
  const verified = await verifyAgentCandidateBundle(bundle, options.ports)
  const prepared = await prepareAgentCandidateExecution(
    verified,
    {
      executionId: options.executionId,
      runCell,
      benchmarkSuite: experiment.benchmark.suite,
      task: options.task,
      executionRoots: options.executionRoots,
      stagingRoots: options.stagingRoots,
    },
    options.ports,
    options.preparation,
  )
  const finalization = await executePlacedCandidate(prepared, options.execution, options.signal)
  if (!finalization.succeeded) {
    throw new AgentCandidateExperimentCellExecutionError(finalization)
  }
  const evidence = canonicalCandidateDocument<CandidateExecutionEvidence>({
    kind: 'agent-candidate-execution-evidence',
    materializationReceipt: prepared.materializationReceipt.value,
    receipt: finalization.receipt.value,
  }).value
  return verifyCandidateExecutionEvidence(evidence, {
    experiment,
    arm: options.arm,
    benchmarkCell: options.benchmarkCell,
    seed: options.seed,
    attempt,
    resolvedResources: verifiedResourceTextByDigest(verified),
  })
}

/** Delegate all statistics and promotion checks to agent-eval's receipt-based comparison. */
function createAgentImprovementMeasuredComparison(
  options: CreateAgentImprovementMeasuredComparisonOptions,
): AgentImprovementMeasuredComparison {
  return verifyCandidateExperimentComparison(measuredComparisonFromCandidateExperiment(options))
}

const profileAnalysisCostPhase = 'profile-improvement-analysis'

async function analyzeAgentImprovement(
  runId: string,
  options: AgentImprovementAnalysisOptions,
  costLedger?: CostLedgerHandle,
  signal?: AbortSignal,
): Promise<{ analysis: RunAnalystLoopResult; findings: ProposalFinding[] }> {
  assertMeasuredAnalysisOptions(options)
  const analysis = await runAnalystLoop({
    ...options,
    runId,
    // The library proposal entrypoint must not write diagnostics into a caller's JSON stdout.
    // Caller-supplied analysis callbacks remain prohibited by measured admission.
    log: () => {},
    ...(costLedger ? { costLedger, costPhase: profileAnalysisCostPhase } : {}),
    ...(signal ? { signal } : {}),
  })
  if (costLedger) assertAnalysisCostRecorded(analysis, costLedger)
  const judgeDerived = analysis.analystResult.findings.filter(
    (finding) => finding.derived_from_judge === true,
  )
  if (judgeDerived.length > 0) {
    throw new Error(
      `agent improvement analysis must not produce judge-derived findings: [${judgeDerived
        .map((finding) => finding.finding_id)
        .join(', ')}]`,
    )
  }
  const findings = assertProposalFindings(
    analysis.analystResult.findings.map((finding) => ({
      ...finding,
      proposal_origin: 'production' as const,
    })),
    'agent improvement findings',
  )
  return { analysis, findings: [...findings] }
}

function assertMeasuredAnalysisOptions(options: AgentImprovementAnalysisOptions): void {
  const rawOptions = options as RunAnalystLoopOpts
  if (
    rawOptions.knowledgeProposalSource !== undefined ||
    rawOptions.improvementProposalSource !== undefined
  ) {
    throw new Error('measured agent improvement analysis must not run proposal sources')
  }
  if (rawOptions.onEvent !== undefined || rawOptions.log !== undefined) {
    throw new Error('measured agent improvement analysis must not run callbacks')
  }
  if (rawOptions.inputs.judgeInput !== undefined) {
    throw new Error('measured agent improvement analysis must not receive judge input')
  }
}

function completeAnalysisAccounting(analysis: RunAnalystLoopResult): ImprovementSearchAccounting {
  const analysisCost = analysis.analystResult.total_cost_provenance
  if (!analysisCost || analysisCost.kind === 'uncaptured') {
    throw new Error('agent improvement analysis cost is uncaptured')
  }
  if (
    !Number.isFinite(analysis.analystResult.total_cost_usd) ||
    analysis.analystResult.total_cost_usd < 0
  ) {
    throw new Error('agent improvement analysis cost must be finite and non-negative')
  }
  if (analysisCost.usd !== analysis.analystResult.total_cost_usd) {
    throw new Error('agent improvement analysis cost does not match its provenance')
  }
  if (!Number.isFinite(analysis.durationMs) || analysis.durationMs < 0) {
    throw new Error('agent improvement analysis duration must be finite and non-negative')
  }
  return {
    costUsd: analysis.analystResult.total_cost_usd,
    durationMs: analysis.durationMs,
  }
}

function assertAnalysisCostRecorded(
  analysis: RunAnalystLoopResult,
  costLedger: CostLedgerHandle,
): void {
  const reported = completeAnalysisAccounting(analysis)
  const summary = costLedger.summary({ phase: profileAnalysisCostPhase })
  if (!summary.accountingComplete || summary.costProvenance.kind === 'uncaptured') {
    throw new Error('agent improvement analysis cost is incomplete in the shared account')
  }
  const analysisCost = analysis.analystResult.total_cost_provenance
  if (!analysisCost || analysisCost.kind === 'uncaptured') {
    throw new Error('agent improvement analysis cost is uncaptured')
  }
  if (
    !numbersApproximatelyEqual(summary.totalCostUsd, reported.costUsd) ||
    summary.costProvenance.kind !== analysisCost.kind
  ) {
    throw new Error('agent improvement analysis cost does not match the shared account')
  }
}

function assertReleaseSplitIsFresh<TScenario extends Scenario, TArtifact>(
  heldOutSplitDigest: Sha256Digest,
  improvement: ImproveResult<TScenario, TArtifact>,
): void {
  const consumedSplits = [improvement.lineage.developmentSplitDigest]
  if (improvement.mode !== 'code') {
    const finalTestSplitDigest = improvement.lineage.finalTestSplitDigest
    if (!finalTestSplitDigest) {
      throw new Error('profile improvement does not retain its final-test split digest')
    }
    consumedSplits.push(finalTestSplitDigest)
  }
  if (consumedSplits.includes(heldOutSplitDigest)) {
    throw new Error('release benchmark reuses an optimizer development or final-test split')
  }
}

function assertCandidateReleaseWorkIsFresh<TScenario extends Scenario, TArtifact>(
  experiment: AgentCandidateExperiment,
  improvement: ImproveResult<TScenario, TArtifact>,
): void {
  for (const splitDigest of new Set(
    experiment.benchmark.tasks.map((task) => task.benchmark.splitDigest),
  )) {
    assertReleaseSplitIsFresh(splitDigest, improvement)
  }
  if (improvement.mode === 'code') return
  assertReleaseScenariosAreFresh(
    improvement.lineage.scenarioPartitions,
    experiment.benchmark.tasks.map((task) => task.scenario),
  )
}

function assertProfileReleaseWorkIsFresh(
  benchmark: AgentProfileImprovementSuiteInputs,
  improvement: ImproveMethodResult | ImproveSearchResult,
): void {
  assertReleaseSplitIsFresh(benchmark.suite.splitDigest, improvement)
  assertReleaseScenariosAreFresh(
    improvement.lineage.scenarioPartitions,
    benchmark.tasks.map(profileTaskScenarioIdentity),
  )
}

/** Search one profile, then independently measure its exact states before proposing. */
export function proposeAgentProfileImprovement<TScenario extends Scenario, TArtifact>(
  options: RecordAgentProfileImprovementOptions<TScenario, TArtifact>,
): Promise<
  | ProposeAgentProfileImprovementResult
  | ProposeAgentProfileImprovementIncompleteResult
  | ProposeAgentProfileImprovementHeldResult
>
export function proposeAgentProfileImprovement<TScenario extends Scenario, TArtifact>(
  options: ProposeAgentProfileImprovementOptions<TScenario, TArtifact>,
): Promise<ProposeAgentProfileImprovementResult>
export function proposeAgentProfileImprovement<TScenario extends Scenario, TArtifact>(
  options:
    | ProposeAgentProfileImprovementOptions<TScenario, TArtifact>
    | RecordAgentProfileImprovementOptions<TScenario, TArtifact>,
): Promise<ProfileProposalResult> {
  return runProfileImprovementCycle(options)
}

/** Record paired profile evidence using a verified zero-charge route. */
export async function recordAgentProfileAssessment<TScenario extends Scenario, TArtifact>(
  options: RecordOnlyAgentProfileImprovementOptions<TScenario, TArtifact>,
): Promise<RecordedAgentProfileImprovementResult | ProposeAgentProfileImprovementHeldResult> {
  if (typeof options.recordOnlyAdmission !== 'function') {
    throw new Error('record-only profile assessment requires host funding admission')
  }
  return runProfileImprovementCycle(options, options.recordOnlyAdmission)
}

type ProfileProposalResult =
  | ProposeAgentProfileImprovementResult
  | ProposeAgentProfileImprovementIncompleteResult
  | ProposeAgentProfileImprovementHeldResult

function runProfileImprovementCycle<TScenario extends Scenario, TArtifact>(
  options: RecordOnlyAgentProfileImprovementOptions<TScenario, TArtifact>,
  admission: RecordOnlyAgentProfileImprovementOptions<TScenario, TArtifact>['recordOnlyAdmission'],
): Promise<RecordedAgentProfileImprovementResult | ProposeAgentProfileImprovementHeldResult>
function runProfileImprovementCycle<TScenario extends Scenario, TArtifact>(
  options:
    | ProposeAgentProfileImprovementOptions<TScenario, TArtifact>
    | RecordAgentProfileImprovementOptions<TScenario, TArtifact>,
): Promise<ProfileProposalResult>
async function runProfileImprovementCycle<TScenario extends Scenario, TArtifact>(
  options:
    | ProposeAgentProfileImprovementOptions<TScenario, TArtifact>
    | RecordAgentProfileImprovementOptions<TScenario, TArtifact>,
  admission?: RecordOnlyAgentProfileImprovementOptions<TScenario, TArtifact>['recordOnlyAdmission'],
): Promise<ProfileProposalResult | RecordedAgentProfileImprovementResult> {
  const recordOnly = admission !== undefined
  if (
    recordOnly &&
    (options.allowIncomplete !== true ||
      options.budgetUsd !== 0 ||
      (options.benchmark.policy.budgetUsd !== undefined &&
        options.benchmark.policy.budgetUsd !== 0) ||
      options.benchmark.tasks.some((task) => task.limits.maxCostUsd !== 0))
  ) {
    throw new Error('record-only profile assessment requires a zero budget and zero task cost caps')
  }
  const resolveModelBinding = profileImprovementModelBinding(options.modelBinding)
  const source = agentImprovementSourceSchema.parse(options.source)
  const surface = options.improvement.surface ?? 'prompt'
  if (!isAgentProfileMeasuredSurface(surface)) {
    throw new Error(
      'measured profile improvement supports profile surfaces or a complete agent profile; use the sealed-candidate path for this surface',
    )
  }
  assertMeasuredAnalysisOptions(options.analysis)
  const inputFindings = assertProposalFindings(
    options.improvement.findings ?? [],
    'profile improvement input findings',
  )
  const costLedger = options.costLedger ?? createProfileImprovementCostLedger(options.budgetUsd)
  if (costLedger.costCeilingUsd !== options.budgetUsd) {
    throw new Error('profile improvement cost ledger ceiling must equal the run budgetUsd')
  }
  const preparationStartedAt = performance.now()
  const profile = parseExactAgentProfile(options.profile, 'profile improvement source')
  const baselineStateDigest = profileStateDigest(
    options.stateDigest,
    source.sourceIdentity,
    profile,
  )
  if (baselineStateDigest !== source.sourceDigest) {
    throw new Error('profile improvement source digest does not match the measured profile state')
  }
  const policy = profilePolicyWithBudget(options.benchmark.policy, options.budgetUsd)
  const benchmark = sealProfileImprovementBenchmark({ ...options.benchmark, policy })
  const heldOutDigests = new Set(benchmark.tasks.map((task) => task.scenario.digest))
  assertProfileTrainingIsHeldOut(profile, heldOutDigests)
  if (
    options.improvement.costCeiling !== undefined &&
    !numbersApproximatelyEqual(options.improvement.costCeiling, options.budgetUsd)
  ) {
    throw new Error('profile improvement costCeiling must equal the run budgetUsd')
  }
  const { analysis, findings } = await analyzeAgentImprovement(
    options.runId,
    options.analysis,
    costLedger,
    options.signal,
  )
  const proposalFindings = immutableCandidateValue([...inputFindings, ...findings])
  const improvement = await improve(profile, {
    ...options.improvement,
    executionRef: options.executor.executionRef.digest,
    agent: options.executor.optimize,
    costLedger,
    costCeiling: options.budgetUsd,
    findings: proposalFindings,
  })
  try {
    const methodGate = improvement.mode === 'method' ? improvement.raw.best.gate : undefined
    const searchQualified =
      (!recordOnly ||
        !methodGate ||
        (methodGate.decision === 'ship' &&
          methodGate.contributingGates.every((check) => check.status === 'pass'))) &&
      (improvement.decision === 'ship' ||
        (recordOnly &&
          improvement.mode === 'method' &&
          !improvement.cost.accountingComplete &&
          costLedger.summary().costProvenance.kind === 'uncaptured' &&
          methodQualityPasses(improvement.raw.best.decision, options.improvement.minimumLift ?? 0)))
    const held = profileImprovementHold(
      options.allowIncomplete,
      source,
      analysis,
      improvement,
      costLedger,
      recordOnly,
      searchQualified,
    )
    if (held) return held
    if (!searchQualified) {
      throw new Error('agent profile improvement search did not produce a promotable candidate')
    }
    const { experiment, preparation, recording, run } = await measureProfileImprovementCandidate(
      options,
      {
        source,
        baseline: { profile, stateDigest: baselineStateDigest },
        candidate: improvement.candidate.profile,
        lineage: improvement.lineage,
        benchmark,
        policy,
        resolveModelBinding,
        assertCandidate: (candidateProfile) => {
          assertProfileTrainingIsHeldOut(candidateProfile, heldOutDigests)
          assertProfileReleaseWorkIsFresh(benchmark, improvement)
        },
        costLedger,
        preparationStartedAt,
        ...(admission ? { admission } : {}),
      },
    )
    if (recording) {
      return {
        status: 'recorded',
        decision: 'hold',
        analysis,
        improvement,
        experiment,
        ...recording,
        measurements: run.measurements,
        measurement: { wallDurationMs: run.measurement.wallDurationMs, cost: null },
        gaps: 'status' in run ? run.gaps : [],
      }
    }
    if ('status' in run) {
      if (options.allowIncomplete !== true)
        throw new Error('profile improvement measurement accounting is incomplete')
      return { ...run, analysis, improvement, experiment }
    }
    if (!preparation) throw new Error('profile improvement preparation accounting is missing')
    const optimizationReceipt =
      improvement.mode === 'method' ? createOptimizationActivationReceipt(improvement) : undefined
    const evaluation = verifyAgentProfileImprovementExperimentComparison(
      measuredComparisonFromAgentProfileImprovementExperiment({
        experiment,
        measurements: run.measurements,
        runId: options.runId,
        ...(options.candidate ? { candidate: options.candidate } : {}),
        generationsExplored: improvement.generationsExplored ?? 0,
        preparation,
        measurement: run.measurement,
        metadata: profileImprovementMetadata(options.metadata, source, optimizationReceipt),
      }),
    )
    const proposal = createAgentImprovementProposal({
      runId: options.runId,
      findings: proposalFindings,
      evaluation,
      ...(options.now ? { now: options.now } : {}),
    })
    return { analysis, improvement, experiment, measurements: run.measurements, proposal }
  } catch (cause) {
    return rethrowAfterCleanup(
      cause,
      () => improvement.dispose(),
      recordOnly ? 'recordAgentProfileAssessment failed' : 'proposeAgentProfileImprovement failed',
    )
  }
}

/** Analyze, search, then remeasure the resulting exact candidate before proposing it. */
export async function proposeAgentImprovement<TScenario extends Scenario, TArtifact>(
  options: ProposeAgentImprovementOptions<TScenario, TArtifact>,
): Promise<ProposeAgentImprovementResult<TScenario, TArtifact>> {
  assertNoCallerOptimizationReceipt(options.metadata)
  assertMeasuredAnalysisOptions(options.analysis)
  const inputFindings = assertProposalFindings(
    options.improvement.findings ?? [],
    'agent improvement input findings',
  )
  const { analysis, findings } = await analyzeAgentImprovement(options.runId, options.analysis)
  const analysisAccounting = completeAnalysisAccounting(analysis)
  const proposalFindings = immutableCandidateValue([...inputFindings, ...findings])
  const improvementInput = {
    ...options.improvement,
    findings: proposalFindings,
  }
  const improvement =
    improvementInput.surface === 'code'
      ? await improve(improvementInput)
      : await improve(options.profile, improvementInput)
  try {
    const deferredCode =
      options.improvement.surface === 'code' &&
      options.improvement.budget?.holdout === 'deferred' &&
      improvement.mode === 'code' &&
      improvement.raw.raw.holdout === 'deferred'
    if (improvement.decision !== 'ship' && !deferredCode) {
      throw new Error('agent improvement search did not produce a promotable candidate')
    }
    const searchAccounting = completeImprovementSearchAccounting(analysisAccounting, improvement)
    const preparation = {
      wallDurationMs: searchAccounting.searchDurationMs,
      cost: {
        usd: searchAccounting.searchCostUsd,
        provenance: 'estimated' as const,
      },
    }
    const optimizationReceipt =
      improvement.mode === 'method' ? createOptimizationActivationReceipt(improvement) : undefined
    const experiment = sealAgentImprovementExperiment(
      await options.buildExperiment({ analysis, improvement }),
      improvement,
    )
    if (deferredCode && options.improvement.surface === 'code') {
      assertReleaseScenariosAreFresh(
        { train: options.improvement.scenarios.map(campaignScenarioIdentity) },
        experiment.benchmark.tasks.map((task) => task.scenario),
      )
    }
    assertCandidateProfileBinding(options.profile, experiment.baseline.profile)
    assertImprovementCandidateBinding(improvement, experiment)
    const measured = await runAgentCandidateExperiment({
      experiment,
      runId: options.runId,
      placeCell: options.placeCell,
      ...(options.maxConcurrency === undefined ? {} : { maxConcurrency: options.maxConcurrency }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.candidate ? { candidate: options.candidate } : {}),
      ...(optimizationReceipt
        ? {
            metadata: attachOptimizationActivationReceipt(options.metadata, optimizationReceipt),
          }
        : options.metadata
          ? { metadata: options.metadata }
          : {}),
      ...(improvement.generationsExplored === undefined
        ? {}
        : { generationsExplored: improvement.generationsExplored }),
      preparation,
    })
    const proposal = createAgentImprovementProposal({
      runId: options.runId,
      findings: proposalFindings,
      evaluation: measured.evaluation,
      ...(options.now ? { now: options.now } : {}),
    })
    return {
      analysis,
      improvement,
      experiment,
      measurements: measured.measurements,
      proposal,
    }
  } catch (cause) {
    return rethrowAfterCleanup(cause, () => improvement.dispose(), 'proposeAgentImprovement failed')
  }
}

function assertImprovementCandidateBinding<TScenario extends Scenario, TArtifact>(
  improvement: ImproveResult<TScenario, TArtifact>,
  experiment: AgentCandidateExperiment,
): void {
  const candidate = improvement.candidate
  if (candidate.surface !== 'code') {
    try {
      assertCandidateProfileBinding(candidate.profile, experiment.candidate.profile)
    } catch (cause) {
      throw new Error('candidate experiment does not contain the improvement winner', { cause })
    }
    return
  }

  const surface = candidate.value
  const code = experiment.candidate.code
  if (
    typeof surface !== 'object' ||
    surface === null ||
    surface.kind !== 'code' ||
    code.kind !== 'git-patch' ||
    code.baseCommit !== surface.baseCommit ||
    code.baseTree !== surface.baseTree ||
    code.candidateTree !== surface.candidateTree ||
    code.patch.artifact.sha256 !== surface.patch.sha256 ||
    code.patch.artifact.byteLength !== surface.patch.byteLength
  ) {
    throw new Error('candidate experiment does not contain the improvement winner')
  }
  if (
    canonicalCandidateDigest(experiment.baseline.profile) !==
    canonicalCandidateDigest(experiment.candidate.profile)
  ) {
    throw new Error('code improvement candidate changed the agent profile')
  }
}

/** Recheck one Runtime receipt against its exact signed experiment cell. */
export function verifyCandidateExecutionEvidence(
  input: unknown,
  options: VerifyCandidateExecutionEvidenceOptions,
): CandidateExecutionEvidence {
  const experiment = verifyCandidateExperiment(options.experiment)
  const bundle = experiment[options.arm]
  const task = experiment.benchmark.tasks[options.benchmarkCell.taskIndex]
  const index =
    options.benchmarkCell.taskIndex * experiment.benchmark.suite.reps +
    options.benchmarkCell.repetition
  if (
    !task ||
    options.benchmarkCell.suiteDigest !== experiment.benchmark.suite.digest ||
    options.seed !== experiment.benchmark.suite.seeds[index]
  ) {
    throw new Error('candidate execution evidence points outside its signed experiment')
  }
  const evidence = verifyCanonicalCandidateDocument(
    candidateExecutionEvidenceSchema.parse(input),
    'candidate execution evidence',
  )
  const materialization = verifyCanonicalCandidateDocument(
    agentCandidateMaterializationReceiptSchema.parse(evidence.materializationReceipt),
    'candidate materialization receipt',
  )
  const receipt = verifyCanonicalCandidateDocument(
    agentCandidateRunReceiptSchema.parse(evidence.receipt),
    'candidate run receipt',
  )
  const plan = materialization.executionPlan
  const cell = plan.material.runCell
  const attempt = options.attempt ?? 1
  if (
    cell.experimentDigest !== experiment.digest ||
    cell.arm !== options.arm ||
    cell.bundleDigest !== bundle.digest ||
    cell.suiteDigest !== experiment.benchmark.suite.digest ||
    cell.taskDigest !== task.digest ||
    cell.taskIndex !== options.benchmarkCell.taskIndex ||
    cell.repetition !== options.benchmarkCell.repetition ||
    cell.seed !== options.seed ||
    cell.attempt !== attempt ||
    canonicalCandidateDigest(omitTopLevelDigest(cell)) !== cell.digest
  ) {
    throw new Error('candidate execution receipt substituted its signed experiment cell')
  }
  assertCandidateMaterialization({
    materialization,
    bundle,
    suite: experiment.benchmark.suite,
    task,
    resolvedResources: options.resolvedResources,
  })
  if (
    receipt.bundleDigest !== bundle.digest ||
    receipt.runCellDigest !== cell.digest ||
    receipt.materializationReceiptDigest !== materialization.digest ||
    receipt.executionPlanDigest !== plan.digest
  ) {
    throw new Error('candidate execution evidence does not bind one exact Runtime run')
  }
  assertEvidenceMaterialDigest(receipt.modelSettlement, 'candidate model settlement')
  assertEvidenceMaterialDigest(receipt.taskOutcome, 'candidate task outcome')
  assertEvidenceMaterialDigest(receipt.benchmarkResult, 'candidate benchmark result')
  return immutableCandidateValue(evidence)
}

export function assertCandidateMaterialization(input: {
  materialization: AgentCandidateMaterializationReceipt | AgentCandidateSearchMaterializationReceipt
  suite: AgentCandidateBenchmarkSuite
  task: AgentCandidateBenchmarkTask
  bundle: AgentCandidateBundle
  resolvedResources?: ReadonlyMap<Sha256Digest, string>
}): void {
  const { materialization, bundle } = input
  const plan = materialization.executionPlan
  if (materialization.bundleDigest !== bundle.digest) {
    throw new Error('candidate execution evidence does not bind one exact Runtime run')
  }
  assertCapturedInput(materialization.benchmark.suite, input.suite, 'benchmark suite')
  assertCapturedInput(materialization.benchmark.task, input.task, 'benchmark task')
  assertEvidenceMaterialDigest(plan, 'candidate execution plan')
  assertEvidenceMaterialDigest(
    materialization.profileActivation.profilePlan,
    'candidate profile plan',
  )
  const expectedProfilePlan = materializeAgentCandidateProfilePlan({
    profile: bundle.profile,
    harness: bundle.execution.harness,
    launch: bundle.execution.launch,
    workspace: bundle.execution.cwd.workspace,
    workspaces: plan.material.workspaces,
    resolvedResources: input.resolvedResources,
  })
  const activation = parseAgentCandidateProfileActivation(
    materialization.profileActivation,
    materialization.profileActivation.profilePlan.digest,
  )
  const regeneratedActivation = createAgentCandidateProfileActivation(
    expectedProfilePlan,
    materialization.profileActivation.profilePlan,
  )
  if (activation.digest !== regeneratedActivation.digest) {
    throw new Error('candidate profile activation does not match the experiment bundle')
  }
}

function assertExactExperimentInput(
  input: CandidateExperimentExecutionInput,
  experiment: AgentCandidateExperiment,
  bundle: AgentCandidateBundle,
): void {
  const task = experiment.benchmark.tasks[input.benchmarkCell.taskIndex]
  const index =
    input.benchmarkCell.taskIndex * experiment.benchmark.suite.reps + input.benchmarkCell.repetition
  if (
    input.experiment.digest !== experiment.digest ||
    input.bundle.digest !== bundle.digest ||
    !task ||
    input.task.digest !== task.digest ||
    input.benchmarkCell.suiteDigest !== experiment.benchmark.suite.digest ||
    input.seed !== experiment.benchmark.suite.seeds[index]
  ) {
    throw new Error('Runtime received a substituted candidate experiment cell')
  }
}

function assertCapturedInput(
  captured: { digest: Sha256Digest; material: { sha256: Sha256Digest; byteLength: number } },
  expected: { digest: Sha256Digest },
  label: string,
): void {
  const bytes = canonicalCandidateBytes(omitTopLevelDigest(expected))
  if (
    captured.digest !== expected.digest ||
    captured.material.sha256 !== expected.digest ||
    captured.material.byteLength !== bytes.byteLength
  ) {
    throw new Error(`candidate materialization substituted its ${label}`)
  }
}

function assertEvidenceMaterialDigest(
  evidence: {
    digest: Sha256Digest
    material: unknown
    artifact: { sha256: Sha256Digest; byteLength: number }
  },
  label: string,
): void {
  const bytes = canonicalCandidateBytes(evidence.material)
  if (
    canonicalCandidateDigest(evidence.material) !== evidence.digest ||
    evidence.artifact.sha256 !== evidence.digest ||
    evidence.artifact.byteLength !== bytes.byteLength
  ) {
    throw new Error(`${label} digest does not match its canonical material`)
  }
}
