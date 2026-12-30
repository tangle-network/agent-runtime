import { randomUUID } from 'node:crypto'
import type { AgentExactRunControlRef, AgentProfile } from '@tangle-network/agent-interface'
import {
  agentProfileSchema,
  canonicalAgentProfileDigest,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import { ValidationError } from '../../errors'
import type { MakeWorkerAgent, WorkerSpawnContext } from '../../mcp/tools/coordination-contracts'
import { reviewableWorker } from '../../mcp/tools/coordination-contracts'
import { recordValue } from '../../record-value'
import { agentHarness, harnessResumesConversation } from '../harness-role'
import { type BridgeWorkerHandIn, bridgeWorkerHandInCheck } from './bridge-transport'
import { type DeliverableSpec, gateFactoryOnDeliverable } from './completion-gate'
import { profileBridgeWireModel, profileProviderModel } from './model-policy'
import {
  NoSessionToReopenError,
  type RetainedExecutorContext,
  retainedExecutorContext,
  retainedExecutorSeamKey,
  WorkerHandInUnavailableError,
} from './retained-executor'
import {
  bindReusableExecutorExecutionId,
  bridgeRuntimeAttachmentsKey,
  captureReusableExecutorConfig,
  createExecutor,
  type ExecutorConfig,
} from './runtime'
import { externalExecutionId } from './supervise-identity'
import {
  assertBackendProfileMaterialization,
  assertBridgeProfileMaterializes,
} from './supervise-profile-admission'
import { peerMailMcpAlias, peerMailRuntimeAttachment } from './supervise-runtime-attachments'
import type { Agent, AgentSpec, ExecutorContext, SpawnModelSubstitution } from './types'
import { WORKER_TRACE_PROPAGATION } from './worker-trace'

/**
 * Build the worker seam from a backend (WHERE workers run) + an optional completion oracle (the
 * deliverable check that makes "settled ⟺ delivered" true — the guard against "ran but didn't
 * deliver"). The ONE place a backend becomes a spawnable worker.
 *
 * `seams` exists because this path builds the leaf executor EAGERLY and hands it back as a BYO
 * `executorSpec.executor`. The registry resolves a BYO executor without ever consulting the
 * per-child `ExecutorContext` the `Scope` seeds, so anything the scope would have supplied is
 * invisible here and has to be passed in. It is a FUNCTION because it is resolved once per worker
 * construction, so a caller may hand back something the run only learns later — which is exactly how
 * `supervise()` gives a traced run's workers their trace context without ordering the span recorder
 * ahead of the worker seam.
 *
 * A verified resume (`resume.handIn`) requires the exact session and workspace of a settled
 * hand-in. Scope owns the stopped provider sandbox. A Bridge worker verifies the external session's
 * actual native mapping and working directory, once more before a steered round starts. Any other
 * resume reopens the earlier worker's session by its id, unverified: a Bridge session id is the
 * harness conversation key, and a provider worker gets a new environment, so a provider refuses it
 * to a manager that asked by name (`resume.demand`). These bindings expire with the process that
 * supervised the worker.
 */
export function workerFromBackend(
  backend: ExecutorConfig,
  deliverable?: DeliverableSpec<unknown>,
  seams?: () => Readonly<Record<string, unknown>>,
): MakeWorkerAgent {
  const make = workerWithDeliverable(backend, seams)
  return (profile, context) => make(profile, context, deliverable)
}

/** One run shares session bindings across all per-assignment deliverable checks. */
export function workerWithDeliverable(
  backend: ExecutorConfig,
  seams?: () => Readonly<Record<string, unknown>>,
) {
  const capturedBackend = captureReusableExecutorConfig(backend, 'workerFromBackend')
  const unscopedNamespace = randomUUID()
  let unscopedOrdinal = 0
  const handIns = new Map<string, WorkerHandInBinding>()
  const sessions = new Map<string, string>()
  return (
    rawProfile: AgentProfile,
    spawnContext: WorkerSpawnContext | undefined,
    deliverable?: DeliverableSpec<unknown>,
  ): ReturnType<MakeWorkerAgent> => {
    const parsed = agentProfileSchema.safeParse(rawProfile)
    if (!parsed.success) {
      throw new ValidationError(`workerFromBackend: invalid AgentProfile: ${parsed.error.message}`)
    }
    const profile = parsed.data
    const digest = canonicalAgentProfileDigest(profile)
    // Resolved BEFORE any worker exists, so a resume this seam cannot honor fails the spawn
    // itself and the kernel never ledgers a `continuity: 'resume'` stamp for it.
    const prior = priorWorkerHandIn(capturedBackend, spawnContext, handIns, digest)
    const resumeSessionId =
      prior === undefined ? reopenedSession(capturedBackend, spawnContext, sessions) : undefined
    assertBackendProfileMaterialization(profile, capturedBackend, 'workerFromBackend')
    assertBridgeProfileMaterializes(profile, capturedBackend, 'workerFromBackend')
    const name = profile.name ?? 'worker'
    // A Scope assignment is stable across reconstruction. Direct callers that omit that context
    // still get isolation, but only Scope-backed calls claim durable external-session recovery.
    const assignmentId =
      spawnContext?.assignmentId ?? `unscoped:${unscopedNamespace}:${unscopedOrdinal++}`
    // Scoped by the spawning manager: ordinals restart under every manager, so an unscoped id would
    // map worker 1 of every run to one bridge session. A replay re-derives the same ids.
    const executionScope = spawnContext?.parentNodeId
    const boundBackend = bindReusableExecutorExecutionId(
      capturedBackend,
      (capturedBackend.backend === 'bridge' ? (prior?.sessionId ?? resumeSessionId) : undefined) ??
        externalExecutionId('supervised-worker', {
          assignmentId,
          ...(executionScope === undefined ? {} : { scope: executionScope }),
        }),
    )
    const boundSessionId = boundBackend.backend === 'bridge' ? boundBackend.sessionId : undefined
    // Before the executor exists: peer mail on a backend that cannot deliver it fails the spawn.
    const peerMailAttachment = peerMailRuntimeAttachment(profile, capturedBackend, spawnContext)
    if (
      spawnContext?.peerMailUrl &&
      boundBackend.backend === 'provider' &&
      Object.hasOwn(boundBackend.defaults?.runtimeAttachments?.mcp ?? {}, peerMailMcpAlias)
    ) {
      throw new ValidationError(
        'workerFromBackend: provider defaults contain the reserved peer-mail attachment alias',
      )
    }
    const sizedBackend =
      spawnContext?.resources !== undefined && boundBackend.backend === 'provider'
        ? {
            ...boundBackend,
            defaults: {
              ...boundBackend.defaults,
              resources: { ...boundBackend.defaults?.resources, ...spawnContext.resources },
            },
          }
        : boundBackend
    const leafBackend =
      spawnContext?.peerMailUrl && sizedBackend.backend === 'provider'
        ? {
            ...sizedBackend,
            // A reviewable worker keeps the retained provider executor. It mounts peer mail
            // on the native turn and can stop its sandbox between returned assignments.
            ...(sizedBackend.reviewSandbox ? {} : { steering: sizedBackend.steering ?? {} }),
            defaults: {
              ...(sizedBackend.defaults ?? {}),
              runtimeAttachments: {
                ...(sizedBackend.defaults?.runtimeAttachments ?? {}),
                mcp: {
                  ...(sizedBackend.defaults?.runtimeAttachments?.mcp ?? {}),
                  [peerMailMcpAlias]: { transport: 'http' as const, url: spawnContext.peerMailUrl },
                },
              },
            },
          }
        : sizedBackend
    // An analyst run grades a worker: the worker's validator and deliverable never grade it (#1775).
    const analyst = spawnContext?.analyst !== undefined
    const onReviewable =
      !analyst &&
      profile.harness &&
      agentHarness(profile.harness) &&
      harnessResumesConversation(profile.harness)
        ? spawnContext?.[reviewableWorker]
        : undefined
    if (prior && !onReviewable)
      throw new WorkerHandInUnavailableError(
        'worker resume requires the supervising manager’s hand-in capability',
      )
    // The same SDK client stops and resumes this dedicated provider's exact sandbox. Its own
    // retention bound clears a stopped generation if the manager process is lost before join.
    const reviewBackend =
      leafBackend.backend === 'provider' && leafBackend.reviewSandbox && onReviewable
        ? {
            ...leafBackend,
            defaults: {
              ...leafBackend.defaults,
              deleteAfterStoppedMs:
                leafBackend.defaults?.deleteAfterStoppedMs ?? 24 * 60 * 60 * 1000,
            },
          }
        : leafBackend
    const rawFactory = createExecutor(
      analyst && 'validator' in reviewBackend
        ? { ...reviewBackend, validator: undefined }
        : reviewBackend,
    )
    const baseFactory =
      deliverable && !analyst ? gateFactoryOnDeliverable(rawFactory, deliverable) : rawFactory
    // Carry the configured factory into Scope. It is built only AFTER reservation with the real
    // child signal/context, so a rejected or already-completed keyed spawn creates no executor.
    const executorFactory = (spec: AgentSpec, ctx: ExecutorContext) => {
      const workerId = ctx.node?.nodeId
      if (boundSessionId !== undefined && workerId !== undefined)
        sessions.set(workerId, boundSessionId)
      const register =
        workerId && onReviewable
          ? (
              binding: Omit<WorkerHandInBinding, 'profileDigest'>,
              check: (signal: AbortSignal) => Promise<void>,
            ) => {
              handIns.set(workerId, { ...binding, profileDigest: digest })
              onReviewable(check)
            }
          : undefined
      // Caller-supplied seams sit UNDER the per-child seams the Scope seeds, so the scope's
      // recursion and trace context always win on a key collision. The peer-mail attachment sits
      // ABOVE both: it is Runtime-owned, minted by the coordination layer for this exact spawn,
      // and nothing a caller passes may replace the endpoint a sibling's identity is bound to.
      const extraSeams = seams?.()
      const seamsForChild =
        extraSeams === undefined &&
        (peerMailAttachment === undefined || boundBackend.backend === 'provider')
          ? ctx.seams
          : {
              ...extraSeams,
              ...ctx.seams,
              ...(peerMailAttachment === undefined || boundBackend.backend === 'provider'
                ? {}
                : {
                    [bridgeRuntimeAttachmentsKey]: {
                      ...recordValue(ctx.seams[bridgeRuntimeAttachmentsKey]),
                      ...peerMailAttachment,
                    },
                  }),
            }
      const childContext = seamsForChild === ctx.seams ? ctx : { ...ctx, seams: seamsForChild }
      if (prior && (!register || !retainedExecutorContext(childContext)))
        throw new WorkerHandInUnavailableError(
          'worker resume requires the scope that holds its original assignment',
        )
      if (boundBackend.backend === 'bridge' && boundSessionId && profile.harness && register) {
        const retained = retainedExecutorContext(childContext)
        if (!retained) return baseFactory(spec, childContext)
        const checkBridgeHandIn = bridgeWorkerHandInCheck({
          seam: boundBackend,
          sessionId: boundSessionId,
          harness: profile.harness,
          prior: prior?.bridge,
          steered: spawnContext?.resume?.demand === 'steer',
          onReviewable: (bridge, check) => register({ sessionId: boundSessionId, bridge }, check),
          onUnavailable: async (reason) => {
            const evidence = { kind: 'hand-in-unavailable', reason }
            await retained.onEvidence?.(evidence, 'hand-in-unavailable').catch(() => undefined)
          },
        })
        return baseFactory(spec, {
          ...childContext,
          seams: {
            ...childContext.seams,
            [retainedExecutorSeamKey]: { ...retained, checkBridgeHandIn },
          },
        })
      }
      return baseFactory(
        spec,
        providerResumeContext(
          childContext,
          boundBackend,
          prior,
          register
            ? (previousRun, check) =>
                register({ sessionId: previousRun.sessionId, previousRun }, check)
            : undefined,
          spawnContext?.peerMailUrl !== undefined,
          resumeSessionId,
          sessions,
        ),
      )
    }
    const spec: AgentSpec = {
      profile,
      harness: null,
      executorFactory,
      ...(spawnContext?.execution ? { execution: spawnContext.execution } : {}),
    }
    return { name, act: async () => '', executorSpec: spec } as Agent<unknown, unknown> & {
      executorSpec: AgentSpec
    }
  }
}

interface WorkerHandInBinding {
  readonly sessionId: string
  readonly profileDigest: string
  readonly bridge?: BridgeWorkerHandIn
  readonly previousRun?: AgentExactRunControlRef
}

/** Only Scope's handover can authorize another dispatch on the stopped provider filesystem. */
function providerResumeContext(
  ctx: ExecutorContext,
  backend: ExecutorConfig,
  prior: WorkerHandInBinding | undefined,
  onReviewable: RetainedExecutorContext['onReviewable'],
  peerMail: boolean,
  resumeSessionId: string | undefined,
  sessions: Map<string, string>,
): ExecutorContext {
  if (backend.backend !== 'provider') return ctx
  const retention = retainedExecutorContext(ctx)
  if (
    prior &&
    (!prior.previousRun ||
      !retention?.handIn ||
      retention.priorSession?.sessionId !== prior.sessionId ||
      !sameAgentRunControlRef(retention.handIn.previousRun, prior.previousRun) ||
      retention.handIn.previousRun.environmentId !== retention.priorSession.environmentId)
  )
    throw new WorkerHandInUnavailableError(
      'the original worker no longer holds its stopped hand-in',
    )
  const workerId = ctx.node?.nodeId
  if (retention === undefined || workerId === undefined) return ctx
  return {
    ...ctx,
    seams: {
      ...ctx.seams,
      [retainedExecutorSeamKey]: {
        ...retention,
        ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
        // A provider worker's session is known only once its environment is admitted.
        onAdmission: async (admission: Parameters<typeof retention.onAdmission>[0]) => {
          await retention.onAdmission(admission)
          if (admission.phase === 'environment') sessions.set(workerId, admission.sessionId)
        },
        ...(backend.reviewSandbox && peerMail ? { peerMailboxMounted: true } : {}),
        ...(backend.reviewSandbox ? { reviewSandbox: backend.reviewSandbox, onReviewable } : {}),
      },
    },
  }
}

function priorWorkerHandIn(
  backend: ExecutorConfig,
  context: WorkerSpawnContext | undefined,
  handIns: ReadonlyMap<string, WorkerHandInBinding>,
  digest: string,
): WorkerHandInBinding | undefined {
  if (context?.continuity !== 'resume' || !context.resume?.handIn) return undefined
  const prior = handIns.get(context.resume.ofWorker)
  if (!prior || (backend.backend === 'bridge' && !prior.bridge))
    throw new WorkerHandInUnavailableError(
      'workerFromBackend: the original workspace and conversation are unavailable',
    )
  if (prior.profileDigest !== digest)
    throw new WorkerHandInUnavailableError(
      'the authorized profile differs from the original hand-in',
    )
  return prior
}

/**
 * The earlier session an unverified resume reopens, or `undefined` for a fresh or verified spawn.
 * Every refusal throws before a worker exists, so no spawn is recorded as a resume of a session
 * this seam never bound.
 */
function reopenedSession(
  backend: ExecutorConfig,
  context: WorkerSpawnContext | undefined,
  sessions: ReadonlyMap<string, string>,
): string | undefined {
  if (context?.continuity !== 'resume') return undefined
  const { resume } = context
  if (resume?.demand && backend.backend === 'provider')
    throw new WorkerHandInUnavailableError(providerResumeRefusal)
  const session = resume && sessions.get(resume.ofWorker)
  if (session !== undefined) return session
  const Refusal = resume?.demand ? WorkerHandInUnavailableError : NoSessionToReopenError
  throw new Refusal(
    `This process holds no ${backend.backend} session of the earlier worker. ` +
      'Start a fresh worker and give it what it needs from this handoff.',
  )
}

/** Why a provider refuses to resume by name, and what the manager can do. */
export const providerResumeRefusal =
  "The earlier worker's files ended with its environment, so a reopened session would start " +
  'without them. Start a fresh worker instead: omit continuity, and put the assignment, result ' +
  'and files this handoff names in its task or in profile.resources.files. steer_agent can ' +
  'return work to the same files only while Runtime still holds the finished worker, which ' +
  'needs a host that sets backend.reviewSandbox.'

/**
 * The `trace-unpropagated` declaration for a worker backend, or `undefined` when the backend HAS a
 * propagation channel. The census (`WORKER_TRACE_PROPAGATION`) says WHETHER a backend propagates;
 * this maps the non-propagating arms to WHY: `router`/`router-tools`/`provider` have no worker
 * process to inherit an environment, `cli-worktree` has a worker but no environment channel
 * through its transport.
 */
export function workerTraceUnpropagatedDeclaration(
  backend: ExecutorConfig['backend'],
): { backend: string; reason: 'no-env-channel' | 'no-worker-process' } | undefined {
  if (WORKER_TRACE_PROPAGATION[backend]) return undefined
  const reason =
    backend === 'router' || backend === 'router-tools' || backend === 'provider'
      ? ('no-worker-process' as const)
      : ('no-env-channel' as const)
  return { backend, reason }
}

/**
 * The route a spawn authorization replaced, when the parent authored part of it. Only a part the
 * parent named counts: authorization filling an omitted harness or provider is not a substitution.
 */
export function spawnModelSubstitution(
  authored: AgentProfile,
  authorized: AgentProfile,
): SpawnModelSubstitution | undefined {
  const harness = agentHarness(authored.harness)
  const provider = authored.model?.provider?.trim() || undefined
  const model = profileProviderModel(authored)
  if (model === undefined) return undefined
  const changed =
    (harness !== undefined && harness !== agentHarness(authorized.harness)) ||
    (provider !== undefined && provider !== authorized.model?.provider?.trim()) ||
    model !== profileProviderModel(authorized)
  if (!changed) return undefined
  return Object.freeze({
    requested: profileBridgeWireModel(authored) ?? model,
    ran: profileBridgeWireModel(authorized) ?? 'unspecified',
  })
}

/** The worker agent with the substitution on its spec, which Scope journals on `spawned`. */
export function withModelSubstitution<A>(
  agent: A,
  substitution: SpawnModelSubstitution | undefined,
): A {
  if (substitution === undefined) return agent
  const spec = (agent as { executorSpec?: AgentSpec }).executorSpec
  if (spec === undefined) return agent
  return { ...agent, executorSpec: { ...spec, modelSubstitution: substitution } }
}
