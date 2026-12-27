import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import type { WorkerSpawnContext } from '../../mcp/tools/coordination-contracts'
import { reviewableWorker } from '../../mcp/tools/coordination-contracts'
import { agentHarness, harnessResumesConversation } from '../harness-role'
import type { BridgeWorkerHandIn } from './bridge-transport'
import type { DriverSessionState } from './supervise-driver-session'
import { WorkerHandInUnavailableError } from './retained-executor'
import type { ProviderSeam } from './runtime-seams'
import type { AdmittedSpawn, WorkerTreeEnv } from './spawn-admission'
import { externalExecutionId } from './supervise-identity'
import { taskToPrompt } from './task-prompt'

/** The physical/native binding shared only by rounds of the same supervised worker. */
export interface ManagedWorkerBinding {
  readonly sessionOwnerId: string
  bridge?: BridgeWorkerHandIn
  /** The provider and seat that actually ran, including how the next listener can renew its grant. */
  authority?: string
  credentialOwner?: symbol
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
  coordinationReturnable?: boolean
  verifyBridge?: (signal: AbortSignal) => Promise<void>
  releaseCredential?: () => Promise<void>
  register(workerId: string, verify: (signal: AbortSignal) => Promise<void>): void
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
    const supported =
      eligible &&
      profileDigest !== undefined &&
      register !== undefined &&
      harness !== undefined &&
      harnessResumesConversation(harness) &&
      !options.resolveDriveHarness &&
      !options.driveHarness &&
      (managerBackend?.backend === 'bridge' ||
        (managerBackend?.backend === 'provider' && managerBackend.reviewSandbox !== undefined))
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
      ...(managerBackend.backend === 'provider'
        ? { reviewSandbox: managerBackend.reviewSandbox, paths: managerBackend.defaults?.retain?.paths }
        : {}),
      register(workerId, verify) {
        if (resume) handIns.delete(resume.ofWorker)
        handIns.set(workerId, { authorization, binding })
        register(verify)
      },
    }
  }
}
