import { posix } from 'node:path'
import type { AgentCandidateGraphDispatch } from '@tangle-network/agent-interface'
import {
  type LoadedGraphFile,
  type LoadGraphFileOptions,
  loadGraphFile,
} from '../runtime/supervise/graph-file'
import { graphDigest } from '../runtime/supervise/graph-registry'
import { validateStoredGraph } from '../runtime/supervise/stored-graph-validation'
import { canonicalCandidateBytes, immutableCandidateValue, sha256Bytes } from './digest'
import { persistCandidateOutputArtifact } from './output-artifacts'
import { assertPreparedCandidateIntegrity, knowledgeView } from './prepared-state'
import { agentCandidateProfileAsAgentProfile } from './profile'
import type {
  AgentCandidateOutputArtifactPort,
  PreparedAgentCandidateExecution,
  PreparedAgentCandidateKnowledge,
} from './types'

export interface LoadPreparedAgentCandidateGraphOptions
  extends Omit<LoadGraphFileOptions, 'cwd' | 'source'> {
  /** Exact graph path inside the signed candidate workspace. */
  readonly path: string
  /** Evaluator-selected node ID in the compiled topology, which must match the sealed profile. */
  readonly node: string
  /** The execution host turns the verified arm snapshot into its existing read-only binding. */
  readonly bindKnowledge?: (
    knowledge: PreparedAgentCandidateKnowledge,
  ) => unknown | Promise<unknown>
}

type VerifiedCandidateGraphInput = {
  readonly bundle: PreparedAgentCandidateExecution['bundle']
  readonly resolvedModel: PreparedAgentCandidateExecution['resolvedModel']
  readonly roots: PreparedAgentCandidateExecution['roots']['execution']
  readonly candidateFiles?: readonly { readonly path: string; readonly bytes: Uint8Array }[]
  readonly knowledge?: PreparedAgentCandidateKnowledge
}

/** Load the exact graph and apply its prepared candidate profile without changing its checks.
 * The evaluator retains ownership of the execution, model access and independent grader. */
export async function loadPreparedAgentCandidateGraph(
  prepared:
    | PreparedAgentCandidateExecution<'experiment'>
    | PreparedAgentCandidateExecution<'search'>,
  options: LoadPreparedAgentCandidateGraphOptions,
): Promise<LoadedGraphFile> {
  const state = assertPreparedCandidateIntegrity(prepared)
  const { loaded } = await loadVerifiedCandidateGraph(
    {
      bundle: state.bundle,
      resolvedModel: state.resolvedModel,
      roots: state.roots.execution,
      candidateFiles: state.executorInputs.candidateFiles,
      knowledge: state.knowledge,
    },
    options,
  )
  return loaded
}

/** Compile from verified input and save the exact invocation before sealing the execution plan. */
export async function sealCandidateGraphDispatch(
  input: VerifiedCandidateGraphInput & { readonly executionId: string },
  options: LoadPreparedAgentCandidateGraphOptions,
  artifacts: AgentCandidateOutputArtifactPort,
): Promise<{ dispatch: AgentCandidateGraphDispatch; bytes: Uint8Array }> {
  const { path, node, trigger = {} } = options
  const exactTrigger = immutableCandidateValue(trigger)
  const params = options.params === undefined ? undefined : immutableCandidateValue(options.params)
  const { loaded, sourceDigest } = await loadVerifiedCandidateGraph(input, {
    ...options,
    params,
    trigger: exactTrigger,
  })
  const bytes = canonicalCandidateBytes({
    graph: loaded.graph,
    params: loaded.params,
    trigger: exactTrigger,
  })
  const invocation = await persistCandidateOutputArtifact(artifacts, {
    executionId: input.executionId,
    purpose: 'graph-invocation',
    bytes,
    signal: options.signal,
  })
  return {
    dispatch: {
      sourcePath: path,
      sourceDigest,
      nodeId: node,
      graphDigest: `sha256:${loaded.graph.digest}`,
      invocation,
    },
    bytes,
  }
}

async function loadVerifiedCandidateGraph(
  candidate: VerifiedCandidateGraphInput,
  options: LoadPreparedAgentCandidateGraphOptions,
) {
  const { path, node, params: input, trigger = {}, bindKnowledge, ...host } = options
  const source = candidate.candidateFiles?.find((file) => file.path === path)
  if (!source || !candidate.roots.candidateRoot) {
    throw new Error('prepared candidate has no verified graph file at the requested path')
  }
  const profile = agentCandidateProfileAsAgentProfile(candidate.bundle.profile)
  if (profile.name !== node) {
    throw new Error('prepared candidate profile does not name the admitted graph node')
  }
  const { resolvedModel } = candidate
  if (profile.model?.provider !== undefined && profile.model.provider !== resolvedModel.provider) {
    throw new Error('prepared candidate graph provider differs from the admitted model')
  }
  const admittedProfile = {
    ...profile,
    harness: candidate.bundle.execution.harness,
    model: {
      ...profile.model,
      provider: resolvedModel.provider,
      default: resolvedModel.requested,
      reasoningEffort: resolvedModel.reasoningEffort,
    },
  }

  const params = { ...input }
  if (params.knowledge !== null && params.knowledge !== undefined) {
    throw new Error('prepared graph Knowledge must come from the admitted candidate snapshot')
  }
  if (candidate.knowledge) {
    if (!bindKnowledge) {
      throw new Error('prepared graph Knowledge needs an evaluator-owned binding')
    }
    const binding = await bindKnowledge(knowledgeView(candidate.knowledge))
    if (binding === null || binding === undefined) {
      throw new Error('prepared graph Knowledge binding did not select the admitted snapshot')
    }
    params.knowledge = binding
  }

  const loaded = await loadGraphFile(posix.join(candidate.roots.candidateRoot, path), {
    ...host,
    source: new TextDecoder('utf-8', { fatal: true }).decode(source.bytes),
    cwd: candidate.roots.taskRoot,
    params,
    trigger,
  })
  if (!candidate.knowledge && loaded.params.knowledge != null) {
    throw new Error('prepared graph has a Knowledge binding without an admitted snapshot')
  }
  const { graph } = loaded
  const selected = graph.nodes.find((entry) => entry.id === node)
  if (graph.observed || !selected || selected.check) {
    throw new Error('prepared candidate profile requires an executable graph agent node')
  }
  const { digest: _original, ...original } = graph
  const content = {
    ...original,
    nodes: graph.nodes.map((entry) =>
      entry === selected ? { ...entry, profile: admittedProfile } : entry,
    ),
  }
  return {
    sourceDigest: sha256Bytes(source.bytes),
    loaded: {
      ...loaded,
      graph: validateStoredGraph({ ...content, digest: graphDigest(content) }, host),
    },
  }
}
