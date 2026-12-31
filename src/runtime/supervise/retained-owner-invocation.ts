import { contentAddress, contentAddressInSlices } from '../../durable/content-address'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import { ValidationError } from '../../errors'
import { taskToTurnInput } from '../environment-provider/provider-turn-input'
import { environmentLookupDeadline } from '../retained-interactive-lifecycle'
import { stopRetainedNativeExecution } from '../retained-native-stop'
import type { RetainedRunAdmission, RetainedRunEnvironmentAdmission } from '../retained-run-types'
import { addSpend, zeroSpend } from '../util'
import { runAbortable } from './abortable'
import {
  DriverAttemptsExhaustedError,
  type DriverAttemptStop,
  spentCreateKey,
} from './driver-attempt-evidence'
import { driverWorkInDoubt } from './driver-in-doubt'
import { errMessage, errorText } from './error-message'
import { notifyExecutionAdmitted } from './executor-observation'
import { executorFailureReason } from './executor-outcome'
import {
  executorEvidenceWriter,
  partialProvisionIdentity,
  type RetainedExecutionPendingError,
  type RetainedWorkspaceRestore,
  type RetainedWorkspaceRestoreReceipt,
  SeatCheckpointProofError,
  spentKeyRefusalOf,
} from './retained-executor'
import { ownerProviderCapabilities, restoreBefore } from './retained-owner-environment-recovery'
import {
  abandonInputAdmittedIntoDebt,
  reconcileOwnerWorkspaceBeforeReuse,
  unusableEnvironmentIds,
} from './retained-owner-evidence'
import { nextNativeModelSelection } from './retained-owner-model-selection'
import {
  type OwnerRegistration,
  type OwnerState,
  owners,
  readWindows,
} from './retained-owner-state'
import { preemptRotationCaptures } from './retained-owner-turn-lifecycle'
import {
  ownerMaterializationStates,
  recordScopeOwnerHarnessTranscript,
} from './scope-owner-materialization'
import { detachedSnapshot } from './snapshot'
import { assertValidSpend } from './spend-validation'
import { binaryTextStore } from './stored-binary-text'
import { traceRootWriter } from './trace-root'
import type { ExecutorResult, Scope, SpawnEvent } from './types'

/** The scope owns these writers; provider adapters receive only the restricted context. */
export function registerScopeRetainedOwner(scope: Scope<unknown>, args: OwnerRegistration): void {
  const events = args.priorEvents.filter((event) => 'id' in event && event.id === args.nodeId)
  const taskEvent = [...events].reverse().find((event) => event.kind === 'execution-input')
  const start = taskEvent === undefined ? 0 : events.indexOf(taskEvent)
  const attempt = events.slice(start)
  const admissions = attempt.flatMap((event) =>
    event.kind === 'execution-admitted' ? [event.admission] : [],
  )
  const acceptedRef = [...attempt].reverse().find((event) => event.kind === 'execution-result')
  const acceptedConsumed =
    acceptedRef?.kind === 'execution-result' && failedTurnReplayed(attempt, acceptedRef)
  const records = events.flatMap((event) => (event.kind === 'driver-attempt' ? [event.record] : []))
  let observed = records.filter((record) => record.observed).at(-1)?.observed
  const priorSession = taskEvent === undefined ? undefined : committedSession(events, start)
  let sequence = Math.max(0, ...events.map((event) => ('seq' in event ? event.seq : 0)))
  const traceRoots = traceRootWriter(args.blobs, args.nodeId)
  const state: OwnerState = {
    args,
    admissions,
    // Events before the recorded read position are not read again, so their changes come with it.
    modelChanges: admissions.some(
      (row) => row.phase === 'dispatched' && row.controlRef.executionId === observed?.executionId,
    )
      ? [...(observed?.modelChanges ?? [])]
      : [],
    nextSequence: () => {
      state.journaledAt = Date.now()
      return ++sequence
    },
    ...(taskEvent?.kind === 'execution-input'
      ? {
          taskRef: taskEvent.taskRef,
          inputSequence: taskEvent.seq,
          leadMessageIds: taskEvent.leadMessageIds,
          modelSelection: taskEvent.modelSelection,
          previousRun: taskEvent.previousRun,
        }
      : {}),
    ...(acceptedRef?.kind === 'execution-result' ? { acceptedRef } : {}),
    ...(acceptedConsumed ? { acceptedConsumed } : {}),
    ...(priorSession ? { priorSession } : {}),
    context: {
      now: args.now,
      get executionId() {
        if (state.inputSequence === undefined)
          throw new ValidationError('retained owner input was not committed')
        return `${args.nodeId}:input:${state.inputSequence}`
      },
      get previousRun() {
        return state.previousRun
      },
      get modelSelection() {
        return state.modelSelection
      },
      get modelChanges() {
        return state.modelChanges
      },
      get priorSession() {
        return state.priorSession
      },
      get newSession() {
        if (state.priorSession === undefined) return false
        // A replay after a restart or a lost connection keeps the session its intent names: a
        // context transition starts one that no setting repeats.
        const intent = admissions.find((admission) => admission.phase === 'intent')
        return intent === undefined
          ? state.freshSessions === true
          : intent.sessionId !== state.priorSession.sessionId
      },
      // Kept alive for a later deliberate invocation; the scope releases it when the manager ends.
      preserveEnvironment: true,
      dollarStop: () => scope.budget.usdStop,
      admissions,
      get restoreWorkspace() {
        return state.restore
      },
      onWorkspaceRestored: async (receipt: RetainedWorkspaceRestoreReceipt) => {
        await args.journal.appendEvent(args.rootId, {
          kind: 'workspace-restored',
          id: args.nodeId,
          provider: receipt.checkpoint.provider,
          environmentId: receipt.environmentId,
          checkpointId: receipt.checkpoint.checkpointId,
          sourceEnvironmentId: receipt.checkpoint.source.environmentId,
          verified: receipt.verified,
          ...(receipt.detail === undefined ? {} : { detail: receipt.detail }),
          seq: state.nextSequence(),
          at: new Date(args.now()).toISOString(),
        })
      },
      get observed() {
        return observed === undefined || state.modelChanges.length === 0
          ? observed
          : { ...observed, modelChanges: [...state.modelChanges] }
      },
      onObserved: (position) => {
        observed = position
      },
      onAdmission: async (admission) => {
        const attemptId = ownerMaterializationStates.get(scope)?.attemptId
        scope.signal.throwIfAborted()
        const prior = admissions.find((record) => record.phase === admission.phase)
        if (prior !== undefined) {
          if (contentAddress(prior) !== contentAddress(admission)) {
            throw new ValidationError('retained owner admission conflicts with its committed phase')
          }
          return
        }
        await args.journal.appendEvent(args.rootId, {
          kind: 'execution-admitted',
          id: args.nodeId,
          admission: detachedSnapshot(admission, 'retained owner admission'),
          seq: ++sequence,
          at: new Date(args.now()).toISOString(),
        })
        scope.signal.throwIfAborted()
        admissions.push(detachedSnapshot(admission, 'retained owner admission'))
        if (admission.phase === 'dispatched')
          await offerSealedManagerInput(state, admission.controlRef.executionId)
        notifyExecutionAdmitted(
          args.hooks,
          args.rootId,
          args.nodeId,
          admission,
          args.now,
          attemptId,
        )
      },
      onEvidence: executorEvidenceWriter({
        journal: args.journal,
        blobs: args.blobs,
        rootId: args.rootId,
        nodeId: args.nodeId,
        nextSequence: () => state.nextSequence(),
        now: args.now,
        traceRoots,
      }),
      storeBinaryText: binaryTextStore(args.blobs),
      ...(args.blobs.openList === undefined ? {} : { openList: () => args.blobs.openList!() }),
      // Only a deferred runtime-owned owner has a kernel-minted attempt to bind its capture to.
      // An owner registered without one keeps its turn rather than failing on the missing channel.
      onHarnessTranscript: async (task, capture, result, trace) => {
        if (!ownerMaterializationStates.has(scope)) return
        await recordScopeOwnerHarnessTranscript(scope, task, capture, result, trace)
      },
      onEndOfTurnWork: (work) => {
        // The rotation yields when the turn ends, not when its capture starts.
        preemptRotationCaptures(state)
        const prior = state.turnEnd
        const settled = work.catch(() => undefined)
        state.turnEnd = prior === undefined ? settled : Promise.all([prior, settled]).then(() => {})
      },
      onResult: async (result) => {
        scope.signal.throwIfAborted()
        assertValidSpend(result.spent, 'retained owner result')
        executorFailureReason(result)
        const outRef = await contentAddressInSlices(result.out)
        await args.blobs.put(outRef, result.out)
        scope.signal.throwIfAborted()
        // The abort is decided once the result is stored: one while its events hash still commits.
        const traceRoot = await traceRoots.write(outRef, result)
        const event: Extract<SpawnEvent, { kind: 'execution-result' }> = {
          kind: 'execution-result',
          id: args.nodeId,
          outRef,
          ...(traceRoot === undefined ? {} : { traceRoot }),
          spent: detachedSnapshot(result.spent, 'retained owner spend'),
          ...(result.verdict ? { verdict: result.verdict } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {}),
          ...(result.outputFormat === undefined ? {} : { outputFormat: result.outputFormat }),
          ...(state.modelChanges.length ? { modelChanges: [...state.modelChanges] } : {}),
          seq: ++sequence,
          at: new Date(args.now()).toISOString(),
        }
        await args.journal.appendEvent(args.rootId, event)
        state.acceptedRef = event
        state.acceptedConsumed = true
      },
    },
  }
  owners.set(scope, state)
}

/**
 * Whether a drive other than the one that ran this failed turn journaled an attempt after its
 * result. The drive that ran it records its failure under the attempt id its binding names; the
 * first drive after a restart replays it once under a new id. That record consumes the turn
 * durably: every later drive, in this process or after another restart, starts a new turn.
 */
function failedTurnReplayed(
  attempt: readonly SpawnEvent[],
  result: Extract<SpawnEvent, { kind: 'execution-result' }>,
): boolean {
  const at = attempt.indexOf(result)
  const bound = attempt.slice(0, at).filter((event) => event.kind === 'execution-bound')
  const last = bound.at(-1)
  const ranBy = last?.kind === 'execution-bound' ? last.binding.attemptId : undefined
  const byAnotherDrive = (event: SpawnEvent) =>
    event.kind === 'driver-attempt' && event.attemptId !== ranBy
  return attempt.slice(at + 1).some(byAnotherDrive) && executorFailureReason(result) !== undefined
}

/** Continue the latest committed environment, past abandoned ones. A live session stays. */
function committedSession(
  events: readonly SpawnEvent[],
  before: number,
): RetainedRunEnvironmentAdmission | undefined {
  let end = before
  for (;;) {
    const head = events.slice(0, end)
    const input = [...head].reverse().find((event) => event.kind === 'execution-input')
    if (input === undefined) return undefined
    const start = head.indexOf(input)
    const attempt = head.slice(start)
    const result = [...attempt].reverse().find((event) => event.kind === 'execution-result')
    if (result !== undefined) {
      return attempt
        .slice(0, attempt.indexOf(result))
        .reverse()
        .flatMap((event) =>
          event.kind === 'execution-admitted' && event.admission.phase === 'environment'
            ? [event.admission]
            : [],
        )[0]
    }
    if (!attempt.some((event) => event.kind === 'execution-abandoned')) return undefined
    end = start
  }
}

/**
 * The environment an invocation runs in: the one it was admitted into, or, before any, the one its
 * intent continued. A turn that continues a kept box is admitted with that box's idempotency key
 * and journals no environment admission until the provider returns the box.
 * board-conference-matrix-glm54-on-20261127a (spawn journal rows 132-136): Sandbox refused the
 * kept box's resume for 14 minutes, so the turn held only its intent when the run stopped.
 */
function invocationTarget(
  admissions: readonly RetainedRunAdmission[],
  owned: readonly SpawnEvent[],
  inputIndex: number,
): string | undefined {
  const environment = admissions.find((admission) => admission.phase === 'environment')
  if (environment?.phase === 'environment') return environment.environmentId
  const intent = admissions.find((admission) => admission.phase === 'intent')
  if (intent?.phase !== 'intent' || inputIndex < 0) return undefined
  const continued = committedSession(owned, inputIndex)
  return continued?.idempotencyKey === intent.idempotencyKey ? continued.environmentId : undefined
}

const ABANDON_STOP_TIMEOUT_MS = 30_000

async function releaseDeadRetainedExecution(
  state: OwnerState,
  events: readonly SpawnEvent[],
  scope: Scope<unknown>,
): Promise<void> {
  if (state.provider === undefined) return
  const dispatched = [...events]
    .reverse()
    .find((event) => event.kind === 'execution-admitted' && event.admission.phase === 'dispatched')
  if (dispatched?.kind !== 'execution-admitted' || dispatched.admission.phase !== 'dispatched')
    return
  await stopRetainedNativeExecution({
    provider: state.provider,
    controlRef: dispatched.admission.controlRef,
    signal: AbortSignal.any([scope.signal, AbortSignal.timeout(ABANDON_STOP_TIMEOUT_MS)]),
    now: state.args.now,
  })
}

/**
 * What an abandonment records when the driver ends on it, so a later process does not start another
 * invocation. A nested manager that still owns work in doubt records none: its node stays open, and
 * the process that recovers that work goes on under a new key.
 */
async function finalRetirement(
  { args }: OwnerState,
  failure: RetainedExecutionPendingError,
  stop: DriverAttemptStop | undefined,
): Promise<Pick<Extract<SpawnEvent, { kind: 'execution-abandoned' }>, 'final'>> {
  const refusal = stop === undefined ? undefined : spentKeyRefusalOf(failure.cause)
  if (stop === undefined || refusal === undefined) return {}
  if (args.nodeId !== args.rootId) {
    const tree = (await args.journal.loadTree(args.rootId)) ?? []
    const ended = new DriverAttemptsExhaustedError(failure, [], stop)
    if (driverWorkInDoubt(tree, args.nodeId, ended)) return {}
  }
  return { final: { stop, refusal } }
}

/** Abandon only after a confirmed stop. Without one, journal nothing. `finalStop` says the driver
 *  ends here ({@link finalRetirement}). */
export async function abandonScopeRetainedOwnerInvocation(
  scope: Scope<unknown>,
  failure: RetainedExecutionPendingError,
  failures: number,
  finalStop?: DriverAttemptStop,
): Promise<boolean> {
  const state = owners.get(scope)
  if (state === undefined || state.inputSequence === undefined) return false
  const { args } = state
  const owned = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const latestInput = [...owned].reverse().find((event) => event.kind === 'execution-input')
  if (latestInput?.kind !== 'execution-input' || latestInput.seq !== state.inputSequence)
    return false
  const attempt = owned.slice(owned.indexOf(latestInput))
  const closing = new Set(['execution-result', 'execution-abandoned'])
  if (attempt.some((event) => closing.has(event.kind))) return false
  const dispatched = [...attempt]
    .reverse()
    .flatMap((event) =>
      event.kind === 'execution-admitted' && event.admission.phase === 'dispatched'
        ? [event.admission]
        : [],
    )[0]
  const partial = partialProvisionIdentity(failure.cause)
  if (partial) {
    const admissions = attempt.flatMap((event) =>
      event.kind === 'execution-admitted' ? [event.admission] : [],
    )
    const intent = admissions.find((admission) => admission.phase === 'intent')
    const environment = admissions.find((admission) => admission.phase === 'environment')
    const continued = committedSession(owned, owned.indexOf(latestInput))
    const provider = state.provider
    if (
      dispatched ||
      !provider?.get ||
      intent?.provider !== provider.name ||
      intent.idempotencyKey !== partial.idempotencyKey ||
      continued?.idempotencyKey === partial.idempotencyKey ||
      (environment && environment.environmentId !== partial.allocationId)
    )
      return false
    // A partial-mount error identifies a box; only the provider can confirm it is gone.
    const signal = AbortSignal.any([scope.signal, environmentLookupDeadline()])
    try {
      const box = await runAbortable(
        () => provider.get!(partial.allocationId, { retry: { attempts: 1 } }),
        signal,
        'partial provision retirement check timed out',
      )
      if (box !== null) return false
    } catch {
      scope.signal.throwIfAborted()
      return false
    }
  }
  const stop =
    dispatched === undefined || state.provider === undefined
      ? undefined
      : await stopRetainedNativeExecution({
          provider: state.provider,
          controlRef: dispatched.controlRef,
          signal: AbortSignal.any([scope.signal, AbortSignal.timeout(ABANDON_STOP_TIMEOUT_MS)]),
          now: args.now,
        })
  scope.signal.throwIfAborted()
  const stopped = stop?.effect === 'cancelled' || stop?.effect === 'not_live'
  // Sandbox refused this invocation's create key because no box exists for it: nothing was
  // dispatched, and nothing of the invocation runs.
  const keySpent = dispatched === undefined && spentCreateKey(failure)
  // A timeout cannot prove the keyed create ended. Do not open a new key beside it.
  if (!stopped && !keySpent) return false
  const final = await finalRetirement(state, failure, finalStop)
  await args.journal.appendEvent(args.rootId, {
    kind: 'execution-abandoned',
    id: args.nodeId,
    inputSeq: latestInput.seq,
    pendingCause: failure.pendingCause,
    failures,
    detail: errorText(errMessage(failure)).slice(0, 2_048),
    outcome: 'stopped',
    ...final,
    ...(stop === undefined
      ? {}
      : {
          stop: {
            executionId: stop.executionId,
            effect: stop.effect,
            ...(stop.error === undefined ? {} : { error: stop.error }),
          },
        }),
    seq: state.nextSequence(),
    at: new Date(args.now()).toISOString(),
  })
  return true
}

/** A prior process may have offered an operation without writing its receipt. Recover only
 * requests admitted after this owner's last committed result, or before its first input. */
function unexposedLeadMessage(owned: readonly SpawnEvent[]): (id: string, at: number) => boolean {
  const sealed = new Set<string>()
  let inactiveSince = Number.NEGATIVE_INFINITY
  for (const event of owned) {
    if (event.kind === 'execution-input') {
      for (const id of event.leadMessageIds ?? []) sealed.add(id)
      inactiveSince = Number.POSITIVE_INFINITY
    } else if (event.kind === 'execution-result') inactiveSince = Date.parse(event.at)
  }
  return (id, at) => at > inactiveSince && !sealed.has(id)
}

async function offerSealedManagerInput(state: OwnerState, executionId: string): Promise<void> {
  for (const id of state.leadMessageIds ?? []) await state.managerInput?.offered(id, executionId)
}

/** Resume the original prompt. A fresh session starts a new harness session in the environment. */
export async function prepareScopeRetainedOwnerTask(
  scope: Scope<unknown>,
  task: unknown,
  session: 'native' | 'fresh' = 'native',
  includeManagerInput = false,
): Promise<unknown> {
  const state = owners.get(scope)
  if (!state) return task
  const { args } = state
  state.freshSessions = session === 'fresh'
  scope.signal.throwIfAborted()
  const owned = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const latestInput = [...owned].reverse().find((event) => event.kind === 'execution-input')
  if (latestInput?.kind === 'execution-input') {
    const attempt = owned.slice(owned.indexOf(latestInput))
    state.taskRef = latestInput.taskRef
    state.inputSequence = latestInput.seq
    state.admissions.splice(
      0,
      state.admissions.length,
      ...attempt.flatMap((event) => (event.kind === 'execution-admitted' ? [event.admission] : [])),
    )
    state.leadMessageIds = latestInput.leadMessageIds
    state.modelSelection = latestInput.modelSelection
    state.previousRun = latestInput.previousRun
    const dispatched = state.admissions.find((admission) => admission.phase === 'dispatched')
    if (dispatched?.phase === 'dispatched')
      await offerSealedManagerInput(state, dispatched.controlRef.executionId)
    const accepted = [...attempt].reverse().find((event) => event.kind === 'execution-result')
    if (accepted?.kind === 'execution-result') state.acceptedRef = accepted
  }
  // Do not dispatch a pending input over an uncertified historical workspace.
  if (state.taskRef !== undefined && state.acceptedRef === undefined) {
    // An abandoned input is not recovered, so its workspace takes the custody gate below.
    const abandoned =
      latestInput?.kind === 'execution-input' &&
      owned.slice(owned.indexOf(latestInput)).some((event) => event.kind === 'execution-abandoned')
    const indebted = await reconcileOwnerWorkspaceBeforeReuse(
      state,
      scope.signal,
      session === 'native' && !abandoned,
    )
    await abandonInputAdmittedIntoDebt(state, indebted)
  }
  const unusable = unusableEnvironmentIds(owned)
  const target = invocationTarget(
    state.admissions,
    owned,
    latestInput === undefined ? -1 : owned.indexOf(latestInput),
  )
  if (state.acceptedRef === undefined && target !== undefined && unusable.has(target)) {
    // Only loss of this invocation's target closes it. A turn whose intent named a box that is
    // now lost or retired cannot run there, and replaying it into a new box is another request.
    delete state.inputSequence
    delete state.taskRef
    state.admissions.length = 0
    delete state.priorSession
  }
  if (
    latestInput?.kind === 'execution-input' &&
    state.inputSequence === latestInput.seq &&
    owned.slice(owned.indexOf(latestInput)).some((event) => event.kind === 'execution-abandoned')
  ) {
    // An abandoned invocation is not recovered. The next drive is new in its session.
    delete state.inputSequence
    delete state.taskRef
    state.admissions.length = 0
  }
  // Also on this scope's first prepare: a seat replay or a replayed record consumed it already.
  if (state.acceptedRef && state.acceptedConsumed) {
    await reconcileOwnerWorkspaceBeforeReuse(state, scope.signal)
    const currentEnvironment = [...state.admissions]
      .reverse()
      .find((admission) => admission.phase === 'environment')
    if (currentEnvironment?.phase === 'environment') state.priorSession = currentEnvironment
    delete state.inputSequence
    delete state.taskRef
    delete state.acceptedRef
    // A deliberate later drive starts a distinct invocation after an accepted result.
    state.admissions.length = 0
    delete state.acceptedConsumed
  }
  // A later invocation never reuses an environment the provider confirmed unusable.
  if (state.priorSession !== undefined && unusable.has(state.priorSession.environmentId)) {
    delete state.priorSession
  }
  const segmentStarts = owned.filter(
    (event): event is Extract<SpawnEvent, { kind: 'seat-segment' }> =>
      event.kind === 'seat-segment' && event.phase === 'started',
  )
  const latestSeat = segmentStarts.at(-1)
  const previousSeat = segmentStarts.at(-2)
  if (
    latestSeat &&
    previousSeat &&
    latestSeat.provider !== previousSeat.provider &&
    owned.indexOf(latestSeat) > owned.indexOf(latestInput as SpawnEvent)
  ) {
    // A segment recorded before dispatch starts fresh from the checkpoint, not the old session.
    state.forceNewSession = true
  }
  const rootSegment = owned
    .filter(
      (event): event is Extract<SpawnEvent, { kind: 'root-segment' }> =>
        event.kind === 'root-segment',
    )
    .at(-1)
  if (
    rootSegment?.from !== undefined &&
    rootSegment.from.harness !== rootSegment.to.harness &&
    owned.indexOf(rootSegment) > owned.indexOf(latestInput as SpawnEvent)
  ) {
    // A native session cannot continue in another harness. Later invocations start fresh.
    state.forceNewSession = true
  }
  if (state.forceNewSession) {
    delete state.priorSession
    delete state.forceNewSession
  }
  // The journal fixes the restore point before input, so recovery replays that create.
  const capabilities = await ownerProviderCapabilities(state.provider)
  const capable = capabilities?.create?.workspaceCheckpoint === true
  scope.signal.throwIfAborted()
  const restoreFor = (inputIndex: number): RetainedWorkspaceRestore | undefined => {
    const required = latestSeat?.resumeCheckpoint
    const segment = latestSeat ? owned.slice(owned.indexOf(latestSeat) + 1) : []
    const restored =
      required &&
      segment.find(
        (event) =>
          event.kind === 'workspace-restored' &&
          event.verified &&
          event.sourceEnvironmentId === required.sourceEnvironmentId &&
          event.checkpointId === required.checkpointId,
      )
    const consumed =
      restored?.kind === 'workspace-restored' &&
      segment
        .slice(segment.indexOf(restored) + 1)
        .some(
          (event) =>
            event.kind === 'execution-admitted' &&
            event.admission.phase === 'dispatched' &&
            event.admission.controlRef.environmentId === restored.environmentId,
        )
    const point =
      capable && state.priorSession === undefined ? restoreBefore(owned, inputIndex) : undefined
    if (
      required &&
      !consumed &&
      (!point?.marker ||
        point.environmentId !== required.sourceEnvironmentId ||
        point.checkpoint.checkpointId !== required.checkpointId)
    )
      throw new SeatCheckpointProofError(
        `the exact source checkpoint ${required.checkpointId} from ${required.sourceEnvironmentId} is no longer available for verified restoration`,
      )
    return (
      point && {
        checkpoint: point.checkpoint,
        ...(required && !consumed ? { requireVerified: true as const } : {}),
        ...(point.marker === undefined ? {} : { marker: point.marker }),
      }
    )
  }
  if (state.replaceDeadExecution === true) {
    state.replaceDeadExecution = false
    if (state.taskRef === undefined) await releaseDeadRetainedExecution(state, owned, scope)
  }
  if (state.taskRef !== undefined) {
    const original = await args.blobs.get(state.taskRef)
    if (original === undefined || contentAddress(original) !== state.taskRef) {
      throw new ValidationError('retained owner task is missing or corrupt')
    }
    const inputIndex = owned.findIndex(
      (event) => event.kind === 'execution-input' && event.seq === state.inputSequence,
    )
    const restore = restoreFor(inputIndex)
    if (restore === undefined) delete state.restore
    else state.restore = restore
    return original
  }
  // The recorded turn turned out to be lost, so this would be a new one.
  if (readWindows.has(scope))
    throw new ValidationError('the deadline has passed: a finished turn is read, none is started')
  const restore = restoreFor(-1)
  if (restore === undefined) delete state.restore
  else state.restore = restore
  // Only a genuinely new input can gain messages. Replaying a sealed task above keeps its
  // exact bytes and its original execution intent, even across a seat transition.
  const messages =
    includeManagerInput && capabilities?.retainedControl !== undefined
      ? ((await state.managerInput?.reserve(unexposedLeadMessage(owned))) ?? [])
      : []
  const input = messages.length
    ? [taskToTurnInput(task, scope.signal).prompt, ...messages.map((message) => message.text)].join(
        '\n\n',
      )
    : task
  const snapshot = detachedSnapshot(input, 'retained owner task')
  const taskRef = contentAddress(snapshot)
  await args.blobs.put(taskRef, snapshot)
  scope.signal.throwIfAborted()
  const continuation = await nextNativeModelSelection(state, owned, latestInput, scope.signal)
  scope.signal.throwIfAborted()
  const inputSequence = state.nextSequence()
  await args.journal.appendEvent(args.rootId, {
    kind: 'execution-input',
    id: args.nodeId,
    taskRef,
    ...continuation,
    ...(messages.length ? { leadMessageIds: messages.map((message) => message.id) } : {}),
    seq: inputSequence,
    at: new Date(args.now()).toISOString(),
  })
  state.taskRef = taskRef
  state.modelChanges.length = 0
  state.modelSelection = continuation?.modelSelection
  state.previousRun = continuation?.previousRun
  state.leadMessageIds = messages.map((message) => message.id)
  state.inputSequence = inputSequence
  return snapshot
}

/** The committed result no drive has consumed yet. Accepted backend output remains evidence,
 *  never the supervisor's finalized output. */
export async function scopeRetainedOwnerResult(
  scope: Scope<unknown>,
): Promise<ExecutorResult<unknown> | undefined> {
  const state = owners.get(scope)
  if (!state?.acceptedRef || state.acceptedConsumed) return undefined
  const event = state.acceptedRef
  const out = await state.args.blobs.get(event.outRef)
  if (out === undefined || (await contentAddressInSlices(out)) !== event.outRef) {
    throw new ValidationError('retained owner result is missing or corrupt')
  }
  assertValidSpend(event.spent, 'replayed retained owner result')
  return {
    outRef: event.outRef,
    out,
    spent: event.spent,
    ...(event.verdict ? { verdict: event.verdict } : {}),
    ...(event.outcome ? { outcome: event.outcome } : {}),
    ...(event.outputFormat === undefined ? {} : { outputFormat: event.outputFormat }),
  }
}

export async function scopeRetainedOwnerPriorSpend(scope: Scope<unknown>) {
  const state = owners.get(scope)
  if (!state) return zeroSpend()
  const events = await loadNodeEvents(state.args.journal, state.args.rootId, state.args.nodeId)
  const input = [...events].reverse().find((event) => event.kind === 'execution-input')
  if (!input) return zeroSpend()
  return events
    .slice(events.indexOf(input))
    .reduce(
      (total, event) => (event.kind === 'metered' ? addSpend(total, event.spend) : total),
      zeroSpend(),
    )
}

/** Called only after the scope verifies the accepted invocation's materialization. */
export function consumeScopeRetainedOwnerResult(scope: Scope<unknown>): void {
  const state = owners.get(scope)
  if (!state?.acceptedRef) throw new ValidationError('retained owner has no accepted result')
  state.acceptedConsumed = true
}
