import type { AgentProfile } from '@tangle-network/agent-interface'
import { ResourceRequestSchema } from '@tangle-network/agent-interface'
import { ValidationError } from '../../errors'
import { recordValue } from '../../record-value'
import type { Budget, Handle, Scope, Settled } from '../../runtime'
import { type GoodWhen, goodWhenOf } from '../../runtime/supervise/judgement'
import { isLiveNodeStatus } from '../../runtime/supervise/node-status'
import type { PeerMailbox } from '../../runtime/supervise/peer-mail'
import { coordinationProfileToolPrefix } from '../../runtime/supervise/provider-visible-profile'
import {
  type HandInEvidence,
  NoSessionToReopenError,
  WorkerHandInUnavailableError,
} from '../../runtime/supervise/retained-executor'
import { scopeRetainedOwnerDepth } from '../../runtime/supervise/retained-owner-state'
import { nonFatal } from '../../runtime/supervise/run-persistence'
import { scopeNodeReaders } from '../../runtime/supervise/scope-observation'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { HeldRelease } from '../../runtime/supervise/types'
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
import { reviewableWorker } from './coordination-contracts'
import type { ContinuityMode } from './coordination-messages'
import { modelSubstitutionReport } from './coordination-model-attribution'
import type { RouteOnSettleEdge } from './coordination-route-contracts'
import { admissionWaitReport } from './coordination-worker-observation'
import type { createWorkerOutputReader } from './worker-output'

type AdmissionDeps = {
  readonly opts: CoordinationToolsOptions
  readonly allowHandoffRef: (ref: string) => void
  readonly readWorkerOutput: ReturnType<typeof createWorkerOutputReader>
  readonly ledger: ReadonlyArray<SettledWorker>
  readonly liveWorkerCount: () => number
  readonly freeWorkerSlots: () => number | null
  readonly queuedWorkerCount: () => number
  readonly watchWorker: (id: string) => void
  readonly peerMail: () => PeerMailbox | undefined
  readonly projectSettled: (settled: Settled<unknown>, resumed?: boolean) => SettledWorker
}

type VerifyHandIn = (signal: AbortSignal) => Promise<void>
type HandIn = Pick<SpawnAdmission, 'profile' | 'authored' | 'args' | 'defaultLabel'> & {
  sequence: number
  verify: VerifyHandIn
}

type RoundReport = { workerId: string } | { error: string; reason: string; workerId?: string }

const STARTED_FRESH =
  'resume-unavailable: Runtime could not verify the earlier workspace and conversation, so this ' +
  'worker started fresh with neither.'
const SESSION_ONLY =
  'resume-unverified: Runtime verified neither the earlier workspace nor the conversation. The ' +
  'backend was asked to reopen the earlier session. A provider backend does that in a new ' +
  'environment, without the earlier files.'

/** The spawn bookkeeping one manager owns; every function below reads and writes it by reference. */
type AdmissionState = AdmissionDeps & {
  // Worker id → the AUTHORED profile name it was spawned from. The stable identity an
  // `AnalyzeOnSettleRoute` names (`to`/`over`): labels are the driver's free-text choice, while
  // the profile name is what a graph pins a node by. Recorded at spawn, dropped never (a settled
  // source can still be matched by `over` after it is gone).
  readonly profileNameByWorker: Map<string, string>
  // Assignment id → the worker spawned under it, which a child manager's question names.
  readonly workerByAssignment: Map<string, string>
  // Worker id → the live child Handle from its spawn. `Handle.abort` is the ONLY per-child abort
  // (its controller cascades to that child's subtree and no sibling), and the scope does not
  // re-expose it, so `abortWorker` must keep the handle from the spawn that minted it. Entries
  // are never deleted (liveness is re-checked against the view at abort time); the map is
  // bounded by the run's spawn count, like `profileNameByWorker`.
  readonly liveHandles: Map<string, Handle<unknown>>
  // `Scope` advances its node/cursor ordinals on resume, but assignment identity belongs to this
  // manager. Seed it independently from durable evidence so a restarted manager never calls new
  // work `ordinal:0` when a prior process already used that assignment. Use the maximum rather
  // than the number of rows: journals can contain gaps, keyed assignments, and legacy/custom ids.
  readonly unkeyedAssignment: { next: number }
  readonly handIns: Map<string, HandIn>
  readonly continuing: Set<string>
  readonly continuedBy: Map<string, string>
  readonly preflightCounts: ReturnType<typeof emptyPreflightCounts>
}

export function createSpawnAdmission(deps: AdmissionDeps) {
  const state: AdmissionState = {
    ...deps,
    profileNameByWorker: new Map(),
    workerByAssignment: new Map(),
    liveHandles: new Map(),
    handIns: new Map(),
    continuing: new Set(),
    continuedBy: new Map(),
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
    isCommitted: isCommitted.bind(null, state),
    admitSpawn: admitSpawn.bind(null, state),
    abortWorker: abortWorker.bind(null, state),
    async returnHandIn(workerId: string, instruction: string) {
      const next = state.continuedBy.get(workerId)
      if (next !== undefined) {
        return {
          error: 'already-continued',
          workerId: next,
          reason: 'Address the current round by its workerId.',
        }
      }
      const prior = state.handIns.get(workerId)
      const node = nodeForWorker(state, workerId)
      if (node?.parent !== state.opts.scope.view.root) return undefined
      if (!prior || node.status !== 'done') return unavailableHandIn(state, workerId)
      return admitSpawn(state, {
        profile: prior.profile,
        authored: prior.authored,
        args: prior.args,
        defaultLabel: prior.defaultLabel,
        task: instruction,
        key: undefined,
        continuity: {
          continuity: 'resume',
          resume: { ofWorker: workerId, sequence: prior.sequence, demand: 'steer' },
        },
        successorOf: workerId,
        resourcesFromPath: [],
      })
    },
    handoff: (workerId: string) => unavailableHandIn(state, workerId),
    closeHandIn: (workerId: string) => state.handIns.delete(workerId),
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
 *     run-once, resume explicitly runs the node again;
 *   - a prior worker only an earlier process knew refuses an explicit demand and a `refuse` route
 *     (`resume-unavailable`); any other route or the DECLARED default starts fresh and says so.
 */
async function resolveContinuity(
  state: AdmissionState,
  requested: ContinuityMode | undefined,
  profileName: string | undefined,
  key: string | undefined,
  route?: Pick<RouteOnSettleEdge, 'onResumeUnavailable'>,
): Promise<ResolvedContinuity> {
  const declared =
    profileName === undefined ? 'fresh' : (state.opts.continuityByProfile?.[profileName] ?? 'fresh')
  const wantsResume = requested === 'resume' || (requested === undefined && declared === 'resume')
  if (!wantsResume) return { continuity: 'fresh' }
  const demand = requested === 'resume' && route === undefined ? ('spawn' as const) : undefined
  const onUnavailable = route?.onResumeUnavailable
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
    const cold = await coldWorkerForNode(state, profileName)
    if (cold !== undefined) {
      if (!demand && !onUnavailable) return { continuity: 'fresh', note: STARTED_FRESH }
      return {
        error: 'resume-unavailable',
        priorWorkerId: cold,
        hint: 'The previous manager no longer holds this workspace and conversation.',
      }
    }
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
  const sequence = nodeSpawnCount(state, profileName) + 1
  return {
    continuity: 'resume',
    resume: { ofWorker: prior, sequence, ...(demand ? { demand } : {}) },
    ...(onUnavailable ? { onUnavailable } : {}),
  }
}

/** The node's latest settled worker of an earlier process: its journal keeps the task and output
 *  after the workspace and conversation are out of reach. */
async function coldWorkerForNode(
  state: AdmissionState,
  profileName: string,
): Promise<string | undefined> {
  const { scope, blobs } = state.opts
  for (const settled of [...(scope.resume?.settled ?? [])].reverse()) {
    const id = settled.handle.id
    if (nodeForWorker(state, id)?.parent !== scope.view.root) continue
    const events = await scopeNodeReaders.get(scope)?.handInEvents?.(id)
    const spawn = events?.find((event) => event.kind === 'spawned')
    if (spawn?.kind !== 'spawned' || !spawn.profileRef) continue
    const profile = await blobs.get(spawn.profileRef)
    if (profile && typeof profile === 'object' && 'name' in profile && profile.name === profileName)
      return id
  }
  return undefined
}

/** Whether an earlier process settled this keyed runtime spawn, or its one replacement, done.
 *  Admitting the key again returns that result and runs nothing. */
function isCommitted({ opts }: AdmissionState, key: string): boolean {
  return (opts.scope.resume?.settled ?? []).some(
    ({ kind, handle }) =>
      kind === 'done' &&
      (handle.assignmentId === `key:${key}` || handle.assignmentId === `key:${key}#2`),
  )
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
) {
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

/** Admit one spawn. A resume is a verified return when the hand-in verifies. Otherwise a steer and
 *  a `refuse` route end here, and every other resume reopens the session unverified. */
async function admitSpawn(state: AdmissionState, input: SpawnAdmission): Promise<RoundReport> {
  const { continuity } = input
  if (continuity.continuity !== 'resume') return await spawnRound(state, input)
  const { resume } = continuity
  const prior = resume.ofWorker
  if (state.continuing.has(prior) || state.continuedBy.has(prior)) {
    return {
      error: 'already-continued',
      reason: 'A continuation of this worker has already been admitted or is being admitted.',
    }
  }
  state.continuing.add(prior)
  try {
    const handIn = state.handIns.get(prior)
    const verified = await handIn?.verify(state.opts.scope.signal).then(
      () => true,
      () => false,
    )
    if (verified) {
      try {
        const result = await spawnRound(state, {
          ...input,
          continuity: { ...continuity, resume: { ...resume, handIn: true } },
          successorOf: prior,
        })
        if ('workerId' in result && typeof result.workerId === 'string') {
          state.continuedBy.set(prior, result.workerId)
          state.handIns.delete(prior)
        }
        return result
      } catch (error) {
        if (!(error instanceof WorkerHandInUnavailableError)) throw error
      }
    }
    if (resume.demand === 'steer' || continuity.onUnavailable)
      return await unavailableHandIn(state, prior)
    try {
      const unverified = { ...continuity, note: SESSION_ONLY }
      return await spawnRound(state, { ...input, continuity: unverified })
    } catch (error) {
      if (error instanceof NoSessionToReopenError)
        return await spawnRound(state, {
          ...input,
          continuity: { continuity: 'fresh', note: STARTED_FRESH },
        })
      if (error instanceof WorkerHandInUnavailableError)
        return await unavailableHandIn(state, prior, error.message)
      throw error
    }
  } finally {
    state.continuing.delete(prior)
  }
}

const RELEASED_BECAUSE: Record<HeldRelease, string> = {
  'hold-ceiling': 'because its hold ran out',
  'cancel-worker': 'because the worker was cancelled',
  'scope-join': 'because the manager that held it ended',
  'run-park': 'so that the run could park',
}

/** Return the manager's own public assignment, result and archived file references. A capture
 * that was never made cannot be reconstructed from the old session's name. */
async function unavailableHandIn(state: AdmissionState, workerId: string, advice?: string) {
  const { scope } = state.opts
  const reader = scopeNodeReaders.get(scope)
  const node = nodeForWorker(state, workerId)
  if (node?.parent !== scope.view.root) {
    return { error: 'resume-unavailable', reason: 'No owned hand-in is available for this worker.' }
  }
  const events = (await reader?.handInEvents?.(workerId)) ?? []
  const input = events.find((event) => event.kind === 'execution-input')
  const spawn = events.find((event) => event.kind === 'spawned')
  const latestFirst = [...events].reverse()
  const captured = latestFirst.find((event) => event.kind === 'workspace-checkpoint-capture')
  const settled = latestFirst.find((event) => event.kind === 'settled')
  const publication = latestFirst.find(
    (event) => event.kind === 'execution-evidence' && event.purpose === 'hand-in-files',
  )
  // Explanation only: a read of it that fails must not end the run.
  const ownReads = nonFatal(state.opts.blobs)
  const reasonOf = async (purpose: HandInEvidence): Promise<string | undefined> => {
    for (const event of latestFirst) {
      if (event.kind !== 'execution-evidence' || event.purpose !== purpose) continue
      const stored = recordValue(await ownReads.get(event.outRef).catch(() => undefined))
      return typeof stored?.reason === 'string' ? stored.reason : 'its record could not be read'
    }
    return undefined
  }
  const released = latestFirst.flatMap((event) =>
    event.kind === 'environment-teardown' && event.heldRelease
      ? [
          `Runtime ${event.destroyed ? 'deleted' : 'tried to delete'} the sandbox it held ` +
            RELEASED_BECAUSE[event.heldRelease],
        ]
      : [],
  )
  const cause = (await reasonOf('hand-in-unavailable')) ?? released[0]
  const unpublished = await reasonOf('hand-in-files-unpublished')
  const deleted = events.some(
    (event) =>
      event.kind === 'teardown-confirmed' ||
      (event.kind === 'environment-teardown' && event.destroyed),
  )
  const filesUnsaved = reader?.handInFilesUnsaved?.(workerId)
  const read = state.readWorkerOutput
  const readRef = (outRef: string, outputPath: string[] = []) => {
    state.allowHandoffRef(outRef)
    return { tool: 'observe_agent', arguments: { outRef, outputPath } }
  }
  const preview = { offset: 0, limit: 2048, path: [] }
  return {
    error: 'resume-unavailable',
    reason:
      'Could not verify the original workspace and conversation. No new worker started. ' +
      (advice ?? 'Use this handoff to brief a fresh helper.') +
      (cause === undefined ? '' : ` Cause: ${cause}.`),
    handoff: {
      workerId,
      assignment: input
        ? {
            taskRef: input.taskRef,
            ...(await read(input.taskRef, preview)),
            read: readRef(input.taskRef),
          }
        : null,
      result: node.outRef
        ? {
            outRef: node.outRef,
            ...(await read(node.outRef, preview)),
            read: { tool: 'observe_agent', arguments: { workerId } },
          }
        : null,
      earlierExchange: {
        tool: 'read_journal',
        arguments: { kinds: ['question', 'answer', 'instruction', 'settled'] },
      },
      previousWorkerId: spawn?.successorOf ?? null,
      files:
        publication?.kind === 'execution-evidence'
          ? {
              source: 'sandbox-publication',
              outRef: publication.outRef,
              ...(await read(publication.outRef, { ...preview, path: ['publication'] })),
              read: readRef(publication.outRef, ['publication']),
            }
          : captured
            ? { source: 'workspace-checkpoint', ...captured.tree }
            : filesUnsaved !== undefined
              ? { status: 'record-lost', reason: filesUnsaved }
              : unpublished !== undefined
                ? {
                    status: 'not-published',
                    reason: unpublished,
                    detail:
                      (deleted
                        ? 'Runtime deleted the sandbox.'
                        : 'Runtime has no confirmation that the sandbox was deleted.') +
                      ' The provider may still hold the declared files.',
                  }
                : { status: 'no-archived-workspace' },
      transcript: settled?.harnessTranscript ?? { status: 'unavailable' },
    },
  }
}

async function spawnRound(state: AdmissionState, input: SpawnAdmission) {
  const { opts, peerMail } = state
  const { profile, key } = input
  const a = input.args
  const goodWhen = goodWhenOf(a.goodWhen)
  const task = detachedFrozen(input.task)
  const label = typeof a.label === 'string' ? a.label : input.defaultLabel
  // The profile that RUNS: a pinning layer resolves the authored stub to its canonical
  // profile, and the pre-flight gate and the spawn see the SAME resolved profile (#1281).
  const effective = opts.resolveSpawnProfile
    ? detachedFrozen(opts.resolveSpawnProfile(profile))
    : profile
  const resources = spawnResources(a.resources)
  const refused = await preflightRefusal(state, effective, { label, task, key, resources })
  if (refused !== undefined) return refused
  if (
    input.continuity.continuity === 'resume' &&
    input.continuity.resume.handIn &&
    !state.handIns.has(input.continuity.resume.ofWorker)
  )
    throw new WorkerHandInUnavailableError('the hand-in was closed before its return started')
  const asked = Object.freeze(
    a.budget === undefined ? opts.perWorker : mergeBudget(opts.perWorker, a.budget),
  )
  const assignmentId =
    key !== undefined ? `key:${key}` : `ordinal:${state.unkeyedAssignment.next++}`
  // Minted BEFORE the worker exists, because the agent factory runs inside `scope.spawn` and
  // the node id is not known until after it. The capability is bound to the concrete worker
  // below, and sends nothing until then.
  const peerMailUrl = peerMail()?.mintCapability(assignmentId)
  // A profile name can be shared by unrelated helpers. Keep the exact admitted recipe
  // and worker identity. Only a backend that preserved both resources registers a hand-in.
  let spawnedId: string | undefined
  const authored = input.authored
  const sequence =
    input.continuity.continuity === 'resume' ? input.continuity.resume.sequence + 1 : 2
  const review = (verify: VerifyHandIn) => {
    if (spawnedId === undefined) return
    state.handIns.set(spawnedId, {
      profile,
      authored,
      sequence,
      verify,
      defaultLabel: label,
      args: { label, resources, goodWhen, ...(a.budget === undefined ? {} : { budget: asked }) },
    })
  }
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
      review,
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
    spawnedId = res.handle.id
    recordSpawnedWorker(state, res.handle, profile.name, assignmentId)
    // Runtime routes and maps consume only the handle of a started spawn. Constructing a
    // manager-facing capacity report here traverses every previous sibling for every item.
    if (input.map || input.route)
      return {
        workerId: res.handle.id,
        continuity: input.continuity.continuity,
        ...(input.continuity.note === undefined ? {} : { continuityNote: input.continuity.note }),
      }
  }
  return Promise.resolve(
    res.ok
      ? {
          ...startedSpawnReport(state, input, res, assignmentId),
          ...(input.authored === undefined ? {} : leadReport(opts, input.authored, effective)),
        }
      : refusedSpawnReport(state, res),
  )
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
  review: (verify: VerifyHandIn) => void,
): SpawnResult {
  const { opts } = state
  const { key, continuity, successorOf } = input
  const context: WorkerSpawnContext = Object.freeze({
    assignmentId,
    [reviewableWorker]: review,
    parentNodeId: scopeNodeReaders.get(opts.scope)?.root ?? opts.scope.view.root,
    budget,
    task,
    label,
    ...(key !== undefined ? { key } : {}),
    ...(resources !== undefined ? { resources } : {}),
    continuity: continuity.continuity,
    ...(continuity.continuity === 'resume' ? { resume: continuity.resume } : {}),
    ...(successorOf !== undefined ? { successorOf } : {}),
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
    ...(continuity.continuity === 'resume' && continuity.resume.handIn
      ? { continueHandIn: true }
      : {}),
    // A re-spawned key that names a budget asks for more: a result that ended over its budget,
    // with its environment still held, continues in the same session.
    ...(key !== undefined && input.args.budget !== undefined ? { continueHeld: true } : {}),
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
    // Admission can precede the worker slot and the final native identity check.
    continuity: continuity.continuity === 'resume' ? 'resume-pending' : 'fresh',
    ...(continuity.continuity === 'resume' ? { resume: continuity.resume } : {}),
    ...(continuity.note === undefined ? {} : { continuityNote: continuity.note }),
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
    ...input.accepted,
  }
}

// A refusal a driver can ACT on: each kind says what happened and what to do next.
// `usd-unbudgeted` is the one rejection no retry can clear, so it says so: without
// that, a driver reads "budget" and walks its request down until it gives up.
function refusedSpawnReport(state: AdmissionState, res: Extract<SpawnResult, { ok: false }>) {
  return {
    error: res.reason,
    reason: spawnRefusalReason(res.reason, res.shortfalls, {
      usdUnbudgeted:
        "this run's root budget declares no maxUsd, so a child budget naming maxUsd can never be admitted at any amount — spawn with a budget that omits maxUsd",
      inDoubt:
        'this key has a prior worker recorded as started without a terminal receipt; no replacement was started because that remote worker may still be running — inspect or recover the exact prior execution before retrying',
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
            hint: 'Do not retry this key. Use the recorded prior worker identity to inspect or recover that exact execution. A terminal receipt or explicit recovery is required before replacement work can start.',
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
  { opts, profileNameByWorker, liveHandles }: AdmissionState,
  ref: string,
  reason?: string,
): { readonly id: string; readonly label: string } | undefined {
  const live = opts.scope.view.nodes.filter((node) => isLiveNodeStatus(node.status))
  const target =
    live.find((node) => node.id === ref) ??
    live.find((node) => profileNameByWorker.get(node.id) === ref) ??
    live.find((node) => node.label === ref)
  if (target === undefined) return undefined
  const handle = liveHandles.get(target.id)
  if (handle === undefined) return undefined
  handle.abort(reason)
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
