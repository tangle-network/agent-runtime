import { randomUUID } from 'node:crypto'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { ResourceRequestSchema } from '@tangle-network/agent-interface'
import { contentAddress } from '../../durable/content-address'
import { ValidationError } from '../../errors'
import type { Budget, Handle, Scope, Settled } from '../../runtime'
import { type GoodWhen, goodWhenOf } from '../../runtime/supervise/judgement'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import type { PeerMailbox } from '../../runtime/supervise/peer-mail'
import { coordinationProfileToolPrefix } from '../../runtime/supervise/provider-visible-profile'
import { scopeRetainedOwnerDepth } from '../../runtime/supervise/retained-owner-state'
import { scopeNodeReaders } from '../../runtime/supervise/scope-observation'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import { emptyPreflightCounts, spawnRefusalReason } from './coordination-budget'
import { fitDefaultBudget, mergeBudget } from './coordination-budget-override'
import type {
  CoordinationToolsOptions,
  ResolvedContinuity,
  ResourceRequest,
  SettledWorker,
  SpawnAdmission,
  WorkerSpawnContext,
} from './coordination-contracts'
import type { ContinuityMode } from './coordination-messages'
import { modelSubstitutionReport } from './coordination-model-attribution'
import type { WorkerActions } from './coordination-worker-actions'
import { admissionWaitReport } from './coordination-worker-observation'

type AdmissionDeps = {
  readonly opts: CoordinationToolsOptions
  readonly actions: WorkerActions
  readonly ledger: ReadonlyArray<SettledWorker>
  readonly liveWorkerCount: () => number
  readonly freeWorkerSlots: () => number | null
  readonly queuedWorkerCount: () => number
  readonly watchWorker: (id: string) => void
  readonly peerMail: () => PeerMailbox | undefined
  readonly projectSettled: (settled: Settled<unknown>, resumed?: boolean) => SettledWorker
}

/** The spawn bookkeeping one manager owns; every function below reads and writes it by reference. */
type AdmissionState = AdmissionDeps & {
  // Worker id → the AUTHORED profile name it was spawned from. The stable identity an
  // `AnalyzeOnSettleRoute` names (`to`/`over`): labels are the driver's free-text choice, while
  // the profile name is what a graph pins a node by. Recorded at spawn, dropped never (a settled
  // source can still be matched by `over` after it is gone).
  readonly profileNameByWorker: Map<string, string>
  // Assignment id → the worker spawned under it, which a child manager's question names.
  readonly workerByAssignment: Map<string, string>
  // Worker id → the live child Handle from its spawn. `Handle.abort` cascades to that child's
  // subtree and no sibling. A worker recovered after a restart has none: its scope aborts it. Entries
  // are never deleted (liveness is re-checked against the view at abort time); the map is
  // bounded by the run's spawn count, like `profileNameByWorker`.
  readonly liveHandles: Map<string, Handle<unknown>>
  // Worker id → what it was started with, so that a return of its work starts the same way.
  readonly startedAs: Map<string, StartedAs>
  // Finished worker id → the worker that goes on in its computer.
  readonly returnedAs: Map<string, string>
  // `Scope` advances its node/cursor ordinals on resume, but assignment identity belongs to this
  // manager. Seed it independently from durable evidence so a restarted manager never calls new
  // work `ordinal:0` when a prior process already used that assignment. Use the maximum rather
  // than the number of rows: journals can contain gaps, keyed assignments, and legacy/custom ids.
  readonly unkeyedAssignment: { next: number }
  readonly preflightCounts: ReturnType<typeof emptyPreflightCounts>
}

export function createSpawnAdmission(deps: AdmissionDeps) {
  const state: AdmissionState = {
    ...deps,
    profileNameByWorker: new Map(),
    workerByAssignment: new Map(),
    liveHandles: new Map(),
    startedAs: new Map(),
    returnedAs: new Map(),
    unkeyedAssignment: { next: nextUnkeyedAssignmentOrdinal(deps.opts.scope) },
    preflightCounts: emptyPreflightCounts(),
  }
  return {
    profileNameByWorker: state.profileNameByWorker,
    workerByAssignment: state.workerByAssignment,
    preflightCounts: state.preflightCounts,
    nodeForWorker: nodeForWorker.bind(null, state),
    workerRouteNames: workerRouteNames.bind(null, state),
    liveWorkerIdNamed: liveWorkerIdNamed.bind(null, state),
    resolveContinuity: resolveContinuity.bind(null, state),
    holdsKey: (key: string) => scopeNodeReaders.get(deps.opts.scope)?.holdsKey(key) === true,
    admitSpawn: admitSpawn.bind(null, state),
    returnWork: returnWork.bind(null, state),
    whyFinished: whyFinished.bind(null, state),
    goesOnAs: (workerId: string, profile: AgentProfile) =>
      goesOnAs(state, workerId, runningProfile(state, profile)),
    abortWorker: abortWorker.bind(null, state),
  }
}

function nodeForWorker({ opts }: AdmissionState, id: string) {
  const { scope } = opts
  const reader = scopeNodeReaders.get(scope)
  const current = reader ? reader.read(id) : scope.view.nodes.find((node) => node.id === id)
  return current ?? scope.resume?.view.nodes.find((node) => node.id === id)
}

// The names an analyst route may know a worker by. A named profile is the worker's route identity. The label is the driver's free text and
// defaults to the profile name, or 'worker' for an unnamed profile, so matching it for a named
// profile would make a route over a node named 'worker' cover every unlabelled worker. It names
// only a worker without a profile name.
function workerRouteNames(state: AdmissionState, workerId: string): Set<string> {
  const profileName = state.profileNameByWorker.get(workerId)
  if (profileName !== undefined) return new Set([profileName])
  const label = nodeForWorker(state, workerId)?.label
  return new Set(label === undefined ? [] : [label])
}

/** The LIVE worker a route destination names, by profile name first, label second. */
function liveWorkerIdNamed(
  { opts, profileNameByWorker }: AdmissionState,
  destination: string,
): string | undefined {
  const live = opts.scope.view.nodes.filter((node) => isLiveNodeStatus(node.status))
  return (
    live.find((node) => profileNameByWorker.get(node.id) === destination)?.id ??
    live.find((node) => node.label === destination)?.id
  )
}

// ── Continuity: how a spawn continues a node's prior work ──
// Node identity is the PROFILE NAME only (never the label): resume re-attaches to a specific
// prior session, and the label is the driver's free-text choice. All three reads are
// process-local by construction — `profileNameByWorker` records only this process's spawns —
// which is the documented resume boundary (a prior process's workers are not resume targets).
function liveWorkerForNode({ opts, profileNameByWorker }: AdmissionState, name: string) {
  return opts.scope.view.nodes.find(
    (node) => isLiveNodeStatus(node.status) && profileNameByWorker.get(node.id) === name,
  )?.id
}

function latestSettledWorkerForNode(
  { ledger, profileNameByWorker }: AdmissionState,
  name: string,
): string | undefined {
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    const worker = ledger[i] as SettledWorker
    if (profileNameByWorker.get(worker.id) === name) return worker.id
  }
  return undefined
}

function nodeSpawnCount({ profileNameByWorker }: AdmissionState, name: string): number {
  let count = 0
  for (const profileName of profileNameByWorker.values()) if (profileName === name) count += 1
  return count
}

/**
 * Resolve the EFFECTIVE continuity of one spawn: the per-call request wins, else the profile
 * name's declared default, else `'fresh'`. Every refusal is loud and actionable:
 *   - an EXPLICIT `'resume'` with no settled prior worker refuses (`resume-no-prior`) — the
 *     DECLARED default degrades to `'fresh'` instead, so a resume edge's first traversal is
 *     simply the first spawn;
 *   - resume while a prior worker of the node is still LIVE refuses (`resume-while-live`) —
 *     that is what steer is for, and the error says so;
 *   - resume under a semantic `key` refuses (`resume-with-key`) — a key makes an assignment
 *     run-once, resume explicitly runs the node again.
 */
function resolveContinuity(
  state: AdmissionState,
  requested: ContinuityMode | undefined,
  profileName: string | undefined,
  key: string | undefined,
): ResolvedContinuity {
  const declared =
    profileName === undefined ? 'fresh' : (state.opts.continuityByProfile?.[profileName] ?? 'fresh')
  const wantsResume = requested === 'resume' || (requested === undefined && declared === 'resume')
  if (!wantsResume) return { continuity: 'fresh' }
  if (profileName === undefined || profileName.length === 0) {
    return {
      error: 'resume-unnamed-profile',
      hint:
        'Resume targets a node by profile.name — the stable node identity — and this profile ' +
        'has none. Name the profile, or spawn fresh.',
    }
  }
  if (key !== undefined) {
    return {
      error: 'resume-with-key',
      hint:
        'A semantic key makes an assignment run-once (a completed key returns its committed ' +
        'result instead of running again); resume explicitly runs the node AGAIN. Drop the ' +
        'key to resume, or keep the key and spawn fresh.',
    }
  }
  const live = liveWorkerForNode(state, profileName)
  if (live !== undefined) {
    return {
      error: 'resume-while-live',
      hint:
        `Worker '${live}' on node '${profileName}' is still LIVE — resume re-attaches to a ` +
        'SETTLED session. To redirect the live worker, use steer_agent (that is the ' +
        "live-worker channel); to run a parallel sibling instead, pass continuity: 'fresh'.",
    }
  }
  const prior = latestSettledWorkerForNode(state, profileName)
  if (prior === undefined) {
    // The DECLARED default asked for resume-when-possible; with nothing to resume this is the
    // node's effective first spawn. Only an explicit per-call demand fails loud here.
    if (requested === undefined) return { continuity: 'fresh' }
    return {
      error: 'resume-no-prior',
      hint:
        `Node '${profileName}' has no settled prior worker in this process to resume — ` +
        'resume continues a FINISHED session. Spawn the node fresh first (omit continuity or ' +
        "pass 'fresh').",
    }
  }
  return {
    continuity: 'resume',
    resume: { ofWorker: prior, sequence: nodeSpawnCount(state, profileName) + 1 },
  }
}

/**
 * The ONE pre-journal point that may ask the backend a question: everything after it —
 * assignment, budget reservation, `Scope.spawn` — is synchronous and commits state.
 * Returns the refusal body, or `undefined` when the spawn may proceed.
 */
/** `spawn_worker`'s optional machine request, as the canonical resource request. */
function spawnResources(raw: unknown): ResourceRequest | undefined {
  if (raw === undefined) return undefined
  const parsed = ResourceRequestSchema.omit({ providerOptions: true }).strict().safeParse(raw)
  if (!parsed.success) {
    // Managers put the worker's files here; they belong in the profile, so say where.
    const content = ['files', 'skills', 'knowledge', 'inline', 'path', 'content'].filter(
      (key) => typeof raw === 'object' && raw !== null && key in raw,
    )
    throw new ValidationError(
      'spawn_worker resources is only the machine the worker runs on: { cpu, memoryMb, diskMb, gpu }' +
        (content.length === 0
          ? ''
          : `. ${content.join(', ')} ${content.length === 1 ? 'is' : 'are'} what the worker reads, which goes in profile.resources (files as profile.resources.files: [{ path, resource: { kind: "inline", name, path } }])`) +
        `: ${parsed.error.message}`,
    )
  }
  return detachedFrozen(parsed.data)
}

async function preflightRefusal(
  state: AdmissionState,
  effective: SpawnAdmission['profile'],
  spawn: { label: string; task: unknown; key: string | undefined; resources?: ResourceRequest },
): Promise<unknown> {
  const { opts } = state
  if (!opts.preflightSpawn) return undefined
  const { key, resources, ...rest } = spawn
  // The gate judges the profile that will RUN — the same one the spawn below uses (#1281).
  const refusal = await opts.preflightSpawn(effective, {
    ...rest,
    ...(key !== undefined ? { key } : {}),
    ...(resources !== undefined ? { resources } : {}),
  })
  if (!refusal) return undefined
  state.preflightCounts[refusal.cause] += 1
  return {
    error: 'preflight-refused' as const,
    reason: `the spawn pre-flight refused this profile (${refusal.cause}): ${refusal.detail}`,
    cause: refusal.cause,
    detail: refusal.detail,
    live: state.liveWorkerCount(),
    freeSlots: state.freeWorkerSlots(),
  }
}

type SpawnResult = ReturnType<Scope<unknown>['spawn']>

interface StartedAs {
  readonly input: SpawnAdmission
  /** The profile that ran. */
  readonly profile: AgentProfile
}

const keepsComputer = ({ opts }: AdmissionState, workerId: string): boolean =>
  scopeNodeReaders.get(opts.scope)?.returnable(workerId) === true

/** The profile that RUNS: a pinning layer resolves the authored stub to its canonical profile, and
 *  the pre-flight gate and the spawn see the SAME resolved profile (#1281). */
const runningProfile = ({ opts }: AdmissionState, profile: AgentProfile): AgentProfile =>
  opts.resolveSpawnProfile ? detachedFrozen(opts.resolveSpawnProfile(profile)) : profile

/** Whether a finished worker can go on in its computer as `effective`: only as what it ran. */
function goesOnAs(state: AdmissionState, workerId: string, effective: AgentProfile): boolean {
  const started = state.startedAs.get(workerId)
  return (
    started !== undefined &&
    keepsComputer(state, workerId) &&
    contentAddress(started.profile) === contentAddress(effective)
  )
}

/**
 * Give a finished worker back its work with what to change. A new worker, with its own budget and
 * result, goes on in the same computer, files and conversation. Undefined for a worker that keeps no
 * computer.
 */
async function returnWork(
  state: AdmissionState,
  workerId: string,
  instruction: string,
): Promise<unknown> {
  const started = state.startedAs.get(workerId)
  if (started === undefined || !keepsComputer(state, workerId)) return undefined
  return admitSpawn(state, {
    ...started.input,
    task: instruction,
    key: undefined,
    continuity: { continuity: 'fresh' },
    successorOf: workerId,
    returnTo: workerId,
  })
}

/** Why a message cannot reach a finished worker, and what to do instead. */
function whyFinished(state: AdmissionState, workerId: string) {
  const later = state.returnedAs.get(workerId)
  if (later !== undefined)
    return {
      continuedBy: later,
      reason:
        `that worker has finished, and worker '${later}' goes on in its computer: ` +
        `send this to '${later}'`,
    }
  const fresh =
    'spawn a fresh worker for more work, and put what it needs from the saved result into its ' +
    'task (observe_agent reads it)'
  // A Bridge keeps the conversation of a finished worker, though Runtime holds no computer of it.
  // Another CLI worker is refused there before anything starts, and the refusal says so.
  const name = state.profileNameByWorker.get(workerId)
  if (
    name !== undefined &&
    nodeForWorker(state, workerId)?.runtime === 'cli' &&
    latestSettledWorkerForNode(state, name) === workerId
  )
    return {
      reason:
        'that worker already settled, and no message reaches it: call spawn_worker with the same ' +
        `profile ('${name}'), continuity: 'resume', no key and the new task to go on in its ` +
        `conversation. If that is refused, ${fresh}`,
    }
  return { reason: `that worker already settled, and it cannot be called back: ${fresh}` }
}

async function admitSpawn(state: AdmissionState, asSent: SpawnAdmission): Promise<unknown> {
  const { opts, peerMail } = state
  let input = asSent
  const { profile, key } = input
  const a = input.args
  const goodWhen = goodWhenOf(a.goodWhen)
  const task = detachedFrozen(input.task)
  const label = typeof a.label === 'string' ? a.label : input.defaultLabel
  const effective = runningProfile(state, profile)
  const resources = spawnResources(a.resources)
  const refused = await preflightRefusal(state, effective, { label, task, key, resources })
  if (refused !== undefined) return refused
  // It can have ended during that check: its time ran out, or another call took it.
  if (input.returnTo !== undefined && !keepsComputer(state, input.returnTo))
    return { delivered: false, outcome: 'already-settled', ...whyFinished(state, input.returnTo) }
  // A resumed node goes on in the computer of its last worker while there is one.
  const prior = input.continuity.continuity === 'resume' ? input.continuity.resume.ofWorker : ''
  if (resources === undefined && goesOnAs(state, prior, effective))
    input = {
      ...input,
      returnTo: prior,
      successorOf: input.successorOf ?? prior,
      continuity: { continuity: 'fresh' },
    }
  const asked = Object.freeze(
    a.budget === undefined ? opts.perWorker : mergeBudget(opts.perWorker, a.budget),
  )
  const assignmentId =
    key !== undefined ? `key:${key}` : `ordinal:${state.unkeyedAssignment.next++}`
  // Minted BEFORE the worker exists, because the agent factory runs inside `scope.spawn` and
  // the node id is not known until after it. The capability is bound to the concrete worker
  // below, and sends nothing until then.
  const peerMailUrl = peerMail()?.mintCapability(assignmentId)
  const spawn = (budget: Budget) =>
    spawnWith(
      state,
      input,
      effective,
      budget,
      assignmentId,
      peerMailUrl,
      resources,
      label,
      task,
      goodWhen,
    )
  let res = spawn(asked)
  // The default slice is a ceiling: with one slot it is the whole pool, which the second node of a
  // flow can never reserve once the first has spent from it (agent-runtime#2619).
  if (!res.ok && res.reason === 'budget-exhausted' && a.budget === undefined) {
    const fitted = fitDefaultBudget(asked, res.shortfalls)
    if (fitted !== undefined) res = spawn(Object.freeze(fitted))
  }
  // Return the durable result immediately; its original event may still await cursor delivery.
  if (res.ok && res.prior?.state === 'completed') {
    return Promise.resolve(committedSpawnReport(state, res.prior.settled))
  }
  if (res.ok) {
    recordSpawnedWorker(state, res.handle, profile.name, assignmentId)
    if (input.returnTo !== undefined) state.returnedAs.set(input.returnTo, res.handle.id)
    // Runtime routes and maps consume only the handle of a started spawn. Constructing a
    // manager-facing capacity report here traverses every previous sibling for every item.
    if (input.map || input.route) return { workerId: res.handle.id }
    state.startedAs.set(res.handle.id, { input: asSent, profile: effective })
  }
  if (!res.ok) return refusedSpawnReport(state, res)
  const report = {
    ...startedSpawnReport(state, input, res, assignmentId),
    ...input.accepted?.(effective),
    ...(input.authored === undefined ? {} : leadReport(opts, input.authored, effective)),
  }
  // A manager can outlive this process, and then asks the next one for the id it gets here. A
  // journal that refuses the record ends the worker, and the manager hears of that end.
  await scopeNodeReaders
    .get(opts.scope)
    ?.recorded(res.handle.id)
    .catch(() => undefined)
  return report
}

function spawnWith(
  state: AdmissionState,
  input: SpawnAdmission,
  effective: AgentProfile,
  budget: Budget,
  assignmentId: string,
  peerMailUrl: string | undefined,
  resources: WorkerSpawnContext['resources'],
  label: string,
  task: unknown,
  goodWhen: GoodWhen | undefined,
): SpawnResult {
  const { opts } = state
  const { key, continuity, successorOf, returnTo } = input
  const context: WorkerSpawnContext = Object.freeze({
    assignmentId,
    parentNodeId: scopeNodeReaders.get(opts.scope)?.root ?? opts.scope.view.root,
    budget,
    task,
    label,
    ...(key !== undefined ? { key } : {}),
    ...(resources !== undefined ? { resources } : {}),
    continuity: continuity.continuity,
    ...(continuity.continuity === 'resume' ? { resume: continuity.resume } : {}),
    ...(successorOf !== undefined ? { successorOf } : {}),
    ...(returnTo !== undefined ? { returnTo } : {}),
    ...(goodWhen !== undefined ? { goodWhen } : {}),
    ...(peerMailUrl !== undefined ? { peerMailUrl } : {}),
    ...(input.map !== undefined ? { map: input.map } : {}),
    ...(input.route !== undefined ? { route: input.route } : {}),
  })
  return opts.scope.spawn(() => opts.makeWorkerAgent(effective, context), task, {
    budget,
    label,
    assignmentId,
    ...(resources !== undefined ? { resources } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(successorOf !== undefined ? { successorOf } : {}),
    ...(goodWhen !== undefined ? { goodWhen } : {}),
    // A re-spawned key that names a budget asks for more: a result that ended over its budget,
    // with its environment still held, continues in the same session.
    ...(key !== undefined && input.args.budget !== undefined ? { continueHeld: true } : {}),
    // Runtime starts a map's items and a route's nodes itself, and nobody calls those back.
    ...(input.map === undefined && input.route === undefined ? { returnable: true } : {}),
    ...(returnTo !== undefined ? { returnTo } : {}),
  })
}

function committedSpawnReport(state: AdmissionState, s: Settled<unknown>) {
  const { id, status, resumed: _resumed, ...evidence } = state.projectSettled(s)
  return {
    workerId: id,
    resumed: 'completed' as const,
    status,
    ...evidence,
    ...(evidence.outRef === undefined
      ? {}
      : {
          outputRead: { tool: 'observe_agent', arguments: { workerId: id } },
        }),
    live: state.liveWorkerCount(),
    freeSlots: state.freeWorkerSlots(),
  }
}

function recordSpawnedWorker(
  state: AdmissionState,
  handle: Handle<unknown>,
  profileName: unknown,
  assignmentId: string,
): void {
  state.watchWorker(handle.id)
  state.liveHandles.set(handle.id, handle)
  // The capability becomes a sender only now, when there is a concrete worker to speak as.
  state.peerMail()?.bindCapability(assignmentId, handle.id)
  if (typeof profileName === 'string' && profileName.length > 0) {
    state.profileNameByWorker.set(handle.id, profileName)
  }
  state.workerByAssignment.set(assignmentId, handle.id)
}

/**
 * Whether a started worker can start workers of its own, and why not when it cannot.
 *
 * The rule: a worker leads when the profile that runs grants `spawn_worker` and it starts above
 * the run's deepest level. A child whose author wrote no Runtime tool takes its manager's
 * coordination grants; a child whose author wrote any Runtime tool keeps exactly the ones written,
 * because that list is the author's grant and adding `spawn_worker` would hand it budget and depth
 * its author did not give. Until now the second case was silent, so the reply names it.
 */
function leadReport(
  opts: CoordinationToolsOptions,
  authored: AgentProfile,
  effective: AgentProfile,
): { readonly canLead: true } | { readonly canLead: false; readonly leadNote: string } {
  const grant = `${coordinationProfileToolPrefix}spawn_worker`
  const depth = scopeRetainedOwnerDepth(opts.scope)
  const maxDepth = opts.spawnCeilings?.maxDepth
  if (effective.tools?.[grant] === true) {
    if (depth !== undefined && maxDepth !== undefined && depth + 1 >= maxDepth) {
      return {
        canLead: false,
        leadNote: `it holds spawn_worker but starts at depth ${depth + 1}, the deepest this run's maxDepth ${maxDepth} allows, so it cannot start workers of its own`,
      }
    }
    return { canLead: true }
  }
  const written = Object.entries(authored.tools ?? {})
    .filter(([name]) => name.startsWith(coordinationProfileToolPrefix))
    .map(([name, enabled]) => ({ verb: name.slice(coordinationProfileToolPrefix.length), enabled }))
  const add = `add "${grant}": true to its tools to let it lead`
  if (written.some(({ verb, enabled }) => verb === 'spawn_worker' && enabled === false)) {
    return { canLead: false, leadNote: `its profile sets ${grant} to false` }
  }
  if (written.length > 0) {
    return {
      canLead: false,
      leadNote: `its profile names Runtime tools (${written.map(({ verb }) => verb).join(', ')}) and not spawn_worker, so it gets exactly those and not yours; ${add}`,
    }
  }
  if ((effective as AgentProfile & { seats?: unknown }).seats !== undefined) {
    return {
      canLead: false,
      leadNote: `a profile with seats does not take its manager's launch rights; ${add}`,
    }
  }
  return {
    canLead: false,
    leadNote: 'this run does not give it launch rights, so it works without a team of its own',
  }
}

// Report the REMAINING capacity with the spawn (`null` = uncapped), so the driver fills slots
// instead of opening one worker per turn. A keyed prior attempt rides as `resumed`/`priorWorkerId`
// (retried, continued, or the resume's recovered worker); an in-doubt prior is refused above.
function startedSpawnReport(
  state: AdmissionState,
  input: SpawnAdmission,
  res: Extract<SpawnResult, { ok: true }>,
  assignmentId: string,
) {
  const { continuity, successorOf } = input
  const priorHistory =
    res.prior !== undefined && res.prior.state !== 'completed'
      ? {
          resumed: res.prior.state,
          priorWorkerId: res.prior.priorId,
          ...(res.prior.state === 'retried' ? { priorReason: res.prior.reason } : {}),
        }
      : {}
  return {
    workerId: res.handle.id,
    assignmentId: res.handle.assignmentId ?? assignmentId,
    ...(res.handle.identity === undefined ? {} : { identity: res.handle.identity }),
    ...(res.handle.modelSubstitution === undefined
      ? {}
      : modelSubstitutionReport(res.handle.modelSubstitution)),
    ...(res.handle.materialization === undefined
      ? {}
      : { materialization: res.handle.materialization }),
    ...(res.handle.executionBindings === undefined
      ? {}
      : { executionBindings: res.handle.executionBindings }),
    // The EFFECTIVE continuity of this spawn, with the resume lineage when it
    // re-attached — so the driver's transcript states how the node continued.
    continuity: continuity.continuity,
    ...(continuity.continuity === 'resume' ? { resume: continuity.resume } : {}),
    ...(successorOf !== undefined ? { successorOf } : {}),
    status: res.handle.status,
    // The spawn outcome states the gate when the worker is already waiting (a busy slot), so the
    // manager never has to guess why a `queued` worker has not started.
    ...admissionWaitReport(
      state.opts.scope.view.nodes.find((node) => node.id === res.handle.id) ?? {},
    ),
    live: state.liveWorkerCount(),
    queued: state.queuedWorkerCount(),
    freeSlots: state.freeWorkerSlots(),
    ...priorHistory,
    // The receipt for every resource the server read by path: the manager can check
    // the sha256 against its own file instead of trusting that the bytes arrived.
    ...(input.resourcesFromPath.length === 0 ? {} : { resourcesFromPath: input.resourcesFromPath }),
  }
}

// A refusal a driver can ACT on: each kind says what happened and what to do next.
// `usd-unbudgeted` is the one rejection no retry can clear, so it says so: without
// that, a driver reads "budget" and walks its request down until it gives up.
function refusedSpawnReport(state: AdmissionState, res: Extract<SpawnResult, { ok: false }>) {
  const usdStop = state.opts.scope.budget?.usdStop
  // Runtime reads a Bridge run (`cli`) only while its worker is live, so nobody can recover one that
  // settled in doubt here. A prior process's worker is not in this view: a resume may recover it.
  const lostBridgeRun =
    res.priorId !== undefined &&
    state.opts.scope.view.nodes.find((node) => node.id === res.priorId)?.runtime === 'cli'
  return {
    error: res.reason,
    ...(res.reason === 'budget-exhausted' && usdStop !== undefined ? { dollarLimit: usdStop } : {}),
    reason: spawnRefusalReason(res.reason, res.shortfalls, {
      usdUnbudgeted:
        "this run's root budget declares no maxUsd, so a child budget naming maxUsd can never be admitted at any amount — spawn with a budget that omits maxUsd",
      inDoubt: lostBridgeRun
        ? 'this key belongs to a CLI Bridge worker whose run may have finished unread; no replacement was started because its work may be done and paid for'
        : 'this key has a prior worker recorded as started without a terminal receipt; no replacement was started because that remote worker may still be running — inspect or recover the exact prior execution before retrying',
      // Nothing is exhausted and nothing was cancelled: this run's driver already
      // finished and the supervisor is joining. A caller that reaches here is working
      // past the end of its own request; the honest report is that the stage never
      // started, not that it failed.
      scopeSettled:
        'this run has already reached its join barrier — its driver returned and the supervisor is settling, so no further worker can be started, joined, or paid for; record this stage as not started',
    }),
    ...(res.shortfalls === undefined ? {} : { shortfalls: res.shortfalls }),
    ...(res.reason === 'usd-unbudgeted'
      ? {
          hint:
            "This run's root budget declares no maxUsd, so a child budget naming maxUsd " +
            'can never be admitted — at any amount. Retrying with a smaller maxUsd will ' +
            'fail identically. Spawn with a budget that omits maxUsd, or ask the caller ' +
            'to give the run a root maxUsd.',
        }
      : res.reason === 'in-doubt'
        ? {
            hint: lostBridgeRun
              ? 'Do not retry this key: nothing in this run can recover a CLI Bridge run. If you still need the work, spawn it under a new key. The old run may have finished and cost money, or still be running, so look for what it left before you pay for the work again.'
              : 'Do not retry this key. Use the recorded prior worker identity to inspect or recover that exact execution. A terminal receipt or explicit recovery is required before replacement work can start.',
          }
        : {}),
    live: state.liveWorkerCount(),
    freeSlots: state.freeWorkerSlots(),
  }
}

// Per-child abort by stable reference. Resolution order matches the steer destination rule
// (profile name before label) with the exact workerId first; only LIVE workers resolve, so an
// already-settled or unknown reference returns `undefined` instead of a false "aborted".
function abortWorker(
  { opts, actions, profileNameByWorker, liveHandles }: AdmissionState,
  ref: string,
  reason?: string,
  operationId: string = randomUUID(),
): { readonly id: string; readonly label: string } | undefined {
  const live = opts.scope.view.nodes.filter((node) => isLiveNodeStatus(node.status))
  const target =
    live.find((node) => node.id === ref) ??
    live.find((node) => profileNameByWorker.get(node.id) === ref) ??
    live.find((node) => node.label === ref)
  if (target === undefined) return undefined
  const handle = liveHandles.get(target.id)
  if (handle !== undefined) handle.abort(reason)
  else if (scopeNodeReaders.get(opts.scope)?.abort(target.id, reason) !== true) return undefined
  actions.record(target.id, operationId)
  return { id: target.id, label: target.label }
}

function nextUnkeyedAssignmentOrdinal(scope: Scope<unknown>): number {
  let next = 0
  const views = [scope.resume?.view, scope.view]
  for (const view of views) {
    if (view === undefined) continue
    for (const node of view.nodes) {
      const match = /^ordinal:(\d+)$/.exec(node.assignmentId ?? '')
      if (match === null) continue
      const ordinal = Number(match[1])
      if (!Number.isSafeInteger(ordinal)) {
        throw new Error(
          `coordination: durable assignment id '${node.assignmentId}' exceeds the safe ordinal range`,
        )
      }
      next = Math.max(next, ordinal + 1)
    }
  }
  if (!Number.isSafeInteger(next)) {
    throw new Error('coordination: durable assignment ordinal space is exhausted')
  }
  return next
}
