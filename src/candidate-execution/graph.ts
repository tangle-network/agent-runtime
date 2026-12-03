import { posix } from 'node:path'
import {
  type LoadedGraphFile,
  type LoadGraphFileOptions,
  loadGraphFile,
} from '../runtime/supervise/graph-file'
import { graphDigest } from '../runtime/supervise/graph-registry'
import { validateStoredGraph } from '../runtime/supervise/stored-graph-validation'
import { assertPreparedCandidateIntegrity } from './prepared-state'
import { agentCandidateProfileAsAgentProfile } from './profile'
import type { PreparedAgentCandidateExecution, PreparedAgentCandidateKnowledge } from './types'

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

/** Load the exact graph and apply its prepared candidate profile without changing its checks.
 * The evaluator retains ownership of the execution, model access and independent grader. */
export async function loadPreparedAgentCandidateGraph(
  prepared:
    | PreparedAgentCandidateExecution<'experiment'>
    | PreparedAgentCandidateExecution<'search'>,
  options: LoadPreparedAgentCandidateGraphOptions,
): Promise<LoadedGraphFile> {
  const { path, node, params: input, trigger = {}, bindKnowledge, ...host } = options
  const state = assertPreparedCandidateIntegrity(prepared)
  const source = state.executorInputs.candidateFiles?.find((file) => file.path === path)
  if (!source || !state.roots.execution.candidateRoot) {
    throw new Error('prepared candidate has no verified graph file at the requested path')
  }
  const profile = agentCandidateProfileAsAgentProfile(state.bundle.profile)
  if (profile.name !== node) {
    throw new Error('prepared candidate profile does not name the admitted graph node')
  }
  const { resolvedModel } = prepared
  if (profile.model?.provider !== undefined && profile.model.provider !== resolvedModel.provider) {
    throw new Error('prepared candidate graph provider differs from the admitted model')
  }
  const admittedProfile = {
    ...profile,
    harness: state.bundle.execution.harness,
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
  if (prepared.knowledge) {
    if (!bindKnowledge) {
      throw new Error('prepared graph Knowledge needs an evaluator-owned binding')
    }
    const binding = await bindKnowledge(prepared.knowledge)
    if (binding === null || binding === undefined) {
      throw new Error('prepared graph Knowledge binding did not select the admitted snapshot')
    }
    params.knowledge = binding
  }

  const loaded = await loadGraphFile(posix.join(state.roots.execution.candidateRoot, path), {
    ...host,
    source: new TextDecoder('utf-8', { fatal: true }).decode(source.bytes),
    cwd: state.roots.execution.taskRoot,
    params,
    trigger,
  })
  if (!prepared.knowledge && loaded.params.knowledge != null) {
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
    ...loaded,
    graph: validateStoredGraph({ ...content, digest: graphDigest(content) }, host),
  }
}
