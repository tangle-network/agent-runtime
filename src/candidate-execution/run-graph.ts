import type { AgentCandidateGraphExecution } from '@tangle-network/agent-interface'
import {
  type SuperviseGraphPursuitOptions,
  superviseGraphPursuit,
} from '../durable/supervise-pursuit'
import type { GraphResult } from '../runtime/supervise/graph'
import { type GraphRunRecord, graphFromStored } from '../runtime/supervise/graph-registry'
import { graphSubtaskOf } from '../runtime/supervise/graph-topology'
import type { GraphCheckProcess } from '../runtime/supervise/stored-graph-check'
import { validateStoredGraph } from '../runtime/supervise/stored-graph-validation'
import { canonicalCandidateBytes, sha256Bytes } from './digest'
import type { AgentCandidateExecutionFormat, AgentCandidateExecutorRequest } from './types'

export interface RunProtectedCandidateGraphOptions
  extends Pick<
    SuperviseGraphPursuitOptions,
    | 'runDir'
    | 'signal'
    | 'registry'
    | 'analysts'
    | 'hooks'
    | 'checkArtifacts'
    | 'decideGate'
    | 'resolveSupervisorTools'
    | 'recoverExecutor'
  > {
  /** These trusted evaluator ports run authored work inside the task's admitted isolation. */
  readonly checkProcess: GraphCheckProcess
  readonly makeLeafAgent: NonNullable<SuperviseGraphPursuitOptions['makeLeafAgent']>
}

/** Run the invocation received at a protected executor boundary, with an evaluator-owned
 * run directory and isolated action ports. The caller captures the exact task artifact after
 * process closure and passes its digest with this record to protected finalization. */
export async function runProtectedCandidateGraph<Format extends AgentCandidateExecutionFormat>(
  request: AgentCandidateExecutorRequest<Format>,
  options: RunProtectedCandidateGraphOptions,
): Promise<
  Pick<AgentCandidateGraphExecution, 'runId' | 'graphDigest' | 'invocationDigest'> & {
    readonly record: Uint8Array
    readonly result: GraphResult
  }
> {
  const dispatch = request.executionPlan.value.material.launch.graph
  const bytes = request.graphInvocation
  if (
    !dispatch ||
    !bytes ||
    bytes.byteLength !== dispatch.invocation.byteLength ||
    sha256Bytes(bytes) !== dispatch.invocation.sha256
  ) {
    throw new Error('protected graph invocation bytes differ from the signed plan')
  }
  const invocation: { graph: unknown; trigger: Record<string, unknown> } = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  )
  const { registry, analysts } = options
  const stored = validateStoredGraph(invocation.graph, { registry, analysts })
  if (`sha256:${stored.digest}` !== dispatch.graphDigest || !stored.entry) {
    throw new Error('protected invocation must bind an exact flow graph')
  }
  const graph = graphFromStored(stored, { trigger: invocation.trigger })
  const runId = request.trace.runId
  const startedAt = new Date().toISOString()
  const signal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(request.hardLimits.timeoutMs),
  ])
  const executed = await superviseGraphPursuit(graph, {
    ...options,
    runId,
    pursuitId: dispatch.invocation.sha256,
    trigger: invocation.trigger,
    allowedModels: [request.resolvedModel.requested],
    authorizeSpawn: ({ profile, map }) => {
      // The graph pins this Runtime-owned map item to its authored flow before authorization.
      // Flow roots route deterministically. Authored agent profiles cannot carry this marker.
      const mappedFlow = map?.role === 'item' && graphSubtaskOf(profile)?.entry !== undefined
      if (
        (!mappedFlow && profile.tools?.agent_runtime_coordination_spawn_worker === true) ||
        (profile.model?.default &&
          (profile.model.provider !== request.resolvedModel.provider ||
            profile.harness !== request.executionPlan.value.material.harness))
      ) {
        throw new Error('protected graph node must use the admitted model and harness')
      }
      return { profile }
    },
    signal,
  })
  const result = executed.result.result
  const { iterations, ms, tokens, tokensKnown } = result.spentTotal
  const record: GraphRunRecord = {
    graphDigest: stored.digest,
    taskDigest: request.benchmark.task.digest,
    startedAt,
    finishedAt: new Date().toISOString(),
    outcome:
      result.kind === 'no-winner'
        ? { kind: 'no-winner', reason: result.reason }
        : { kind: 'delivered' },
    cost: {
      iterations,
      ms,
      ...(tokensKnown === false ? {} : { tokens: tokens.input + tokens.output }),
    },
    traversals: executed.result.ledger.length,
    source: { kind: 'protected-candidate-graph', id: runId },
    traceRunId: runId,
  }
  return {
    runId,
    graphDigest: dispatch.graphDigest,
    invocationDigest: dispatch.invocation.sha256,
    record: canonicalCandidateBytes(record),
    result: executed.result,
  }
}
