import {
  type RunSearchOptions,
  runSearch,
  SEARCH_KERNEL_SOURCE,
  type SearchArtifactCodec,
  type SearchOpening,
  type SearchProposalRequest,
  type SearchProposalResult,
  type SearchProposerPort,
  type SearchProposerView,
  SearchRecorder,
  type SearchRecorderOptions,
  type SearchRunResult,
  searchProposerView,
} from '@tangle-network/agent-eval/campaign'
import {
  AGENT_IMPROVEMENT_SURFACES,
  type AgentCandidateBundle,
  type AgentImprovementSurface,
  type Sha256Digest,
  sha256DigestSchema,
} from '@tangle-network/agent-interface'

import { sealAgentCandidateBundle } from '../candidate-execution/bundle'
import { canonicalCandidateDigest, omitTopLevelDigest } from '../candidate-execution/digest'
import { changedAgentCandidateSurfaces } from './improvement-surfaces'

export interface AgentCandidateSearchProposer
  extends Omit<SearchProposerPort<AgentCandidateBundle>, 'propose'> {
  /** Propose complete bundles from one or more evaluated parents, using train feedback. */
  propose(
    request: SearchProposalRequest<AgentCandidateBundle> & { readonly train: SearchProposerView },
  ): Promise<SearchProposalResult<AgentCandidateBundle>>
}

export interface RunAgentCandidateSearchOptions
  extends Omit<
    RunSearchOptions<AgentCandidateBundle>,
    'recorder' | 'proposer' | 'codec' | 'admit'
  > {
  recorder: SearchRecorderOptions
  opening: Omit<SearchOpening, 'artifactKind' | 'process' | 'policy'>
  proposer: AgentCandidateSearchProposer
  seed: number
  /** Pin the host's proposal methods, placement, admission and assessment behavior. */
  executionRef: Sha256Digest
  approvedSurfaces: readonly AgentImprovementSurface[]
  /** Apply host-owned path, artifact and capability checks before dispatch. */
  admit?: (
    candidate: AgentCandidateBundle,
    changedSurfaces: readonly AgentImprovementSurface[],
  ) => string | null
}

export interface RunAgentCandidateSearchResult extends SearchRunResult {
  /** The exact selected bundle. The claim can still hold it from activation. */
  candidate: AgentCandidateBundle
}

const bundleCodec: SearchArtifactCodec<AgentCandidateBundle> = {
  node(recorder, bundle) {
    const artifact = recorder.blob('agent-candidate-bundle', bundle)
    return {
      artifactDigest: bundle.digest,
      artifact,
      surfaces: [{ surfaceId: 'agent-candidate-bundle', kind: 'runtime-config', artifact }],
    }
  },
  diff(recorder, parent, child) {
    return recorder.blob('diff', {
      kind: 'agent-candidate-bundle-diff',
      from: parent.digest,
      to: child.digest,
      changedSurfaces: changedAgentCandidateSurfaces(parent, child),
    })
  },
  load(recorder, node) {
    const bundle = exactBundle(recorder.readBlob(node.artifact) as AgentCandidateBundle)
    if (bundle.digest !== node.artifactDigest) {
      throw new Error('candidate search node references a different bundle digest')
    }
    return bundle
  },
}

function exactBundle(input: AgentCandidateBundle): AgentCandidateBundle {
  const bundle = sealAgentCandidateBundle(omitTopLevelDigest(input))
  if (bundle.digest !== input.digest)
    throw new Error('candidate search bundle digest does not match')
  return bundle
}

/** Search complete candidates with Eval's shared budget, durable state and sealed claim. */
export async function runAgentCandidateSearch(
  options: RunAgentCandidateSearchOptions,
): Promise<RunAgentCandidateSearchResult> {
  const {
    recorder: recorderOptions,
    opening,
    seed,
    executionRef,
    proposer,
    root: rootInput,
    approvedSurfaces,
    admit,
    ...search
  } = options
  const root = exactBundle(rootInput)
  sha256DigestSchema.parse(executionRef)
  const approved = [...new Set(approvedSurfaces)].sort()
  if (
    !approved.length ||
    approved.some((surface) => !AGENT_IMPROVEMENT_SURFACES.includes(surface))
  ) {
    throw new Error('candidate search must approve known mutable surfaces')
  }
  if (opening.splits.test.length && !search.beforeClaim) {
    throw new Error('candidate search with a final split requires protected assessment admission')
  }
  const rootRefusal = admit?.(root, [])
  if (rootRefusal != null) throw new Error(`candidate search baseline was refused: ${rootRefusal}`)

  const lanes = search.executor.lanes().map((lane) => Object.freeze({ ...lane }))
  const recorder = await SearchRecorder.open(recorderOptions, {
    ...opening,
    artifactKind: 'runtime-config',
    process: {
      name: 'agent-candidate-search',
      executionRef: {
        uri: 'npm:@tangle-network/agent-runtime/intelligence#runAgentCandidateSearch',
        revision: canonicalCandidateDigest({
          adapter: 'exact-bundle-surface-admission-v1',
          kernel: SEARCH_KERNEL_SOURCE,
          baseline: root.digest,
          executionRef,
          approved,
          lanes,
          proposer: {
            name: proposer.name,
            kind: proposer.kind,
            source: proposer.source,
            execution: proposer.execution,
            reservationUsd: proposer.reservationUsd ?? null,
            childrenPerProposal: proposer.childrenPerProposal ?? null,
          },
          maxAttempts: search.maxAttempts ?? null,
          maxExpansions: search.maxExpansions ?? null,
        }),
      },
    },
    policy: { expansion: search.policy.name, allocation: search.allocation.name, seed },
  })
  const result = await runSearch({
    ...search,
    recorder,
    root,
    executor: {
      lanes: () => lanes,
      place: (cell) => search.executor.place(cell),
      run: (work) => search.executor.run(work),
      adopt: (work) => search.executor.adopt(work),
    },
    codec: bundleCodec,
    proposer: {
      ...proposer,
      async propose(request) {
        const train = searchProposerView(await recorder.state())
        const result = await proposer.propose({ ...request, train })
        return {
          ...result,
          children: result.children.map((child) => ({
            ...child,
            artifact: exactBundle(child.artifact),
          })),
        }
      },
    },
    admit(candidate) {
      const changed = changedAgentCandidateSurfaces(root, candidate)
      const outside = changed.filter((surface) => !approved.includes(surface))
      if (outside.length) return `candidate changes unapproved surfaces: ${outside.join(', ')}`
      if (changed.length === 0) return 'candidate makes no change to the starting bundle'
      return admit?.(candidate, changed) ?? null
    },
  })
  return { ...result, candidate: bundleCodec.load(recorder, result.state.node(result.leader)!) }
}
