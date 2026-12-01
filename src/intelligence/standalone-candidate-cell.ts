import {
  type AgentCandidateBundle,
  type AgentCandidateSearchAdmission,
  type AgentCandidateSearchExecutionEvidence,
  agentCandidateSearchExecutionEvidenceSchema,
  type Sha256Digest,
  sealAgentCandidateSearchRunCell,
  verifyAgentCandidateSearchAdmission,
} from '@tangle-network/agent-interface'

import {
  canonicalCandidateDigest,
  canonicalCandidateDocument,
  immutableCandidateValue,
} from '../candidate-execution/digest'
import { disposePreparedAgentCandidateExecution } from '../candidate-execution/dispose'
import {
  type CandidateExecutionPlacement,
  executePlacedCandidate,
} from '../candidate-execution/execute'
import { prepareProtectedCandidateExecution } from '../candidate-execution/prepare'
import type { PreparedAgentCandidateExecution } from '../candidate-execution/types'
import {
  verifiedResourceTextByDigest,
  verifyAgentCandidateBundle,
} from '../candidate-execution/verify'
import {
  type AgentCandidateExperimentCellPlacement,
  assertCandidateMaterialization,
} from './improvement-cycle'

export function candidateSearchExecutionId({
  searchId,
  cellId,
}: {
  searchId: string
  cellId: string
}): string {
  return `search:${canonicalCandidateDigest({ searchId, cellId }).slice(7)}`
}

export interface ExecuteAgentCandidateSearchCellOptions
  extends Pick<
    AgentCandidateExperimentCellPlacement,
    'executionRoots' | 'stagingRoots' | 'ports' | 'preparation'
  > {
  bundle: AgentCandidateBundle
  admission: AgentCandidateSearchAdmission
  /** Load these coordinates and benchmark inputs from the evaluator's own admitted roster. */
  approved: Parameters<typeof verifyAgentCandidateSearchAdmission>[1]
  attempt?: number
  signal?: AbortSignal
  execution: CandidateExecutionPlacement<'search'>
}

/** Execute one exploratory root or candidate through the shared protected Runtime path. */
export async function executeAgentCandidateSearchCell(
  options: ExecuteAgentCandidateSearchCellOptions,
): Promise<AgentCandidateSearchExecutionEvidence> {
  options.signal?.throwIfAborted()
  const admission = verifyAgentCandidateSearchAdmission(options.admission, options.approved)
  if (options.bundle.digest !== admission.bundleDigest) {
    throw new Error('search cell bundle does not match its evaluator admission')
  }
  const benchmark = options.approved.benchmark
  const task = benchmark.tasks[admission.taskIndex]!
  const runCell = sealAgentCandidateSearchRunCell({
    kind: 'agent-candidate-search-run-cell-v1',
    admission,
    attempt: options.attempt ?? 1,
  })
  const executionId = candidateSearchExecutionId(admission)
  const bundle = await verifyAgentCandidateBundle(options.bundle, options.ports)
  options.signal?.throwIfAborted()
  const prepared = await prepareProtectedCandidateExecution(
    bundle,
    {
      executionId,
      runCell,
      benchmarkSuite: benchmark.suite,
      task,
      executionRoots: options.executionRoots,
      stagingRoots: options.stagingRoots,
    },
    options.ports,
    options.preparation,
  )
  const materialization = prepared.materializationReceipt.value
  if (
    materialization.kind !== 'agent-candidate-search-materialization-v1' ||
    prepared.executionPlan.value.kind !== 'agent-candidate-search-execution-plan-v1'
  ) {
    await disposePreparedAgentCandidateExecution(prepared)
    throw new Error('standalone preparation did not produce standalone candidate evidence')
  }
  const finalization = await executePlacedCandidate(
    prepared as PreparedAgentCandidateExecution<'search'>,
    options.execution,
    options.signal,
  )
  if (!finalization.succeeded) {
    throw new Error(`candidate search cell failed: ${finalization.reason}`, { cause: finalization })
  }
  const evidence = canonicalCandidateDocument<AgentCandidateSearchExecutionEvidence>({
    kind: 'agent-candidate-search-execution-evidence-v1',
    materializationReceipt: materialization,
    receipt: finalization.receipt.value,
  }).value
  return verifyAgentCandidateSearchExecutionEvidence(evidence, {
    ...options,
    resolvedResources: verifiedResourceTextByDigest(bundle),
  })
}

/** Reopen a standalone attempt using its exact owner admission and candidate resources. */
export function verifyAgentCandidateSearchExecutionEvidence(
  input: unknown,
  options: Pick<
    ExecuteAgentCandidateSearchCellOptions,
    'bundle' | 'admission' | 'approved' | 'attempt'
  > & {
    resolvedResources?: ReadonlyMap<Sha256Digest, string>
  },
): AgentCandidateSearchExecutionEvidence {
  const admission = verifyAgentCandidateSearchAdmission(options.admission, options.approved)
  const evidence = agentCandidateSearchExecutionEvidenceSchema.parse(input)
  const materialization = evidence.materializationReceipt
  const plan = materialization.executionPlan.material
  const attempt = options.attempt ?? 1
  const task = options.approved.benchmark.tasks[admission.taskIndex]!
  if (
    plan.runCell.admission.digest !== admission.digest ||
    plan.runCell.attempt !== attempt ||
    attempt > task.attempt.maxAttempts ||
    plan.executionId !== candidateSearchExecutionId(admission)
  ) {
    throw new Error('candidate search evidence substituted its admitted cell or attempt')
  }
  assertCandidateMaterialization({
    materialization,
    task,
    suite: options.approved.benchmark.suite,
    bundle: options.bundle,
    resolvedResources: options.resolvedResources,
  })
  return immutableCandidateValue(evidence)
}
