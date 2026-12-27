import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import type { WorkerSpawnContext } from '../../mcp/tools/coordination-contracts'
import { reviewableWorker } from '../../mcp/tools/coordination-contracts'
import { resolveAgentEnvironmentProvider } from '../environment-provider/provider-registry'
import { agentHarness, harnessResumesConversation } from '../harness-role'
import type { RetainedRunEnvironmentAdmission } from '../retained-run-types'
import type { BridgeWorkerHandIn } from './bridge-transport'
import { type RetainedExecutorContext, WorkerHandInUnavailableError } from './retained-executor'
import { dedicatedReviewSandbox, type ProviderSeam } from './runtime-seams'
import type { HandInSeat } from './seat-chain'
import type { AdmittedSpawn, WorkerTreeEnv } from './spawn-admission'
import type { DriverSessionState } from './supervise-driver-session'
import { externalExecutionId } from './supervise-identity'
import { taskToPrompt } from './task-prompt'

/** The physical/native binding shared only by rounds of the same supervised worker. */
export interface ManagedWorkerBinding {
  readonly sessionOwnerId: string
  bridge?: BridgeWorkerHandIn
  /** The provider and seat that actually ran, including how the next listener can renew its grant. */
  authority?: string
  seat?: HandInSeat
  source?: Pick<RetainedRunEnvironmentAdmission, 'provider' | 'environmentId' | 'sessionId'>
  continuityLost?: boolean
  credentialOwner?: symbol
  credentialReleased?: boolean
  secrets?: NonNullable<DriverSessionState['coordinationSecrets']>
}

/** A new manager owns each round's tools, children, submission and budget. Only this binding
 * follows the native conversation to its next assignment. */
export interface ManagedWorkerReview {
  readonly sessionOwnerId: string
  readonly previousWorkerId?: string
  readonly binding: ManagedWorkerBinding
  reviewSandbox?: NonNullable<ProviderSeam['reviewSandbox']>
  readonly paths?: readonly string[]
  /** Cold join reconstructs the configured root backend. A different selected seat stays
   * the warm holder's responsibility unless the owner supplies its original authority. */
  readonly rootCleanupBackend?: {
    readonly provider: AgentEnvironmentProvider
    readonly sandbox: NonNullable<ProviderSeam['reviewSandbox']>
  }
  coordinationReturnable?: boolean
  coordinationGrant?: () => { readonly name: string; readonly updatedAt: string } | undefined
  /** The parent assignment records verified Bridge turns for its lead. */
  bridgeTurnEvidence?: RetainedExecutorContext['onEvidence']
  verifyBridge?: (signal: AbortSignal) => Promise<void>
  releaseCredential?: () => Promise<void>
  register(workerId: string, verify: (signal: AbortSignal) => Promise<void>): void
}

export function loseManagedWorkerContinuity(review: ManagedWorkerReview, reason: string): void {
  review.binding.continuityLost = true
  review.coordinationReturnable = false
  review.verifyBridge = undefined
  if (review.previousWorkerId) throw new WorkerHandInUnavailableError(reason)
}

/** One exact native session in one provider environment through every attempt and round. */
export function bindManagedWorkerSource(
  review: ManagedWorkerReview,
  source: ManagedWorkerBinding['source'],
): void {
  const prior = review.binding.source
  if (
    prior &&
    (source?.provider !== prior.provider ||
      source.environmentId !== prior.environmentId ||
      source.sessionId !== prior.sessionId)
  )
    loseManagedWorkerContinuity(
      review,
      'the original managed worker environment or session changed',
    )
  else if (source && !prior)
    review.binding.source = {
      provider: source.provider,
      environmentId: source.environmentId,
      sessionId: source.sessionId,
    }
}

/** A previous round can finish cleanup after transfer. Only the current holder can delete
 * the provider's revision. Once final cleanup starts, a competing wake cannot reclaim it. */
export function claimManagedWorkerCredential(
  review: ManagedWorkerReview,
  state: DriverSessionState,
  owner: symbol,
): void {
  const binding = review.binding
  if (binding.credentialReleased)
    throw new WorkerHandInUnavailableError('the managed worker coordination grant was released')
  binding.credentialOwner = owner
  const secrets = (binding.secrets ??= new Map())
  state.coordinationSecrets = secrets
  review.coordinationReturnable = false
  review.releaseCredential = async () => {
    if (binding.credentialOwner !== owner) return
    binding.credentialReleased = true
    await Promise.all([...secrets.values()].map((secret) => secret.release()))
  }
}

export function managedReviewTask(task: unknown): string {
  return [
    taskToPrompt(task),
    '',
    'All helpers from your previous round have ended. Their worker IDs belong to that closed round.',
    'Use this round’s tools and budget for the requested revision and hand in its result.',
  ].join('\n')
}

/** One registry per parent seat: siblings can share a profile, and a different manager cannot
 * claim a hand-in by presenting a matching name or backend session string. */
export function managedWorkerReviews() {
  const handIns = new Map<string, { authorization: string; binding: ManagedWorkerBinding }>()
  return (
    env: WorkerTreeEnv,
    admitted: AdmittedSpawn,
    context: WorkerSpawnContext,
    ownerId: string,
    eligible: boolean,
  ): ManagedWorkerReview | undefined => {
    const { options, managerBackend } = env.setup
    const register = context[reviewableWorker]
    const profileDigest = admitted.childExecution.identity.profileDigest
    const resume = context.continuity === 'resume' ? context.resume : undefined
    const prior = resume && handIns.get(resume.ofWorker)
    const harness = agentHarness(admitted.authorized.harness)
    const sdk =
      managerBackend?.backend === 'provider' ? dedicatedReviewSandbox(managerBackend) : undefined
    const supported =
      eligible &&
      profileDigest !== undefined &&
      register !== undefined &&
      harness !== undefined &&
      harnessResumesConversation(harness) &&
      !options.resolveDriveHarness &&
      !options.driveHarness &&
      (managerBackend?.backend === 'bridge' || sdk !== undefined)
    // A revision changes the task and reservation. The authorized profile, candidate and product
    // attribution still name the work whose files and conversation can be opened.
    const authorization = canonicalCandidateDigest({
      profileDigest: profileDigest ?? null,
      execution: admitted.childExecution.ref ?? null,
    })
    if (
      context.continuity === 'resume' &&
      (!supported || !resume?.handIn || prior?.authorization !== authorization)
    ) {
      throw new WorkerHandInUnavailableError(
        'the managed worker has no retained hand-in for this authorized profile and scope',
      )
    }
    if (!supported) return undefined
    const binding = prior?.binding ?? {
      sessionOwnerId: externalExecutionId('supervised-manager', {
        runNamespace: env.setup.runNamespace,
        ownerId,
      }),
    }
    return {
      binding,
      sessionOwnerId: binding.sessionOwnerId,
      ...(resume ? { previousWorkerId: resume.ofWorker } : {}),
      ...(sdk && managerBackend?.backend === 'provider'
        ? {
            reviewSandbox: sdk,
            paths: managerBackend.defaults?.retain?.paths,
            rootCleanupBackend: {
              provider: resolveAgentEnvironmentProvider(
                managerBackend.provider,
                managerBackend.registry,
              ),
              sandbox: sdk,
            },
          }
        : {}),
      register(workerId, verify) {
        if (resume) handIns.delete(resume.ofWorker)
        handIns.set(workerId, { authorization, binding })
        register(verify)
      },
    }
  }
}
