import {
  type AgentExactRunControlRef,
  agentProfileSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import { contentAddress } from '../../durable/content-address'
import { closesCursorSlot } from '../../durable/spawn-journal/event-index'
import { replaySpawnTree } from '../../durable/spawn-journal/replay'
import { loadSpawnForest, ownedTreeRootSpawn } from '../../durable/spawn-journal/spawn-forest'
import { materializeTreeView } from '../../durable/spawn-journal/tree-view'
import { RuntimeRunStateError } from '../../errors'
import { notifyRuntimeHookEvent } from '../../runtime-hooks'
import { reportedFailureCause } from '../failure-cause'
import type { RetainedRunAdmission, RetainedRunEnvironmentAdmission } from '../retained-run-types'
import { addSpend, chargedTokens, zeroSpend } from '../util'
import { workerCancelSources } from './abortable'
import {
  type BudgetPoolRestore,
  BudgetReconcileFault,
  budgetRecoverySeeds,
  completedLeafBacking,
  createBudgetPool,
} from './budget'
import { executorFailure, executorFailureInfra } from './executor-outcome'
import { holdsHarnessTranscript } from './harness-transcript-evidence'
import { notJudgedBeforeSettlement } from './judgement'
import { afterRebuild, COMPUTER_STARTED, LEAF_CONTINUATION_TASK } from './leaf-continuation'
import { addResourceSpend, withBudgetResources } from './resources'
import {
  BUDGET_CONTINUATION_TASK,
  type FinishedWorker,
  leafContinuationExecutionId,
  prepareRetainedExecutor,
  type RetainedChildRecovery,
  type RetainedLeafContinuation,
  type RetainedMoneyWait,
} from './retained-executor'
import { ownerWorkspaceRetentionFailures } from './retained-owner-evidence'
import type { ScopeArgs } from './scope'
import { movedBySeat } from './scope-owner-materialization'
import { detachedSnapshot, shareParsedStrings } from './snapshot'
import { assertValidSpend } from './spend-validation'
import { releasedChildPayload, terminalDownEvent } from './terminal-record'
import { nestedDriverTreeRoot } from './tree-key'
import type {
  Budget,
  BudgetViolation,
  NodeId,
  ResumedKeyState,
  Settled,
  SpawnEvent,
  Spend,
  SupervisorOpts,
} from './types'

type ResumeStores = Pick<
  SupervisorOpts,
  'runId' | 'journal' | 'blobs' | 'recoverExecutor' | 'hooks'
>
type Spawned = Extract<SpawnEvent, { kind: 'spawned' }>
type RecordedResult = Extract<SpawnEvent, { kind: 'execution-result' }>
type Reconciled = Extract<SpawnEvent, { kind: 'reconciled' }>
type TeardownReceipt = Extract<SpawnEvent, { kind: 'environment-teardown' }>

/** The environment id the node's latest durable admission names — the executor's own rule
 *  (`admittedEnvironmentId` in environment-provider.ts), read off the journal. */
function journaledEnvironmentId(owned: ReadonlyArray<SpawnEvent>): string | undefined {
  for (const event of [...owned].reverse()) {
    if (event.kind !== 'execution-admitted') continue
    if (event.admission.phase === 'dispatched') return event.admission.controlRef.environmentId
    if (event.admission.phase === 'environment') return event.admission.environmentId
  }
  return undefined
}

/** Heal release-to-terminal crashes across the forest using the original floor's settlement,
 * cursor seq and timestamp. Require a complete floor, later nonempty successful receipts,
 * and the latest admitted environment among them. Recorded results take precedence. */
async function healReleasedSlots(
  opts: ResumeStores,
  signal: AbortSignal,
  now: () => number,
): Promise<number> {
  const forest = await loadSpawnForest(opts.journal, opts.runId)
  let healed = 0
  for (const tree of forest.trees) {
    signal.throwIfAborted()
    const events = tree.events
    const closed = new Set(events.filter(closesCursorSlot).map((event) => event.id))
    const recorded = new Set(
      events.flatMap((event) => (event.kind === 'execution-result' ? [event.id] : [])),
    )
    for (const spawned of events) {
      if (spawned.kind !== 'spawned' || spawned.parent === undefined) continue
      if (closed.has(spawned.id) || recorded.has(spawned.id)) continue
      const owned = events.filter((event) => event.id === spawned.id)
      const floor = owned.reduce<Reconciled | undefined>(
        (latest, event) =>
          event.kind === 'reconciled' && (latest === undefined || event.seq > latest.seq)
            ? event
            : latest,
        undefined,
      )
      // Complete floors require cursor, reason and trace; infra remains optional.
      if (
        floor?.settledSeq === undefined ||
        floor.reason === undefined ||
        floor.trace === undefined
      )
        continue
      const receipts = owned
        .slice(owned.indexOf(floor) + 1)
        .filter((event): event is TeardownReceipt => event.kind === 'environment-teardown')
      if (receipts.length === 0 || !receipts.every((receipt) => receipt.destroyed)) continue
      const held = journaledEnvironmentId(owned)
      if (held === undefined || !receipts.some((receipt) => receipt.environmentId === held))
        continue
      const settledSeq = floor.settledSeq
      // Reserved cursors cannot be reused by recovery or healing.
      if (events.some((event) => closesCursorSlot(event) && event.seq === settledSeq)) {
        throw new RuntimeRunStateError(
          `retained child '${spawned.id}' cannot be released at cursor seq ${settledSeq}: tree '${tree.root}' already closes that seq`,
        )
      }
      const subject = {
        id: spawned.id,
        spent: floor.spent,
        ...(floor.budgetViolation ? { budgetViolation: floor.budgetViolation } : {}),
        ...(floor.cancellation ? { cancellationReason: floor.cancellation } : {}),
      }
      const settlement = {
        kind: 'down' as const,
        reason: floor.reason,
        ...(floor.failure === undefined ? {} : { failure: floor.failure }),
        ...(floor.infra === undefined ? {} : { infra: floor.infra }),
        trace: floor.trace,
        ...(floor.outRef ? { outRef: floor.outRef } : {}),
        ...(floor.traceRoot ? { traceRoot: floor.traceRoot } : {}),
        ...(floor.providerModel ? { providerModel: floor.providerModel } : {}),
        ...(floor.harnessTranscript ? { harnessTranscript: floor.harnessTranscript } : {}),
        ...(floor.retainedPendingCause ? { retainedPendingCause: floor.retainedPendingCause } : {}),
      }
      await opts.journal.appendEvent(
        tree.root,
        terminalDownEvent(subject, settlement, settledSeq, floor.at, 'released'),
      )
      healed += 1
      // Replay the live release hook with original spawn and acknowledged release times.
      const materialized = [...owned]
        .reverse()
        .find((event) => event.kind === 'materialized' || event.kind === 'seat-materialized')
      const lastReceipt = receipts[receipts.length - 1]!
      notifyRuntimeHookEvent(
        opts.hooks,
        {
          id: `${spawned.id}:released`,
          runId: tree.root,
          target: 'agent.child',
          phase: 'after',
          timestamp: now(),
          stepIndex: settledSeq,
          parentId: tree.ownerNodeId ?? opts.runId,
          payload: releasedChildPayload(
            {
              ...subject,
              runtime: materialized?.receipt.runtime ?? spawned.runtime,
              startedAt: Date.parse(spawned.at),
              ...(materialized === undefined ? {} : { materialization: materialized.receipt }),
              executionBindings: owned.flatMap((event) =>
                event.kind === 'execution-bound' ? [event.binding] : [],
              ),
              ...(floor.providerModel ? { providerModel: floor.providerModel } : {}),
            },
            settlement,
            Date.parse(floor.at),
            Date.parse(lastReceipt.at),
          ),
        },
        { signal },
      )
    }
  }
  return healed
}

/** Validate durable inputs without waiting for work that may need its resumed manager. */
async function prepareInterruptedExecutors(
  opts: ResumeStores,
  events: SpawnEvent[],
  signal: AbortSignal,
  now: () => number,
  parentId = opts.runId,
  settleOnly = false,
): Promise<{
  events: SpawnEvent[]
  recoveries: RetainedChildRecovery[]
  finished: FinishedWorker[]
}> {
  signal.throwIfAborted()
  const roots = events.filter((event) => event.kind === 'spawned' && event.parent === undefined)
  if (roots.length !== 1 || roots[0]?.id !== parentId) {
    throw new RuntimeRunStateError(
      `retained tree '${opts.runId}' must have exactly one original root '${parentId}'`,
    )
  }
  const terminal = new Set(events.filter(closesCursorSlot).map((event) => event.id))
  const interrupted = events.filter(
    (event): event is Spawned =>
      event.kind === 'spawned' && event.parent === parentId && !terminal.has(event.id),
  )
  const recoveries: RetainedChildRecovery[] = []
  const finished: FinishedWorker[] = []
  // Intern equal mounted strings across recovered children.
  const parsedStrings = new Map<string, string>()
  const accepted: Array<{
    result: RecordedResult
    fault?: string
    budgetViolation?: BudgetViolation
  }> = []
  const rootBudget = events.find(
    (event): event is Spawned => event.kind === 'spawned' && event.parent === undefined,
  )?.budget
  for (const node of interrupted) {
    signal.throwIfAborted()
    const owned = events.filter((event) => event.id === node.id)
    // Earlier invocation results cannot settle the latest input.
    const inputs = owned.filter(
      (event): event is Extract<SpawnEvent, { kind: 'execution-input' }> =>
        event.kind === 'execution-input',
    )
    let latestInput = inputs.at(-1)
    let current =
      latestInput === undefined || inputs.length === 1
        ? owned
        : owned.slice(owned.indexOf(latestInput))
    let recorded = current.find(
      (event): event is RecordedResult => event.kind === 'execution-result',
    )
    let refusedRun: AgentExactRunControlRef | undefined
    if (
      recorded &&
      latestInput &&
      !settleOnly &&
      opts.recoverExecutor &&
      opts.journal.appendEvents &&
      moneyWaitOf(current.slice(current.indexOf(recorded))) !== undefined
    ) {
      await assertRecordedResult(node, recorded, owned, opts)
      // Its refused turn is committed and its next one was not sent. The executor journals that
      // one's input after the wait, as the live scope does.
      refusedRun = current
        .flatMap((event) =>
          event.kind === 'execution-admitted' && event.admission.phase === 'dispatched'
            ? [event.admission.controlRef]
            : [],
        )
        .at(-1)
      if (refusedRun === undefined)
        throw new RuntimeRunStateError(
          `cannot recover '${node.id}': its refused turn names no dispatched run`,
        )
      latestInput = await continuationInput(opts, recorded, latestInput, now)
      inputs.push(latestInput)
      owned.push(latestInput)
      current = [latestInput]
      recorded = undefined
    }
    if (recorded) {
      await assertRecordedResult(node, recorded, owned, opts)
      if (!rootBudget)
        throw new RuntimeRunStateError('retained results have no original root budget')
      const validation = createBudgetPool(rootBudget, 0)
      const reservation = validation.reserve(node.budget)
      if (!reservation.ok)
        throw new RuntimeRunStateError(
          `retained child '${node.id}' exceeds its original root budget`,
        )
      // An overspend is recorded beside the saved result, exactly as a live settlement records
      // it. Only resource use the pool cannot verify settles the saved result down.
      let fault: string | undefined
      let budgetViolation: BudgetViolation | undefined
      try {
        budgetViolation = validation.reconcile(reservation.ticket, recorded.spent)
      } catch (error) {
        fault = error instanceof Error ? error.message : String(error)
        if (error instanceof BudgetReconcileFault) budgetViolation = error.budgetViolation
      }
      accepted.push({
        result: recorded,
        ...(fault === undefined ? {} : { fault }),
        ...(budgetViolation === undefined ? {} : { budgetViolation }),
      })
      const unreleased = await finishedWorker(node, recorded, current, events, terminal, opts, now)
      if (unreleased !== undefined) finished.push(unreleased)
      continue
    }
    const admissions = current.flatMap((event) =>
      event.kind === 'execution-admitted' ? [event.admission] : [],
    )
    if (
      !opts.recoverExecutor ||
      (admissions.length === 0 &&
        !node.ownedTreeRoot &&
        (opts.journal.appendEvents === undefined || latestInput === undefined))
    )
      continue
    const taskRef = inputs[0]?.taskRef
    if (
      !node.profileRef ||
      !taskRef ||
      !node.identity?.profileDigest ||
      !node.identity.taskDigest
    ) {
      throw new RuntimeRunStateError(
        `cannot recover '${node.id}' without exact profile and task bytes`,
      )
    }
    const profile = shareParsedStrings(
      agentProfileSchema.parse(await opts.blobs.get(node.profileRef)),
      parsedStrings,
    )
    const task = shareParsedStrings(await opts.blobs.get(taskRef), parsedStrings)
    if (
      canonicalAgentProfileDigest(profile) !== node.identity.profileDigest ||
      canonicalCandidateDigest(task) !== node.identity.taskDigest
    ) {
      throw new RuntimeRunStateError(
        `recovery inputs for '${node.id}' do not match its admitted identity`,
      )
    }
    if (node.ownedTreeRoot !== undefined) {
      if (node.ownedTreeRoot !== nestedDriverTreeRoot(opts.runId, node.id)) {
        throw new RuntimeRunStateError(`retained manager '${node.id}' changed its owned tree`)
      }
      const nested = await opts.journal.loadTree(node.ownedTreeRoot)
      const roots =
        nested?.filter((event) => event.kind === 'spawned' && event.parent === undefined) ?? []
      if (
        nested?.length &&
        (roots.length !== 1 ||
          contentAddress(roots[0]) !== contentAddress(ownedTreeRootSpawn(node)))
      ) {
        throw new RuntimeRunStateError(
          `retained manager '${node.id}' has conflicting subtree ownership`,
        )
      }
    }
    const prepared = prepareRetainedExecutor(opts.recoverExecutor, { spawned: node, profile, task })
    if (node.ownedTreeRoot !== undefined && !prepared) continue
    const priorMaterialization = [...owned]
      .reverse()
      .find((event) => event.kind === 'materialized' || event.kind === 'seat-materialized')?.receipt
    const continuation =
      latestInput !== undefined && inputs.length > 1 && node.ownedTreeRoot === undefined
        ? await leafContinuation(node, owned, latestInput, opts, refusedRun)
        : latestInput !== undefined &&
            node.continues !== undefined &&
            node.ownedTreeRoot === undefined
          ? heldContinuation(node, events, latestInput, admissions, task)
          : undefined
    const settled = current.flatMap((event) => (event.kind === 'reconciled' ? [event] : [])).at(-1)
    // Its manager or an operator cancelled this worker. The end of the whole run also cancels its
    // workers, but a run that is reopened goes on with those.
    const cancellation = workerCancelSources.has(settled?.cancellation?.source ?? '')
      ? settled?.cancellation
      : undefined
    recoveries.push({
      ...detachedSnapshot(
        {
          spawned: node,
          task,
          admissions,
          ...(cancellation === undefined ? {} : { cancellation }),
          ...(priorMaterialization === undefined ? {} : { priorMaterialization }),
          ...(continuation === undefined ? {} : { continuation }),
        },
        'retained child recovery',
      ),
      spec: prepared?.spec ?? { profile, harness: null, execution: node.identity },
      factory: prepared?.factory ?? opts.recoverExecutor,
    })
  }
  // Past every closed AND reserved seq: an open node's `settledSeq` is where its terminal record
  // lands, and a recovered result written there would be the collision the heal refuses.
  let seq = reservedCursorFloor(events) + 1
  for (const { result, fault, budgetViolation } of accepted) {
    signal.throwIfAborted()
    const failure = executorFailure(result)
    const reason = fault ?? failure?.error
    // Replayed and live settlements use the same Runtime/provider attribution.
    const infra =
      fault !== undefined ? true : failure === undefined ? undefined : executorFailureInfra(failure)
    const judgement = notJudgedBeforeSettlement(
      interrupted.find((node) => node.id === result.id)?.goodWhen,
    )
    // Await every admitted write before releasing the run lock, including cancellation races.
    await opts.journal.appendEvent(opts.runId, {
      kind: 'settled',
      id: result.id,
      status: reason === undefined ? 'done' : 'down',
      outRef: result.outRef,
      // Copied, never recomputed: salts are random, so only the recorded root proves this output.
      ...(result.traceRoot === undefined ? {} : { traceRoot: result.traceRoot }),
      ...(reason === undefined ? {} : { reason }),
      ...(infra === undefined ? {} : { infra }),
      ...(fault === undefined && failure !== undefined
        ? { failure: reportedFailureCause(failure) }
        : {}),
      spent: result.spent,
      ...(budgetViolation === undefined ? {} : { budgetViolation }),
      ...(result.verdict ? { verdict: result.verdict } : {}),
      ...(reason !== undefined || judgement === undefined ? {} : { judgement }),
      seq: seq++,
      at: new Date(now()).toISOString(),
    })
  }
  finished.push(...(await settledWorkers(opts, events, terminal, parentId, now)))
  signal.throwIfAborted()
  return { events: (await opts.journal.loadTree(opts.runId)) ?? events, recoveries, finished }
}

/**
 * The workers an earlier process settled while their environment still stood, as one that ended over
 * its budget holds it for a larger one. Only the process that ran a worker can continue it there,
 * so in this one nothing waits for that environment.
 */
async function settledWorkers(
  opts: ResumeStores,
  events: SpawnEvent[],
  terminal: ReadonlySet<NodeId>,
  parentId: NodeId,
  now: () => number,
): Promise<FinishedWorker[]> {
  const owned = new Map<NodeId, SpawnEvent[]>()
  for (const event of events) {
    if (!terminal.has(event.id)) continue
    // Only what its latest invocation did counts.
    if (event.kind === 'spawned' || event.kind === 'execution-input') owned.set(event.id, [])
    owned.get(event.id)?.push(event)
  }
  const finished: FinishedWorker[] = []
  for (const node of events) {
    if (node.kind !== 'spawned' || node.parent !== parentId) continue
    const current = owned.get(node.id) ?? []
    const recorded = current.find(
      (event): event is RecordedResult => event.kind === 'execution-result',
    )
    if (recorded === undefined) continue
    const unreleased = await finishedWorker(node, recorded, current, events, terminal, opts, now)
    if (unreleased !== undefined) finished.push(unreleased)
  }
  return finished
}

/**
 * What releases the environment of a worker that ended with a saved result. Its process died before
 * its teardown, and no later process runs the worker again. Undefined when no environment is left,
 * when a later worker continues in it, or when it is kept on purpose: for a worker that waits for
 * money, with its files for the run's owner, or as the only copy of a workspace.
 */
async function finishedWorker(
  node: Spawned,
  recorded: RecordedResult,
  current: SpawnEvent[],
  events: SpawnEvent[],
  terminal: ReadonlySet<NodeId>,
  opts: ResumeStores,
  now: () => number,
): Promise<FinishedWorker | undefined> {
  const { recoverExecutor, runId: rootId, journal, blobs } = opts
  const admissions = current.flatMap((event) =>
    event.kind === 'execution-admitted' ? [event.admission] : [],
  )
  const environment = admissions.find((admission) => admission.phase === 'environment')
  const next = events.find(
    (event) =>
      event.kind === 'spawned' &&
      event.continues?.ofWorker === node.id &&
      event.continues.environmentId === environment?.environmentId,
  )
  const later = next === undefined ? [] : events.filter((event) => event.id === next.id)
  // A later worker that ended before the environment was its own leaves it to this one, unless it
  // left the files to the run's owner.
  const continued =
    next !== undefined &&
    (!terminal.has(next.id) ||
      later.some(
        (event) =>
          (event.kind === 'execution-admitted' && event.admission.phase === 'environment') ||
          (event.kind === 'paused' && event.keptEnvironment?.state === 'left'),
      ))
  const gone = [...current, ...later].some(
    (event) =>
      event.kind === 'teardown-confirmed' ||
      (event.kind === 'environment-teardown' &&
        event.destroyed &&
        event.environmentId === environment?.environmentId),
  )
  const paused = current.flatMap((event) => (event.kind === 'paused' ? [event] : [])).at(-1)
  // One that waited for money and then finished has its result after that wait.
  const waits =
    !current.some(closesCursorSlot) &&
    moneyWaitOf(current.slice(current.indexOf(recorded))) !== undefined
  const kept = current.some(
    (event) =>
      // The provider closed it, and only its own record still says that its agent may run.
      (event.kind === 'environment-teardown' &&
        event.stopUnproven === true &&
        event.environmentId === environment?.environmentId) ||
      (event.kind === 'teardown-unconfirmed' &&
        event.kept?.some(
          (ref) => ref.keptFor === 'evidence' && ref.environmentId === environment?.environmentId,
        )),
  )
  if (
    !recoverExecutor ||
    node.ownedTreeRoot !== undefined ||
    environment === undefined ||
    gone ||
    continued ||
    kept ||
    waits ||
    paused?.keptEnvironment?.state === 'left'
  )
    return undefined
  const { provider, environmentId } = environment
  const owner = { rootId, nodeId: node.id, journal, blobs, priorEvents: events, now }
  if ((await ownerWorkspaceRetentionFailures(events, owner)).has(environmentId)) return undefined
  return {
    spawned: node,
    admissions,
    outRef: recorded.outRef,
    environment: { provider, environmentId },
    transcribed: () => holdsHarnessTranscript(current.slice(current.indexOf(recorded)), blobs),
    prepare: async () => {
      const tasks = events.flatMap((event) =>
        event.id === node.id && event.kind === 'execution-input' ? [event.taskRef] : [],
      )
      if (!node.profileRef || tasks.length === 0)
        throw new RuntimeRunStateError(`'${node.id}' has no exact profile and task bytes`)
      const profile = agentProfileSchema.parse(await blobs.get(node.profileRef))
      const task = await blobs.get(tasks[0]!)
      const prepared = prepareRetainedExecutor(recoverExecutor, { spawned: node, profile, task })
      return {
        task: await blobs.get(tasks.at(-1)!),
        spec: prepared?.spec ?? { profile, harness: null, execution: node.identity },
        factory: prepared?.factory ?? recoverExecutor,
      }
    },
  }
}

/**
 * The later invocation a leaf was running when its process stopped: its own task, and the
 * environment admission of the invocation before it, which it continued in. The execution id is
 * derived from the input sequence exactly as the live scope derived it.
 */
async function leafContinuation(
  node: Spawned,
  owned: SpawnEvent[],
  latestInput: Extract<SpawnEvent, { kind: 'execution-input' }>,
  opts: ResumeStores,
  refusedRun: AgentExactRunControlRef | undefined,
): Promise<RetainedLeafContinuation> {
  const before = owned.slice(0, owned.indexOf(latestInput))
  const priorSession = [...before]
    .reverse()
    .flatMap((event) =>
      event.kind === 'execution-admitted' && event.admission.phase === 'environment'
        ? [event.admission]
        : [],
    )[0]
  if (priorSession === undefined) {
    throw new RuntimeRunStateError(
      `cannot recover '${node.id}': its continuation names no environment it continued in`,
    )
  }
  const priorResult = [...before]
    .reverse()
    .find((event): event is RecordedResult => event.kind === 'execution-result')
  if (priorResult === undefined) {
    throw new RuntimeRunStateError(
      `cannot recover '${node.id}': its continuation has no committed predecessor result`,
    )
  }
  await assertRecordedResult(node, priorResult, owned, opts)
  // A pause before that result is one that this invocation's own turn ended.
  // An input that is not journaled yet told the worker nothing.
  const journaled = refusedRun === undefined ? owned : before
  const moneyWait = moneyWaitOf(journaled.slice(owned.indexOf(priorResult)), priorSession)
  const task = await opts.blobs.get(latestInput.taskRef)
  if (task === undefined || contentAddress(task) !== latestInput.taskRef) {
    throw new RuntimeRunStateError(`continuation task for '${node.id}' is missing or corrupt`)
  }
  return {
    task,
    inputSeq: latestInput.seq,
    executionId: leafContinuationExecutionId(node.id, latestInput.seq),
    priorSession,
    priorSpent: priorResult.spent,
    ...(latestInput.modelSelection && { modelSelection: latestInput.modelSelection }),
    ...(latestInput.previousRun && { previousRun: latestInput.previousRun }),
    ...(moneyWait && { moneyWait: { ...moneyWait, ...(refusedRun && { refusedRun }) } }),
  }
}

/** A leaf's wait for its payer's money, by the last pause among its `events`, in the environment of
 *  `session`. */
function moneyWaitOf(
  events: ReadonlyArray<SpawnEvent>,
  session?: RetainedRunEnvironmentAdmission,
): RetainedMoneyWait | undefined {
  const pause = events.filter((event) => event.kind === 'paused').at(-1)
  if (pause?.kind !== 'paused' || pause.moneySince === undefined) return undefined
  const later = events.slice(events.indexOf(pause))
  // Only a computer that runs again gets a turn.
  const runs = later.some(({ kind }) => kind === 'execution-admitted')
  const told = later.some(({ kind }) => kind === 'execution-input')
  const stopped = pause.keptEnvironment?.state === 'stopped'
  const { files } = pause
  return {
    since: pause.moneySince,
    ...(files && { files: told ? { filesystemId: files.filesystemId } : files }),
    ...(session !== undefined &&
      !runs && {
        keptEnvironment: {
          provider: session.provider,
          environmentId: session.environmentId,
          stopped,
        },
      }),
  }
}

/** The next input of a leaf whose process stopped while it waited for money, not journaled yet. */
async function continuationInput(
  { blobs }: ResumeStores,
  refused: RecordedResult,
  before: Extract<SpawnEvent, { kind: 'execution-input' }>,
  now: () => number,
): Promise<Extract<SpawnEvent, { kind: 'execution-input' }>> {
  const taskRef = contentAddress(LEAF_CONTINUATION_TASK)
  const modelSelection = refused.modelChanges?.at(-1) ?? before.modelSelection
  await blobs.put(taskRef, LEAF_CONTINUATION_TASK)
  return {
    kind: 'execution-input',
    id: refused.id,
    taskRef,
    ...(modelSelection && { modelSelection }),
    seq: before.seq + 1,
    at: new Date(now()).toISOString(),
  }
}

/**
 * A node that continues a settled node's held environment, recovered in its first invocation: it
 * runs in the environment and session of its predecessor's last environment admission, so the
 * recovery neither creates a second environment nor leaves the held one behind. After a budget stop
 * the node has a key; without one, its manager called a finished worker back with this task. Its
 * input was journaled before its computer started, so a rebuild since then is added to it here.
 */
function heldContinuation(
  node: Spawned,
  events: ReadonlyArray<SpawnEvent>,
  latestInput: Extract<SpawnEvent, { kind: 'execution-input' }>,
  admissions: readonly RetainedRunAdmission[],
  task: unknown,
): RetainedLeafContinuation {
  const continues = node.continues!
  const priorSession = [...events]
    .reverse()
    .flatMap((event) =>
      event.id === continues.ofWorker &&
      event.kind === 'execution-admitted' &&
      event.admission.phase === 'environment'
        ? [event.admission]
        : [],
    )[0]
  if (priorSession === undefined || priorSession.environmentId !== continues.environmentId) {
    throw new RuntimeRunStateError(
      `cannot recover '${node.id}': '${continues.ofWorker}' has no admission for the environment it continues`,
    )
  }
  const own = events.filter((event) => event.id === node.id)
  const moneyWait = moneyWaitOf(own, priorSession)
  const named = own.flatMap((event) => (event.kind === 'paused' ? (event.files ?? []) : []))
  const back = named.at(-1) ?? continues.files
  const files = back && { files: { filesystemId: back.filesystemId } }
  // No stop named its files, and it runs: another stop would hit the turn that may run in it.
  const awake =
    back === undefined &&
    own.some((event) => event.kind === 'paused' && event.signal === COMPUTER_STARTED)
  const first = node.key === undefined ? task : BUDGET_CONTINUATION_TASK
  // Its computer can sleep until its first turn is sent.
  const unsent = !admissions.some((admission) => admission.phase === 'dispatched')
  return {
    task: back?.restored ? afterRebuild(first) : first,
    inputSeq: latestInput.seq,
    executionId: node.id,
    priorSession,
    ...(latestInput.modelSelection && { modelSelection: latestInput.modelSelection }),
    ...(latestInput.previousRun && { previousRun: latestInput.previousRun }),
    ...(unsent && { continued: { ...files, ...(awake && { awake }) } }),
    ...(moneyWait && { moneyWait: { ...moneyWait, ...files } }),
  }
}

async function assertRecordedResult(
  node: Spawned,
  result: RecordedResult,
  events: SpawnEvent[],
  opts: ResumeStores,
): Promise<void> {
  const before = events.slice(0, events.indexOf(result))
  const materialized = [...before]
    .reverse()
    .find((event) => event.kind === 'materialized' || event.kind === 'seat-materialized')
  const receipt = materialized?.receipt
  const binding = [...before].reverse().find((event) => event.kind === 'execution-bound')?.binding
  if (
    receipt?.status !== 'known' ||
    binding?.status !== 'known' ||
    (receipt.runtime !== node.runtime &&
      !movedBySeat(before.slice(0, before.indexOf(materialized!)), receipt.runtime)) ||
    receipt.authoredProfileDigest !== node.identity?.profileDigest ||
    binding.materializationReceiptDigest !== canonicalCandidateDigest(receipt)
  ) {
    throw new RuntimeRunStateError(
      `retained result '${node.id}' has no matching execution evidence`,
    )
  }
  assertValidSpend(result.spent, `retained result '${result.id}'`)
  const output = await opts.blobs.get(result.outRef)
  if (output === undefined || contentAddress(output) !== result.outRef)
    throw new RuntimeRunStateError(`retained result '${result.id}' is missing or corrupt`)
}

/** The committed work + cursor maxima the supervisor hands a resumed scope. Shaped to spread
 *  into `ScopeArgs.resumeFrom`. */
export type ScopeResumeState = NonNullable<ScopeArgs['resumeFrom']> & {
  readonly events: readonly SpawnEvent[]
  readonly recoveries: readonly RetainedChildRecovery[]
}

/** Latest keyed attempts, resolved against durable settlements. An interrupted inline
 * invocation died with its process; remote invocations remain in doubt. */
function keyedAssignments(
  events: SpawnEvent[],
  settled: ReadonlyArray<Settled<unknown>>,
): ReadonlyMap<string, ResumedKeyState<unknown>> {
  const byId = new Map(settled.map((s) => [s.handle.id, s]))
  const keys = new Map<string, ResumedKeyState<unknown>>()
  const spawns = events
    .filter(
      (ev): ev is Extract<SpawnEvent, { kind: 'spawned' }> =>
        ev.kind === 'spawned' && ev.parent !== undefined,
    )
    .sort((a, b) => a.seq - b.seq)
  for (const ev of spawns) {
    if (ev.key === undefined) continue
    if (ev.identity === undefined) {
      throw new RuntimeRunStateError(
        `supervisor: keyed node '${ev.id}' has no durable execution identity`,
      )
    }
    const s = byId.get(ev.id)
    keys.set(
      ev.key,
      s === undefined
        ? ev.runtime === 'inline'
          ? {
              id: ev.id,
              label: ev.label,
              identity: ev.identity,
              state: 'down',
              reason: `interrupted: the process died with '${ev.label}' in flight and its '${ev.runtime}' runtime cannot outlive that process, so the resume proves the attempt dead`,
            }
          : { id: ev.id, label: ev.label, identity: ev.identity, state: 'in-doubt' }
        : {
            id: ev.id,
            label: ev.label,
            identity: ev.identity,
            state: s.kind === 'done' ? 'completed' : 'down',
            settled: s,
          },
    )
  }
  return keys
}

/** Child reservations whose spawn was durable, whose terminal record never landed, and whose
 *  reservation was never reconciled: the process died with them in flight, so nothing observed
 *  their spend and the ceiling is the only sound charge. An open node with a `reconciled` record is
 *  not uncertain in that sense — its floor is measured evidence and is charged by
 *  {@link sumMeasuredSpendFromEvents}, never here, so the two readers cannot charge one node twice. */
function uncertainSpawnBudgets(
  events: SpawnEvent[],
  recovered: ReadonlySet<NodeId> = new Set(),
): Budget[] {
  const terminal = new Set(events.filter(closesCursorSlot).map((event) => event.id))
  const reconciled = openReconciledFloors(events)
  const granted = new Set(
    events.filter((event) => event.kind === 'admission-granted').map((event) => event.id),
  )
  const unknown = events
    .filter(
      (event): event is Spawned =>
        event.kind === 'spawned' &&
        event.parent !== undefined &&
        !terminal.has(event.id) &&
        !reconciled.has(event.id) &&
        !recovered.has(event.id) &&
        (event.attemptId === undefined || granted.has(event.id)) &&
        // Inline work died with its process; only external executions remain uncertain.
        event.runtime !== 'inline',
    )
    .map((event) => event.budget)
  return unknown
}

function openReconciledFloors(events: readonly SpawnEvent[]) {
  const terminal = new Set(events.filter(closesCursorSlot).map((event) => event.id))
  const floors = new Map<NodeId, Extract<SpawnEvent, { kind: 'reconciled' }>>()
  for (const event of events) {
    if (
      event.kind === 'reconciled' &&
      !terminal.has(event.id) &&
      event.seq > (floors.get(event.id)?.seq ?? -1)
    )
      floors.set(event.id, event)
  }
  return floors
}

function heldSpawnBudgets(
  events: readonly SpawnEvent[],
  recovered: ReadonlySet<NodeId> = new Set(),
): Array<{ id: NodeId; budget: Budget; custody?: Budget }> {
  const floors = new Map<NodeId, Reconciled>()
  for (const event of events)
    if (event.kind === 'reconciled' && event.seq > (floors.get(event.id)?.seq ?? -1))
      floors.set(event.id, event)
  const spawns = new Map(
    events
      .filter((event): event is Spawned => event.kind === 'spawned')
      .map((event) => [event.id, event]),
  )
  const terminal = new Map(
    events
      .filter(
        (event): event is Extract<SpawnEvent, { kind: 'settled' | 'cancelled' }> =>
          event.kind === 'settled' || event.kind === 'cancelled',
      )
      .map((event) => [event.id, event]),
  )
  return [...spawns].flatMap(([id, spawned]) => {
    const floor = floors.get(id),
      closed = terminal.get(id)
    const legacy =
      spawned.attemptId === undefined && (!closed || closed.retainedExecution !== undefined)
    const accepted = events.some((event) => event.id === id && event.kind === 'execution-result')
    const completedLeaf =
      spawned.ownedTreeRoot === undefined &&
      closed?.spent !== undefined &&
      closed.retainedExecution !== 'release-unconfirmed' &&
      ((closed.kind === 'settled' && closed.status === 'done') || accepted)
    // A normal leaf can close without a floor. Its grant still backs physical custody;
    // a terminal usage receipt alone is not a resource-teardown acknowledgement.
    let reservation =
      floor?.reservation ??
      ((floor && legacy) || (completedLeaf && accepted && spawned.parent !== undefined)
        ? spawned.budget
        : undefined)
    if (reservation && completedLeaf && closed?.spent) {
      const owned = events.filter((event) => event.id === id)
      const lastAdmission = owned.reduce(
        (last, event, index) =>
          event.kind === 'admission-granted' || event.kind === 'execution-admitted' ? index : last,
        -1,
      )
      const cleanupConfirmed =
        closed.retainedExecution === 'released' ||
        owned.some((event, index) => event.kind === 'teardown-confirmed' && index > lastAdmission)
      reservation = completedLeafBacking(
        reservation,
        closed.spent,
        floor?.spent ?? zeroSpend(),
        cleanupConfirmed,
      )
    }
    if (recovered.has(id) || !reservation) return []
    const custody =
      completedLeaf && accepted && spawned.parent !== undefined && reservation.resources
        ? {
            resources: Object.fromEntries(
              Object.entries(spawned.budget.resources ?? reservation.resources).map(
                ([name, value]) => [
                  name,
                  {
                    unit: value.unit,
                    limit:
                      closed?.spent?.resources?.[name]?.known === true
                        ? (reservation.resources?.[name]?.limit ?? 0)
                        : 0,
                  },
                ],
              ),
            ),
          }
        : undefined
    return [
      {
        id,
        budget: {
          ...reservation,
          ...(reservation.resources
            ? {
                resources: Object.fromEntries(
                  Object.entries(reservation.resources).map(([name, value]) => [
                    name,
                    { ...value, limit: value.limit - (custody?.resources[name]?.limit ?? 0) },
                  ]),
                ),
              }
            : {}),
          maxTokens: reservation.maxTokens ?? 0,
          maxIterations: reservation.maxIterations ?? 0,
          maxUsd: reservation.maxUsd ?? 0,
        },
        ...(custody && Object.values(custody.resources).some((value) => value.limit > 0)
          ? { custody }
          : {}),
      },
    ]
  })
}

/** Highest `seq` among events matching `pred`, or `-1` when none match (so a resumed scope's
 *  first new ordinal/seq is 0 — the same start a fresh scope uses). */
function maxSeqOf(events: SpawnEvent[], pred: (ev: SpawnEvent) => boolean): number {
  let max = -1
  for (const ev of events) if (pred(ev) && ev.seq > max) max = ev.seq
  return max
}

/** Closed cursor seqs and open retained floors both reserve their original positions.
 * Recovery must allocate above both so a later heal cannot collide with new delivery. */
function reservedCursorFloor(events: SpawnEvent[]): number {
  return Math.max(
    maxSeqOf(events, closesCursorSlot),
    events.reduce(
      (max, event) =>
        event.kind === 'reconciled' && event.settledSeq !== undefined
          ? Math.max(max, event.settledSeq)
          : max,
      -1,
    ),
  )
}

/** Durable measured costs plus conservative unmeasured ceilings and remaining backing.
 * Unknown flags distinguish those charges from observed spend. */
export function sumSpendFromEvents(events: SpawnEvent[]): {
  childWork: Spend
  driverInference: Spend
} {
  const totals = sumMeasuredSpendFromEvents(events)
  const rootBudget = events.find(
    (event): event is Spawned => event.kind === 'spawned' && event.parent === undefined,
  )?.budget
  let remainingRootTokens = Math.max(
    0,
    (rootBudget?.maxTokens ?? 0) -
      chargedTokens(totals.childWork.tokens) -
      chargedTokens(totals.driverInference.tokens),
  )
  let remainingRootIterations = Math.max(
    0,
    (rootBudget?.maxIterations ?? 0) -
      totals.childWork.iterations -
      totals.driverInference.iterations,
  )
  let remainingRootUsd = Math.max(
    0,
    (rootBudget?.maxUsd ?? 0) - totals.childWork.usd - totals.driverInference.usd,
  )
  for (const budget of uncertainSpawnBudgets(events)) {
    const unknown = withBudgetResources(zeroSpend(), budget)
    Object.assign(totals.childWork, addResourceSpend(totals.childWork.resources, unknown.resources))
    const iterationCharge = budget.maxIterations ?? remainingRootIterations
    totals.childWork.iterations += iterationCharge
    remainingRootIterations = Math.max(0, remainingRootIterations - iterationCharge)
    // The numeric value is the charged upper bound, not a fabricated measurement. The false flag
    // makes that distinction machine-readable in every report.
    const tokenCharge = budget.maxTokens ?? remainingRootTokens
    totals.childWork.tokens.input += tokenCharge
    remainingRootTokens = Math.max(0, remainingRootTokens - tokenCharge)
    totals.childWork.tokensKnown = false
    const usdCharge = budget.maxUsd ?? (rootBudget?.maxUsd !== undefined ? remainingRootUsd : 0)
    totals.childWork.usd += usdCharge
    totals.childWork.usdKnown = false
    remainingRootUsd = Math.max(0, remainingRootUsd - usdCharge)
  }
  for (const { budget: held } of heldSpawnBudgets(events)) {
    totals.childWork = addSpend(totals.childWork, {
      ...zeroSpend(),
      iterations: held.maxIterations ?? 0,
      tokens: { input: held.maxTokens ?? 0, output: 0 },
      tokensKnown: (held.maxTokens ?? 0) === 0,
      usd: held.maxUsd ?? 0,
      usdKnown: (held.maxUsd ?? 0) === 0,
      ...(held.resources === undefined
        ? {}
        : {
            resources: Object.fromEntries(
              Object.entries(held.resources).map(([name, value]) => [
                name,
                { unit: value.unit, amount: value.limit, known: value.limit === 0 },
              ]),
            ),
          }),
    })
  }
  return totals
}

export function sumMeasuredSpendFromEvents(events: SpawnEvent[], ownerId?: NodeId) {
  const budgets = new Map(
    events.flatMap((event) =>
      event.kind === 'spawned' ? [[event.id, event.budget] as const] : [],
    ),
  )
  let childWork = zeroSpend()
  let driverInference = zeroSpend()
  const owners = new Map<NodeId, Spend>()
  // Latest open floors are cumulative child work; terminal costs replace their spend only.
  const floors = openReconciledFloors(events)
  for (const ev of events) {
    if (ev.kind === 'settled' || ev.kind === 'cancelled')
      childWork = addSpend(
        childWork,
        withBudgetResources(
          ev.spent ?? { ...zeroSpend(), tokensKnown: false, usdKnown: false },
          budgets.get(ev.id) ?? {},
        ),
      )
    else if (ev.kind === 'metered')
      owners.set(ev.id, addSpend(owners.get(ev.id) ?? zeroSpend(), ev.spend))
  }
  for (const [id, floor] of floors) {
    childWork = addSpend(childWork, withBudgetResources(floor.spent, budgets.get(id) ?? {}))
  }
  for (const [id, spend] of owners) {
    driverInference = addSpend(driverInference, withBudgetResources(spend, budgets.get(id) ?? {}))
  }
  const owner = ownerId === undefined ? undefined : owners.get(ownerId)
  return { childWork, driverInference, owner }
}

/** Restore the same journal projection and accounting for root and nested scopes. @internal */
export async function prepareScopeResume(
  opts: ResumeStores,
  events: SpawnEvent[],
  signal: AbortSignal,
  now: () => number,
  parentId = opts.runId,
  /** A terminal entry restores cleanup descriptors, never slot heals or execution. */
  settleOnly = false,
): Promise<{ resumeFrom: ScopeResumeState; poolRestore: BudgetPoolRestore }> {
  // Heal the forest once at root entry; nested restore uses already healed events.
  if (!settleOnly && parentId === opts.runId && (await healReleasedSlots(opts, signal, now)) > 0) {
    events = (await opts.journal.loadTree(opts.runId)) ?? events
  }
  if (settleOnly) signal = new AbortController().signal
  const prepared = await prepareInterruptedExecutors(
    opts,
    events,
    signal,
    now,
    parentId,
    settleOnly,
  )
  const prior = prepared.events
  const recovering = new Set(prepared.recoveries.map((item) => item.spawned.id))
  // Recovery attaches its original ticket to the prefix and backing seeded below.
  // Exclude them here so the pool credits them exactly once before admitting any new work.
  const measuredEvents = prior.filter(
    (event) =>
      (event.kind !== 'metered' && event.kind !== 'reconciled') || !recovering.has(event.id),
  )
  const measured = sumMeasuredSpendFromEvents(measuredEvents, parentId)
  const hasCommittedEvidence = measuredEvents.some(
    (event) =>
      event.kind === 'metered' ||
      event.kind === 'reconciled' ||
      event.kind === 'settled' ||
      event.kind === 'cancelled',
  )
  const settled = await replaySpawnTree(opts.journal, opts.blobs, opts.runId)
  if (!settleOnly) signal.throwIfAborted()
  const holds = heldSpawnBudgets(prior, recovering)
  const poolRestore: BudgetPoolRestore = {
    ...(hasCommittedEvidence
      ? { committed: addSpend(measured.childWork, measured.driverInference) }
      : {}),
    owner: measured.owner,
    uncertainReservations: uncertainSpawnBudgets(prior, recovering),
    heldReservations: holds.map(({ budget }) => budget),
  }
  budgetRecoverySeeds.set(poolRestore, [
    ...prepared.recoveries.map(({ spawned }) => {
      const owned = prior.filter((event) => event.id === spawned.id)
      const totals = sumMeasuredSpendFromEvents(owned)
      const floor = owned.filter((event) => event.kind === 'reconciled').at(-1)
      const reservation =
        floor?.reservation ??
        (spawned.attemptId === undefined ||
        owned.some((event) => event.kind === 'admission-granted')
          ? spawned.budget
          : undefined)
      return {
        id: spawned.id,
        spent: withBudgetResources(
          addSpend(totals.childWork, totals.driverInference),
          spawned.budget,
          true,
        ),
        held: {
          ...(spawned.budget.maxTokens === undefined
            ? {}
            : { maxTokens: reservation?.maxTokens ?? 0 }),
          ...(spawned.budget.maxIterations === undefined
            ? {}
            : { maxIterations: reservation?.maxIterations ?? 0 }),
          ...(spawned.budget.maxUsd === undefined ? {} : { maxUsd: reservation?.maxUsd ?? 0 }),
          ...(spawned.budget.resources === undefined
            ? {}
            : {
                resources: Object.fromEntries(
                  Object.entries(spawned.budget.resources).map(([name, value]) => [
                    name,
                    { unit: value.unit, limit: reservation?.resources?.[name]?.limit ?? 0 },
                  ]),
                ),
              }),
        },
      }
    }),
    ...holds.flatMap(({ id, custody }) =>
      custody ? [{ id, spent: zeroSpend(), held: custody, closed: true as const }] : [],
    ),
  ])
  return {
    poolRestore,
    resumeFrom: {
      events: prior,
      recoveries: prepared.recoveries,
      finished: prepared.finished,
      settled,
      view: materializeTreeView(prior),
      maxSpawnOrdinal: maxSeqOf(prior, (event) => event.kind === 'spawned'),
      // An open node's journaled cursor seq is reserved across processes: the resumed scope must
      // never mint it for another node, or the heal above could only ever collide.
      maxCursorSeq: reservedCursorFloor(prior),
      keys: keyedAssignments(prior, settled),
      priorSpend: sumMeasuredSpendFromEvents(prior),
    },
  }
}
