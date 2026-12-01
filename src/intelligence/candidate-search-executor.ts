import type {
  SearchArtifactRef,
  SearchAttemptAccounting,
  SearchCellResult,
  SearchCellWork,
  SearchExecutor,
  SearchLane,
  SearchSplit,
  SearchTask,
} from '@tangle-network/agent-eval/campaign'
import {
  type CandidateExperimentExecutionInput,
  verifyCandidateExperiment,
} from '@tangle-network/agent-eval/contract'
import type {
  AgentCandidateArtifactRef,
  AgentCandidateBundle,
  AgentCandidateExperiment,
  AgentCandidateFixedSpend,
  CandidateExecutionEvidence,
} from '@tangle-network/agent-interface'
import {
  agentCandidateMaterializationReceiptSchema,
  agentCandidateRunReceiptSchema,
} from '@tangle-network/agent-interface'

import { readVerifiedArtifact } from '../candidate-execution/artifacts'
import type {
  AgentCandidateExecutionAttemptRecord,
  AgentCandidateExecutionClaimStore,
} from '../candidate-execution/claim'
import { canonicalCandidateDigest, canonicalCandidateDocument } from '../candidate-execution/digest'
import type {
  AgentCandidateArtifactPort,
  AgentCandidateVerificationPorts,
} from '../candidate-execution/types'
import {
  verifiedResourceTextByDigest,
  verifyAgentCandidateBundle,
} from '../candidate-execution/verify'
import { verifyCandidateExecutionEvidence } from './improvement-cycle'

type CandidateWork = SearchCellWork<AgentCandidateBundle>
type ExactSearchCell = CandidateExperimentExecutionInput & {
  executionId: string
  attempt: number
}

export interface CreateExactCandidateSearchExecutorOptions {
  lanes: readonly SearchLane[]
  place: SearchExecutor<AgentCandidateBundle>['place']
  /** The same independently pinned task roster opened by Eval. A task's
   * source revision must name the signed scenario digest. */
  splits: Readonly<Record<SearchSplit, readonly SearchTask[]>>
  /** Resolve a cell through the benchmark owner, including held-out access.
   * Return an existing admitted experiment, never one supplied by a proposer. */
  admit(work: CandidateWork): Promise<{
    experiment: AgentCandidateExperiment
    arm: 'baseline' | 'candidate'
    taskIndex: number
  }>
  /** Use Runtime's exact-process executor or its protected Pier placement.
   * The transport must use the same evaluator-owned claim and artifact stores. */
  execute(input: ExactSearchCell): Promise<CandidateExecutionEvidence>
  claimStore: Pick<AgentCandidateExecutionClaimStore, 'getAttempt'>
  retainedArtifacts: AgentCandidateArtifactPort
  verification: AgentCandidateVerificationPorts
}

/** Reuse exact, independently graded Runtime cells inside an Eval search. */
export function createExactCandidateSearchExecutor(
  options: CreateExactCandidateSearchExecutorOptions,
): SearchExecutor<AgentCandidateBundle> {
  const lanes = options.lanes.map((lane) => Object.freeze({ ...lane }))
  const tasks = new Map<SearchSplit, ReadonlyMap<string, SearchTask>>()
  for (const split of ['train', 'selection', 'test'] as const) {
    const entries = options.splits[split]
    const roster = new Map(entries.map((task) => [task.taskId, structuredClone(task)]))
    if (entries.length !== roster.size) throw new Error(`duplicate ${split} search task identities`)
    tasks.set(split, roster)
  }

  async function admit(work: CandidateWork): Promise<ExactSearchCell> {
    work.signal.throwIfAborted()
    const pinned = tasks.get(work.split)?.get(work.taskId)
    const lane = lanes.find(({ name }) => name === work.lane)
    if (!lane || !pinned || pinned.unitId !== work.unitId)
      throw new Error('candidate search cell is outside its pinned task roster or lanes')

    const admitted = await options.admit(work)
    const experiment = verifyCandidateExperiment(admitted.experiment)
    const bundle = experiment[admitted.arm]
    const { suite, tasks: signedTasks } = experiment.benchmark
    const task = signedTasks[admitted.taskIndex]
    const seed = suite.seeds[admitted.taskIndex * suite.reps + work.rep]
    if (
      bundle?.digest !== work.artifact.digest ||
      task?.scenario.id !== work.taskId ||
      task.scenario.scenarioDigest !== pinned.source.revision ||
      !Number.isSafeInteger(work.rep) ||
      work.rep < 0 ||
      work.rep >= suite.reps ||
      !Number.isSafeInteger(work.attempt) ||
      work.attempt < 1 ||
      work.attempt > task.attempt.maxAttempts ||
      seed === undefined
    )
      throw new Error('candidate search cell does not match its admitted experiment')
    if (lane.costCap === 'hard' && task.limits.maxCostUsd > lane.cellUsd)
      throw new Error('candidate search cell exceeds its lane cost limit')

    return {
      experiment,
      arm: admitted.arm,
      bundle,
      task,
      benchmarkCell: {
        suiteDigest: suite.digest,
        taskIndex: admitted.taskIndex,
        repetition: work.rep,
      },
      seed,
      executionId: `search:${canonicalCandidateDigest({ searchId: work.searchId, cellId: work.cellId }).slice(7)}`,
      attempt: work.attempt,
      signal: work.signal,
    }
  }

  async function settled(
    cell: ExactSearchCell,
    work: CandidateWork,
  ): Promise<SearchCellResult | null> {
    const { executionId, attempt } = cell
    const record = await options.claimStore.getAttempt({ executionId, attempt })
    if (!record) return null
    if (!record.terminal) throw new Error('candidate search cell has an unresolved Runtime claim')
    const { claim, terminal } = record
    const materialization = await readVerifiedArtifact(
      claim.preparationEvidence.materializationReceipt,
      options.retainedArtifacts,
    )
    const receiptMaterial = agentCandidateMaterializationReceiptSchema.parse(
      parseArtifact(materialization, claim.preparationEvidence.materializationReceipt),
    )
    const plan = receiptMaterial.executionPlan
    const runCell = plan.material.runCell
    if (
      plan.digest !== terminal.executionPlanDigest ||
      plan.material.executionId !== cell.executionId ||
      runCell.experimentDigest !== cell.experiment.digest ||
      runCell.arm !== cell.arm ||
      runCell.taskDigest !== cell.task.digest ||
      runCell.suiteDigest !== cell.benchmarkCell.suiteDigest ||
      runCell.taskIndex !== cell.benchmarkCell.taskIndex ||
      runCell.repetition !== cell.benchmarkCell.repetition ||
      runCell.seed !== cell.seed ||
      runCell.attempt !== cell.attempt ||
      runCell.bundleDigest !== cell.bundle.digest ||
      terminal.bundleDigest !== cell.bundle.digest
    )
      throw new Error('retained Runtime claim does not match the admitted search cell')

    const identity = {
      agent: {
        uri: 'npm:@tangle-network/agent-runtime/candidate-execution',
        revision: cell.bundle.digest,
      },
      benchmark: tasks.get(work.split)!.get(work.taskId)!.source,
      model:
        terminal.usage.modelCalls === 0
          ? {
              provider: cell.task.model.provider,
              alias: cell.task.model.requested,
              unknown: 'no model was called',
            }
          : { provider: cell.task.model.provider, snapshot: cell.task.model.snapshot },
    }
    if (terminal.status === 'failed') {
      return {
        identity,
        accounting: failedAccounting(record, terminal.usage),
        artifacts: [
          artifact('model-settlement', terminal.modelSettlement),
          ...(terminal.failureEvidence
            ? [artifact('failure-evidence', terminal.failureEvidence)]
            : []),
        ],
        outcome: {
          status: 'errored',
          metrics: {},
          error: {
            code: terminal.failureClass,
            message:
              'Runtime could not complete independent grading. See the retained attempt evidence.',
            retryable:
              terminal.failureClass === 'pre-model-infrastructure' &&
              terminal.usage.modelCalls === 0 &&
              cell.attempt < cell.task.attempt.maxAttempts &&
              cell.task.attempt.retryPolicy === 'pre-model-infrastructure-only',
          },
        },
      }
    }

    const [receipt, verified] = await Promise.all([
      readVerifiedArtifact(terminal.runReceipt, options.retainedArtifacts),
      verifyAgentCandidateBundle(cell.bundle, options.verification),
    ])
    const evidence = verifyCandidateExecutionEvidence(
      canonicalCandidateDocument({
        kind: 'agent-candidate-execution-evidence',
        materializationReceipt: receiptMaterial,
        receipt: agentCandidateRunReceiptSchema.parse(parseArtifact(receipt, terminal.runReceipt)),
      } satisfies Omit<CandidateExecutionEvidence, 'digest'>).value,
      {
        ...cell,
        resolvedResources: verifiedResourceTextByDigest(verified),
      },
    )
    const grade = evidence.receipt.benchmarkResult.material
    const metrics = Object.fromEntries(grade.dimensions.map(({ name, score }) => [name, score]))
    return {
      identity,
      accounting: accounting(terminal.usage, grade.grading.usage),
      outcome: grade.passed
        ? { status: 'passed', score: grade.score, metrics }
        : {
            status: 'failed',
            score: grade.score,
            metrics,
            failure: {
              code: 'benchmark-failed',
              message: 'The independent benchmark did not pass.',
            },
          },
      wallMs: evidence.receipt.timing.durationMs + grade.grading.timing.durationMs,
      artifacts: [
        artifact('materialization-receipt', claim.preparationEvidence.materializationReceipt),
        artifact('run-receipt', terminal.runReceipt),
        artifact('benchmark-result', terminal.benchmarkResult),
        artifact('trace', evidence.receipt.trace.artifact),
      ],
    }
  }

  return {
    lanes: () => lanes,
    place: options.place,
    async adopt(work) {
      return await settled(await admit(work), work)
    },
    async run(work) {
      const cell = await admit(work)
      const previous = await settled(cell, work)
      if (previous) return previous
      work.signal.throwIfAborted()
      try {
        await options.execute(cell)
      } catch (error) {
        const recorded = await options.claimStore.getAttempt({
          executionId: cell.executionId,
          attempt: cell.attempt,
        })
        if (!recorded?.terminal) throw error
      }
      const result = await settled(cell, work)
      if (!result) throw new Error('candidate search cell did not leave a durable Runtime receipt')
      return result
    },
  }
}

function parseArtifact(bytes: Uint8Array, ref: AgentCandidateArtifactRef) {
  const material: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'))
  if (material === null || typeof material !== 'object' || Array.isArray(material))
    throw new Error('retained candidate artifact must be a canonical JSON object')
  return { ...material, digest: ref.sha256 }
}

function artifact(role: string, ref: AgentCandidateArtifactRef): SearchArtifactRef {
  return {
    role,
    uri: `urn:tangle:candidate-artifact:${ref.sha256}`,
    sha256: ref.sha256,
    byteLength: ref.byteLength,
  }
}

function accounting(
  worker: AgentCandidateFixedSpend,
  grader?: AgentCandidateFixedSpend,
): SearchAttemptAccounting & {
  tokens: Extract<SearchAttemptAccounting['tokens'], { status: 'known' }>
} {
  const usd = (worker.costUsdNanos + (grader?.costUsdNanos ?? 0)) / 1_000_000_000
  return {
    tokens: {
      status: 'known',
      inputTokens: worker.inputTokens + (grader?.inputTokens ?? 0),
      outputTokens: worker.outputTokens + (grader?.outputTokens ?? 0),
      cachedTokens: worker.cachedInputTokens + (grader?.cachedInputTokens ?? 0),
    },
    cost: {
      status: 'known',
      usd,
      source:
        worker.costProvenance === 'estimated' || grader?.costProvenance === 'estimated'
          ? 'pricing-table'
          : usd === 0
            ? 'free'
            : 'provider',
    },
  }
}

function failedAccounting(
  record: AgentCandidateExecutionAttemptRecord,
  usage: AgentCandidateFixedSpend,
): SearchAttemptAccounting {
  const known = accounting(usage)
  if (record.phase === 'claimed') return known
  const reason = 'Only the worker settlement is available. Independent grading did not settle.'
  return {
    tokens: { status: 'unknown', cause: 'partial', reason, lowerBound: known.tokens },
    cost: { status: 'unknown', reason, knownLowerBoundUsd: usage.costUsdNanos / 1_000_000_000 },
  }
}
