import { ValidationError } from '../../errors'
import { RunEnvironmentPlaces, resolveEnvironmentPlaces } from './environment-places'
import { guardRunPersistence } from './run-persistence'
import { assertRecursiveReservationPolicy } from './scope'
import { detachedSnapshot } from './snapshot'
import type { SupervisorOpts } from './types'
import { resolveWorkerSlots } from './worker-slots'

/** A run's caller-owned inputs, read once and detached before the run's first await. */
export interface SupervisorRunIntake<Task> {
  readonly task: Task
  /** Frozen: decision data detached, live collaborators by reference, persistence guarded. */
  readonly opts: SupervisorOpts
  readonly slots: ReturnType<typeof resolveWorkerSlots>
  readonly environmentPlaces: RunEnvironmentPlaces | undefined
  /** The root scope's one abort source; a persistence failure aborts it. */
  readonly controller: AbortController
  readonly persistence: ReturnType<typeof guardRunPersistence>
  readonly deadlineCheckIn: SupervisorOpts['deadlineCheckIn']
  readonly budgetStopHoldMs: SupervisorOpts['budgetStopHoldMs']
}

/** Read every caller-owned field once, then detach and freeze all decision data before the first
 *  await; stateful collaborators stay live by reference, but later opts mutation cannot redirect the run. */
/** Whether settlement leaves retained executions for a resume. The default follows `resume`. */
export const keepsRetained = (opts: SupervisorOpts): boolean =>
  (opts.retainedAtSettlement ?? (opts.resume === true ? 'keep' : 'release')) === 'keep'

export function admitSupervisorRun<Task>(
  task: Task,
  opts: SupervisorOpts,
): SupervisorRunIntake<Task> {
  const {
    budget,
    rootIdentity,
    requestedProfile,
    rootSegment,
    rootMaterialization,
    runId,
    journal: journalStore,
    blobs: blobStore,
    executors: executorRegistry,
    recoverExecutor,
    maxDepth,
    workerSlots,
    environmentPlaces,
    reservationPolicy,
    deadlineCheckIn,
    budgetStopHoldMs,
    maxRestarts,
    withinMs,
    childSettleGraceMs,
    teardownConfirmMs,
    retainedResume,
    resume,
    retainedAtSettlement: requestedRetainedAtSettlement,
    retainRestorePoint,
    now: suppliedNow,
    signal,
    hooks,
    judgeWorker,
    workerTrace,
    workerTraceUnpropagated,
    interactiveBindingDir,
  } = opts
  const input = detachedSnapshot(
    {
      task,
      options: {
        budget,
        runId,
        ...(rootIdentity === undefined ? {} : { rootIdentity }),
        ...(requestedProfile === undefined ? {} : { requestedProfile }),
        ...(rootSegment === undefined ? {} : { rootSegment }),
        ...(rootMaterialization === undefined ? {} : { rootMaterialization }),
        ...(maxDepth === undefined ? {} : { maxDepth }),
        ...(typeof workerSlots === 'number' ? { workerSlots } : {}),
        ...(reservationPolicy === undefined ? {} : { reservationPolicy }),
        ...(maxRestarts === undefined ? {} : { maxRestarts }),
        ...(withinMs === undefined ? {} : { withinMs }),
        ...(childSettleGraceMs === undefined ? {} : { childSettleGraceMs }),
        ...(teardownConfirmMs === undefined ? {} : { teardownConfirmMs }),
        ...(retainedResume === undefined ? {} : { retainedResume }),
        ...(resume === undefined ? {} : { resume }),
        ...(requestedRetainedAtSettlement === undefined
          ? {}
          : { retainedAtSettlement: requestedRetainedAtSettlement }),
        ...(retainRestorePoint === undefined ? {} : { retainRestorePoint }),
        ...(interactiveBindingDir === undefined ? {} : { interactiveBindingDir }),
      },
    },
    'supervisor.run',
  )
  assertRecursiveReservationPolicy(reservationPolicy)
  // A shared allocator is a live collaborator, not decision data: it stays by reference.
  const slots = resolveWorkerSlots(workerSlots)
  const places = resolveEnvironmentPlaces(environmentPlaces)
  if (
    teardownConfirmMs !== undefined &&
    (typeof teardownConfirmMs !== 'number' ||
      !Number.isFinite(teardownConfirmMs) ||
      teardownConfirmMs < 0)
  ) {
    throw new ValidationError(
      `supervisor: teardownConfirmMs must be a nonnegative finite number of milliseconds, got ${JSON.stringify(teardownConfirmMs)}`,
    )
  }
  assertRetainedResumeSettings(retainedResume)
  if (
    requestedRetainedAtSettlement !== undefined &&
    requestedRetainedAtSettlement !== 'release' &&
    requestedRetainedAtSettlement !== 'keep'
  ) {
    throw new ValidationError(
      `supervisor: retainedAtSettlement must be 'release' or 'keep', got ${JSON.stringify(requestedRetainedAtSettlement)}`,
    )
  }
  if (retainRestorePoint !== undefined && typeof retainRestorePoint !== 'boolean') {
    throw new ValidationError(
      `supervisor: retainRestorePoint must be a boolean, got ${JSON.stringify(retainRestorePoint)}`,
    )
  }
  const controller = new AbortController()
  const persistence = guardRunPersistence(journalStore, blobStore, (error) => {
    controller.abort(error)
  })
  const admitted: SupervisorOpts = Object.freeze({
    ...input.options,
    journal: persistence.journal,
    blobs: persistence.blobs,
    executors: executorRegistry,
    ...(recoverExecutor ? { recoverExecutor } : {}),
    ...(suppliedNow === undefined ? {} : { now: suppliedNow }),
    ...(signal === undefined ? {} : { signal }),
    ...(hooks === undefined ? {} : { hooks }),
    ...(judgeWorker === undefined ? {} : { judgeWorker }),
    ...(workerTrace === undefined ? {} : { workerTrace }),
    ...(workerTraceUnpropagated === undefined ? {} : { workerTraceUnpropagated }),
    ...(interactiveBindingDir === undefined ? {} : { interactiveBindingDir }),
  })
  return {
    task: input.task,
    opts: admitted,
    slots,
    environmentPlaces:
      places === undefined ? undefined : new RunEnvironmentPlaces(
            places,
            controller.signal,
            keepsRetained(admitted),
          ),
    controller,
    persistence,
    deadlineCheckIn,
    budgetStopHoldMs,
  }
}

/** Each `retainedResume` field is a nonnegative finite number of milliseconds, and the floor is not
 *  above the longest honoured Retry-After. */
function assertRetainedResumeSettings(settings: SupervisorOpts['retainedResume']): void {
  if (settings === undefined) return
  for (const key of ['retryBudgetMs', 'maxRetryAfterMs', 'minRetryWaitMs'] as const) {
    const value = settings[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0))
      throw new ValidationError(
        `supervisor: retainedResume.${key} must be a nonnegative finite number of milliseconds, got ${JSON.stringify(value)}`,
      )
  }
  if (
    settings.minRetryWaitMs !== undefined &&
    settings.maxRetryAfterMs !== undefined &&
    settings.minRetryWaitMs > settings.maxRetryAfterMs
  )
    throw new ValidationError(
      'supervisor: retainedResume.minRetryWaitMs must not exceed retainedResume.maxRetryAfterMs',
    )
}
