import type { AgentProfile } from '@tangle-network/agent-interface'
import {
  type ProfileMaterializationContract,
  promptModelProfileMaterialization,
} from '../../agent/profile-materialization'
import { ValidationError } from '../../errors'
import type { MakeWorkerAgent, WorkerSpawnContext } from '../../mcp/tools/coordination-contracts'
import { driverChild, isDriverSpec } from './driver-executor'
import { runtimeFlowBrain } from './flow-brain'
import { createFlowRun, flowOfSubtask, routeFlowOf } from './graph-flow'
import { graphSubtaskOf } from './graph-topology'
import { machineBoundDrives } from './machine-wait'
import { buildNestedManagerDeps, type ManagedChild, type OwnFlow } from './nested-manager-deps'
import { registerRetainedExecutorPreparation } from './retained-executor'
import { createExecutor, type ExecutorConfig } from './runtime'
import {
  type AdmittedSpawn,
  admitSpawn,
  type ParentSeat,
  type WorkerTreeEnv,
} from './spawn-admission'
import { graphSubtaskOutput } from './supervise-graph-subtasks'
import {
  childCoordinationOwner,
  freezeDetached,
  workerAssignmentNamespace,
} from './supervise-identity'
import {
  assertBridgeProfileMaterializes,
  assertProfileContract,
  isExternalSupervisor,
} from './supervise-profile-admission'
import { withModelSubstitution, workerFromBackend } from './supervise-worker-backend'
import {
  ownSubmissionDeliverable,
  providerVisibleProfile,
  supervisorAgent,
  supervisorAgentWithTestBrain,
} from './supervisor-agent'
import type { Agent, AgentSpec } from './types'

/** The factory that spawns the children of one parent seat, leaf or managed. */
export function recursiveWorkerFactoryFor(env: WorkerTreeEnv, seat: ParentSeat): MakeWorkerAgent {
  const makeRecursiveWorker = (
    authoredProfile: AgentProfile,
    spawnContext: WorkerSpawnContext | undefined,
    recovering = false,
  ): ReturnType<MakeWorkerAgent> => {
    if (!spawnContext) {
      throw new ValidationError('supervise: backend-derived workers require spawn context')
    }
    const admitted = admitSpawn(env, seat, authoredProfile, spawnContext, recovering)
    if (admitted.workerKind === 'leaf')
      return leafWorker(env, seat, admitted, spawnContext, recovering)
    // Only a leaf executor can be decided around; a derive node never runs unmemoized silently.
    const name = admitted.authorized.name ?? ''
    if (seat.depth === 1 && env.setup.options.deriveNodes?.names.includes(name))
      throw new ValidationError(
        `runGraph: derive node ${name} runs as a managed node (coordination tools or execution seats); derive memoizes leaf nodes only`,
      )
    return managedWorker(env, seat, admitted, spawnContext)
  }
  registerRecovery(env, makeRecursiveWorker)
  return makeRecursiveWorker
}

function leafWorker(
  env: WorkerTreeEnv,
  seat: ParentSeat,
  admitted: AdmittedSpawn,
  spawnContext: WorkerSpawnContext,
  recovering: boolean,
): ReturnType<MakeWorkerAgent> {
  const leaf = selectedLeaf(env, seat, admitted, spawnContext, recovering)
  const deriveNodes = env.setup.options.deriveNodes
  // A derive node of the run's own flow memoizes through the ledger. A recovered execution
  // reattaches to the work already running instead of replaying or claiming a key.
  return deriveNodes !== undefined &&
    !recovering &&
    seat.depth === 1 &&
    deriveNodes.names.includes(admitted.authorized.name ?? '')
    ? deriveNodes.wrap(leaf, admitted.authorized, spawnContext)
    : leaf
}

function selectedLeaf(
  env: WorkerTreeEnv,
  seat: ParentSeat,
  admitted: AdmittedSpawn,
  spawnContext: WorkerSpawnContext,
  recovering: boolean,
): ReturnType<MakeWorkerAgent> {
  const { options, deliverable, runNamespace } = env.setup
  const { childDeliverable } = admitted
  // A check node of the run's own flow runs its command for routes, map joins and recovery.
  const name = admitted.authorized.name ?? ''
  if (
    options.checkNodes?.names.includes(name) &&
    seat.depth === 1 &&
    (recovering || spawnContext.route?.node === name || spawnContext.map?.role === 'join')
  )
    return options.checkNodes.leaf(admitted.authorized, admitted.authorizedContext)
  // A check node of a maps item graph runs the same way under that graph's own manager. Every
  // item runs the same keys, so the receipt is bound to this manager's assignment namespace.
  const nestedCheck =
    seat.depth > 1 && options.checkNodes?.nestedLeaf !== undefined
      ? seat.graph?.checkOf(name)
      : undefined
  if (
    nestedCheck !== undefined &&
    options.checkNodes?.nestedLeaf !== undefined &&
    (recovering || spawnContext.route?.node === name || spawnContext.map?.role === 'join')
  )
    return options.checkNodes.nestedLeaf(
      nestedCheck,
      admitted.authorized,
      Object.freeze({
        ...admitted.authorizedContext,
        assignmentId: workerAssignmentNamespace(
          runNamespace,
          seat.parentOwnerId,
          spawnContext.assignmentId,
        ),
      }),
    )
  if (childDeliverable !== deliverable && !options.backend) {
    throw new ValidationError(
      'supervise: resolveDeliverable selected a per-spawn deliverable but there is no backend to derive that leaf from; makeLeafAgent owns its own completion check',
    )
  }
  const makeSelectedLeaf =
    childDeliverable === deliverable
      ? env.makeLeaf
      : workerFromBackend(options.backend as ExecutorConfig, childDeliverable)
  return withModelSubstitution(
    makeSelectedLeaf(
      admitted.authorized,
      Object.freeze({
        ...admitted.authorizedContext,
        assignmentId: workerAssignmentNamespace(
          runNamespace,
          seat.parentOwnerId,
          spawnContext.assignmentId,
        ),
      }),
    ),
    admitted.modelSubstitution,
  )
}

/** A coordinating child: a nested manager under the run's authority, wrapped as a driver node. */
function managedWorker(
  env: WorkerTreeEnv,
  seat: ParentSeat,
  admitted: AdmittedSpawn,
  spawnContext: WorkerSpawnContext,
): ReturnType<MakeWorkerAgent> {
  const { options, journal } = env.setup
  const { authorized, childExecution } = admitted
  const ownerId = childCoordinationOwner(
    seat.parentOwnerId,
    childExecution.identity,
    spawnContext,
    seat.depth,
  )
  const { ownGraph, subtreeGraph, ownFlow, perWorker } = subtreeOf(
    env,
    seat,
    authorized,
    spawnContext,
  )
  // A manager, a graph node included, settles on its own accepted submission and its result
  // goes to the assigning manager; the run's check judges the run's result, never a child's narrower
  // assignment. A deliverable `resolveDeliverable` chose still applies; a run with no check gives
  // its non-graph children none.
  const ownSubmission =
    admitted.workerKind === 'manager' &&
    admitted.selectedDeliverable === undefined &&
    (subtreeGraph !== undefined || env.setup.deliverable !== undefined)
  const driveHarness = admitDriverSeat(env, seat, admitted, spawnContext, ownerId)
  const rootPeerOwner = options.peerAudit
    ? seat.depth === 1
      ? ownerId
      : seat.peerRootOwnerId
    : undefined
  const child: ManagedChild = {
    env,
    seat,
    admitted,
    spawnContext,
    ownerId,
    rootPeerOwner,
    childFactory: recursiveWorkerFactoryFor(env, {
      parent: authorized,
      parentIdentity: childExecution.identity,
      depth: seat.depth + 1,
      parentOwnerId: ownerId,
      analystLineage:
        seat.analystLineage ||
        spawnContext.analyst !== undefined ||
        spawnContext.assignmentId.startsWith('analyst:'),
      peerRootOwnerId: rootPeerOwner,
      graph: subtreeGraph,
    }),
    driveHarness,
    subtreeGraph,
    ownFlow,
    ...(perWorker === undefined ? {} : { perWorker }),
    managerDeliverable: ownSubmission ? ownSubmissionDeliverable : admitted.childDeliverable,
    acceptedSubmission: false,
    unassessedOutput: false,
  }
  const deps = buildNestedManagerDeps(child)
  const nested =
    ownFlow === undefined
      ? supervisorAgent(authorized, deps)
      : supervisorAgentWithTestBrain(authorized, {
          ...deps,
          brain: runtimeFlowBrain(),
          routeFlow: ownFlow.route,
          finalizer: ownFlow.run.finalizer,
          // A flow root's wake batches nothing for a decision.
          wake: { debounceMs: 0, ...options.wake },
        })
  if (driveHarness !== undefined && machineBoundDrives.has(driveHarness))
    machineBoundDrives.add(nested)
  return withModelSubstitution(
    driverChild(
      authorized,
      nested,
      journal,
      childExecution.ref,
      () => child.acceptedSubmission,
      env.recoveryFactories.get(child.childFactory),
      () => child.unassessedOutput || ownFlow?.run.unassessedOutput() === true,
      admitted.workerKind === 'managed-leaf'
        ? {
            deliverable: admitted.childDeliverable,
            verdict: () => driveHarness?.resultArtifact?.()?.verdict,
          }
        : undefined,
      ownGraph ? (out) => graphSubtaskOutput(ownGraph, out, ownFlow?.run.failure) : undefined,
    ),
    admitted.modelSubstitution,
  )
}

/**
 * The root of a `run_graph` subtask carries its graph's topology, and its subtree runs under that
 * graph's layer. A node inside a graph cannot start another (pinning refuses it, recovery cannot
 * add one); the one exception is a `maps` edge whose item is a graph, which pinning admitted with
 * exactly that topology.
 */
function subtreeOf(
  env: WorkerTreeEnv,
  seat: ParentSeat,
  authorized: AgentProfile,
  spawnContext: WorkerSpawnContext,
) {
  const subtask = graphSubtaskOf(authorized)
  if (subtask !== undefined && seat.graph !== undefined && spawnContext.map === undefined) {
    throw new ValidationError(
      'supervise: a node of a graph cannot start another graph; add the work as nodes',
    )
  }
  const own = subtask === undefined ? undefined : env.graphOverlayFor(subtask)
  const ownGraph = own?.overlay
  // A flow subtask runs under Runtime's flow root, as `runGraph` runs a flow: its brain makes
  // no model call, and its routes decide every spawn. Inside a maps item the item value is
  // the task of every `{ item: true }` entry.
  const ownFlow: OwnFlow | undefined =
    own?.validated.flow === undefined
      ? undefined
      : {
          run: createFlowRun(own.overlay.nodeOfWorker),
          route: flowOfSubtask(
            routeFlowOf(own.validated),
            spawnContext.map === undefined ? undefined : { item: spawnContext.task },
          ),
        }
  return { ownGraph, subtreeGraph: ownGraph ?? seat.graph, ownFlow, perWorker: subtask?.perWorker }
}

/** Resolve the driver harness an external manager needs and check the profile contract it runs under. */
function admitDriverSeat(
  env: WorkerTreeEnv,
  seat: ParentSeat,
  admitted: AdmittedSpawn,
  spawnContext: WorkerSpawnContext,
  ownerId: string,
) {
  const { authorized } = admitted
  const { runId, runNamespace, driveHarnessForOwner, driverMaterialization, managerBackend } =
    env.setup
  const driveHarness = isExternalSupervisor(authorized)
    ? driveHarnessForOwner(
        freezeDetached({
          runId,
          runNamespace,
          ownerId,
          depth: seat.depth,
          identity: admitted.childExecution.identity,
          assignmentId: spawnContext.assignmentId,
          profile: authorized,
          task: spawnContext.task,
        }),
      )
    : undefined
  if (isExternalSupervisor(authorized) && !driveHarness) {
    throw new ValidationError(
      `supervise: authored external supervisor profile.harness=${JSON.stringify(authorized.harness)} requires a local bridge, a provider with authenticated coordination.publicUrl and runtime MCP attachments, or an explicit driveHarness with reachable coordination transport`,
    )
  }
  assertProfileContract(
    authorized,
    isExternalSupervisor(authorized)
      ? (driverMaterialization as ProfileMaterializationContract)
      : promptModelProfileMaterialization,
    `supervise driver ${JSON.stringify(spawnContext.label)}`,
    true,
  )
  if (managerBackend) {
    assertBridgeProfileMaterializes(
      providerVisibleProfile(authorized),
      managerBackend,
      `supervise driver ${JSON.stringify(spawnContext.label)}`,
    )
  }
  return driveHarness
}

/** A retained provider run is rebuilt through this factory after a restart. */
function registerRecovery(
  env: WorkerTreeEnv,
  makeRecursiveWorker: (
    ...args: [...Parameters<MakeWorkerAgent>, recovering?: boolean]
  ) => ReturnType<MakeWorkerAgent>,
): void {
  const { options } = env.setup
  if (
    options.makeLeafAgent !== undefined ||
    options.backend?.backend !== 'provider' ||
    options.backend.steering
  ) {
    return
  }
  const factory = registerRetainedExecutorPreparation(
    createExecutor(options.backend),
    ({ spawned, profile, task }) => {
      if (!spawned.parent || !spawned.assignmentId || !spawned.identity) return undefined
      const execution = {
        ...(spawned.identity.candidateDigest
          ? { candidateDigest: spawned.identity.candidateDigest }
          : {}),
        ...(spawned.identity.correlation ? { correlation: spawned.identity.correlation } : {}),
      }
      const reconstructed = makeRecursiveWorker(
        profile,
        {
          assignmentId: spawned.assignmentId,
          parentNodeId: spawned.parent,
          budget: spawned.budget,
          task,
          label: spawned.label,
          ...(spawned.key === undefined ? {} : { key: spawned.key }),
          ...(spawned.goodWhen === undefined ? {} : { goodWhen: spawned.goodWhen }),
          ...(spawned.resources === undefined ? {} : { resources: spawned.resources }),
          execution,
        },
        true,
      )
      const spec = (reconstructed as Agent<unknown, unknown> & { executorSpec?: AgentSpec })
        .executorSpec
      if (!spec) return undefined
      if (!isDriverSpec(spec))
        return spec.executorFactory && { spec, factory: spec.executorFactory }
      // The run's registry builds a recovered managed worker as it built the first one, with the
      // check its result must pass.
      const resolved = env.setup.ctx.executors.resolve<unknown>(spec)
      if (!resolved.succeeded) throw new ValidationError(`supervise recovery: ${resolved.error}`)
      return { spec, factory: resolved.value }
    },
  )
  env.recoveryFactories.set(makeRecursiveWorker, factory)
}
