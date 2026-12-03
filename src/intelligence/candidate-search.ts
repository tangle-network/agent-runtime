import {
  type RunSearchOptions,
  runSearch,
  type SearchArtifactCodec,
  type SearchOpening,
  type SearchProposalRequest,
  type SearchProposalResult,
  type SearchProposerPort,
  type SearchProposerView,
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
import type { AgentCandidateVerificationPorts } from '../candidate-execution/types'
import { verifyAgentCandidateCodeWorkspace } from '../candidate-execution/verify'
import {
  openSearchWithFinalEvidence,
  type SearchFinalEvidence,
} from '../improvement/search-final-evidence'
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
  recorder: SearchRecorderOptions & { finalEvidence?: SearchFinalEvidence }
  opening: Omit<SearchOpening, 'artifactKind' | 'process' | 'policy'>
  proposer: AgentCandidateSearchProposer
  seed: number
  /** Pin Eval and the host's proposal, placement, admission and assessment behavior. */
  executionRef: Sha256Digest
  approvedSurfaces: readonly AgentImprovementSurface[]
  /** Artifact and repository access for proving workspace changes under code approval. */
  verification?: AgentCandidateVerificationPorts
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

function createBundleCodec(
  changed: typeof changedAgentCandidateSurfaces,
): SearchArtifactCodec<AgentCandidateBundle> {
  return {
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
        changedSurfaces: changed(parent, child),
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
    verification,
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
  if (opening.splits.test.length && !recorderOptions.finalEvidence && !search.beforeClaim) {
    throw new Error('candidate search with a final split requires protected assessment admission')
  }
  const rootRefusal = admit?.(root, [])
  if (rootRefusal != null) throw new Error(`candidate search baseline was refused: ${rootRefusal}`)

  const codeWorkspaces = new Set<Sha256Digest>()
  const verifyWorkspace = async (bundle: AgentCandidateBundle) => {
    if (
      !verification ||
      !approved.includes('code') ||
      bundle.code.kind === 'disabled' ||
      codeWorkspaces.has(bundle.digest)
    )
      return
    try {
      await verifyAgentCandidateCodeWorkspace(bundle, verification)
      codeWorkspaces.add(bundle.digest)
    } catch {
      // Unproven workspace changes retain their own approval requirement.
    }
  }
  const changedBetween = (parent: AgentCandidateBundle, child: AgentCandidateBundle) =>
    changedAgentCandidateSurfaces(parent, child, {
      verifiedCodeWorkspaceChange:
        codeWorkspaces.has(parent.digest) &&
        codeWorkspaces.has(child.digest) &&
        canonicalCandidateDigest(parent.code) !== canonicalCandidateDigest(child.code),
    })
  const bundleCodec = createBundleCodec(changedBetween)

  const lanes = search.executor.lanes().map((lane) => Object.freeze({ ...lane }))
  const { recorder, beforeClaim } = await openSearchWithFinalEvidence(
    recorderOptions,
    {
      ...opening,
      artifactKind: 'runtime-config',
      process: {
        name: 'agent-candidate-search',
        executionRef: {
          uri: 'npm:@tangle-network/agent-runtime/intelligence#runAgentCandidateSearch',
          revision: canonicalCandidateDigest({
            adapter: 'exact-bundle-surface-admission-v2',
            baseline: root.digest,
            executionRef,
            approved,
            verifiesCodeWorkspace: verification !== undefined,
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
    },
    search.beforeClaim,
  )
  const result = await runSearch({
    ...search,
    ...(beforeClaim ? { beforeClaim } : {}),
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
        const children = result.children.map((child) => ({
          ...child,
          artifact: exactBundle(child.artifact),
        }))
        const bundles = [
          root,
          ...request.parents.map((parent) => parent.artifact),
          ...children.map((child) => child.artifact),
        ]
        const unique = new Map(bundles.map((bundle) => [bundle.digest, bundle]))
        request.signal.throwIfAborted()
        await Promise.all(Array.from(unique.values(), verifyWorkspace))
        request.signal.throwIfAborted()
        return { ...result, children }
      },
    },
    admit(candidate) {
      const changed = changedBetween(root, candidate)
      if (
        changed.includes('code') &&
        !approved.includes('agent-profile') &&
        candidate.code.kind !== 'disabled' &&
        (!codeWorkspaces.has(root.digest) || !codeWorkspaces.has(candidate.digest))
      ) {
        return 'candidate code workspace is not verified against its Git tree'
      }
      const outside = changed.filter((surface) => !approved.includes(surface))
      if (outside.length) return `candidate changes unapproved surfaces: ${outside.join(', ')}`
      if (changed.length === 0) return 'candidate makes no change to the starting bundle'
      return admit?.(candidate, changed) ?? null
    },
  })
  return { ...result, candidate: bundleCodec.load(recorder, result.state.node(result.leader)!) }
}
