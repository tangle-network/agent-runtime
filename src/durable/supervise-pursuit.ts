import { resolve } from 'node:path'
import { runtimeFailureCause } from '../runtime/failure-cause'
import { withRuntimeLimits } from '../runtime/runtime-limits'
import { FileCoordinationLog } from '../runtime/supervise/coordination-log'
import {
  causeChain,
  errMessage,
  errorStack,
  providerTraceId,
} from '../runtime/supervise/error-message'
import {
  type AgentGraph,
  type GraphResult,
  type RunGraphOptions,
  superviseAgentGraph,
} from '../runtime/supervise/graph'
import { graphExecutionOptions } from '../runtime/supervise/graph-backend'
import { readRootStreamReceipt } from '../runtime/supervise/root-stream'
import { readRunCancellation, readRunCancelRequest } from '../runtime/supervise/run-cancellation'
import { supervisorRunDir } from '../runtime/supervise/run-layout'
import { RunParkedError } from '../runtime/supervise/run-parking'
import { type SuperviseOptions, supervise } from '../runtime/supervise/supervise'
import { rootCoordinationOwner } from '../runtime/supervise/supervise-identity'
import type { SupervisorProfile } from '../runtime/supervise/supervisor-agent'
import type { Budget, SupervisedResult } from '../runtime/supervise/types'
import { errorMessage } from '../runtime/util'
import {
  composeRuntimeHooks,
  type RuntimeHookEvent,
  type RuntimeHooks,
  withPursuitContext,
} from '../runtime-hooks'
import { createFileObserverHooks } from './observer-journal'
import { type PursuitProjection, projectPursuit } from './observer-projection'
import {
  type PursuitObserverDeliverer,
  type PursuitObserverDelivery,
  startPursuitObserverDelivery,
} from './pursuit-observer-delivery'
import {
  type PursuitVersionChain,
  type PursuitVersions,
  runPursuitVersions,
} from './pursuit-versions'
import { type PursuitFork, prepareRunFork } from './run-fork'
import { acquireRunDirectoryLock } from './run-lock'
import { assertRunReopen, type RunReopen, reopenSettledRun } from './run-reopen'
import {
  FAILURE_RECORD_FILE,
  readSettleRecord,
  SETTLE_RECORD_FILE,
  SettledRunDirectoryError,
  writeFailureRecord,
  writeSettleRecord,
} from './settle-record'
import { FileSpawnJournal } from './spawn-journal/journal-store'
import { removeUnpublishedBlobs } from './spawn-journal/result-blob-store'

export interface SupervisePursuitOptions extends SuperviseOptions {
  /** Stable objective identity spanning concrete Runtime runs. */
  readonly pursuitId: string
  /**
   * One concrete Runtime execution owns one durable directory and observer journal.
   * A pursuit spanning several runs reuses `pursuitId` across distinct `runDir`s;
   * Intelligence joins those isolated projections without a shared write head.
   */
  readonly runDir: string
  /** Always `'release'`: settlement seals the segment, so retained environments are released.
   * `'keep'` is refused: a reopen continues the root owner alone. Pass `retainRestorePoint` to keep
   * the root owner's restore point and latest environment for a reopen; pass it only when something
   * ends what it keeps (Discovery's retire step does). */
  readonly retainedAtSettlement?: 'release'
  /**
   * Run this pursuit as a version of a settled run: `profile`, `task` and `budget` must equal the
   * parent's recorded root, and Runtime executes the parent's profile with `fork.change` applied.
   * The root's `execution.correlation` records the parent, its sealed digest, the change and the
   * lineage (`RUN_FORK_CORRELATION_KEYS`). The fork's `runDir` must lie outside the parent's, and
   * the parent's outside it. The parent's directory is never written, and a refused fork, such as
   * one whose parent has an uncertain node, writes nothing.
   */
  readonly fork?: PursuitFork
  /**
   * Continue this pursuit across versions, on Eval's search kernel. The first version runs at
   * `runDir` as usual, or is read back when that directory already settled. After each version
   * settles, `versions.judge` scores it from outside its tree; unless `versions.stop` ends the
   * chain, the next version forks from the version the chain keeps with the change
   * `versions.next` returns, at `<runDir>.v<n>` with run id `<runId>.v<n>`. The search ledger at
   * `<runDir>.search/ledger.jsonl` records every version as a node, every change as an edge, and
   * every run and verdict as a cell; it is the chain's only record and checkpoint. A call on a
   * closed chain reads it back; a call on an open chain continues it without re-running or
   * re-judging a settled version. Aborting `signal` pauses the chain: the call rejects and a later
   * call continues it. The call returns the kept version's result with the chain.
   */
  readonly versions?: PursuitVersions
  /**
   * Deliver this run's observer projection to Intelligence at start, every `intervalMs` while it
   * runs, and at settlement or failure, so the run is findable by its pursuit id from wherever it
   * was started. Optional and fail-open: a delivery that fails is reported once and never changes
   * the run. Each version of a `versions` chain delivers its own run under the same pursuit.
   */
  readonly observerDelivery?: PursuitObserverDelivery
  /**
   * Reopen this settled run under its own run id instead of refusing it (`./run-reopen.ts`).
   * Under the directory lock, `result.json` is archived byte for byte to `settles/<n>.json`, one
   * `reopened` journal row names the operator and reason, the run's settled cancel operation is
   * moved aside, and the run resumes from its journal (`resume: true`): settled children replay by
   * key and spend from before the reopen is debited once. `reopen.budget`, when set, replaces the
   * call's `budget` and is recorded for later resumes. On a run that has not settled,
   * `reopen.budget` may only lift or extend the recorded deadline, and a stop already requested is
   * still applied; without it there is "nothing to reopen; resume it". Refused with `fork` or
   * `versions`. A reopen whose budget or reservation policy the recorded run refuses ("resume
   * budget mismatch") writes nothing.
   */
  readonly reopen?: RunReopen
  /** Recover this pending file-backed cancellation under the run directory lock. A missing,
   * different or terminal operation refuses entry before the observer or execution starts. */
  readonly pendingCancellationId?: string
}

export interface SupervisedPursuitResult<Result> {
  readonly result: Result
  readonly pursuit: PursuitProjection
  readonly observerPath: string
  /** `result.json` in the run directory: `result` as canonical JSON, written once at settle. */
  readonly settlePath: string
  /** The version chain, when the call set `versions`. */
  readonly versions?: PursuitVersionChain
}

/** A failed Runtime execution whose complete third-person projection was retained. */
export class SupervisePursuitError extends Error {
  readonly pursuit: PursuitProjection
  readonly observerPath: string
  /** `failure.json` in the run directory: the record of this throw. */
  readonly failurePath: string

  constructor(
    cause: unknown,
    pursuit: PursuitProjection,
    observerPath: string,
    failurePath: string,
  ) {
    super(`supervisePursuit: ${errorMessage(cause)}`, { cause })
    this.name = 'SupervisePursuitError'
    this.pursuit = pursuit
    this.observerPath = observerPath
    this.failurePath = failurePath
  }
}

/**
 * Execute `supervise()` with a durable observer and return its verified pursuit projection.
 * Each `runDir` owns its lock and journals; Intelligence joins directories by `pursuitId`.
 * Agents never receive the observer path or projection.
 *
 * `result.json` seals a segment and refuses re-entry before compute unless an explicit `reopen`
 * continues it from the workspace settlement kept; `failure.json` records
 * the latest throw and permits a corrected retry. Both pursuit entrypoints use the same
 * directory lifecycle below. A competing process is refused with the lock holder's identity;
 * an abandoned `supervise.lock.guard` requires confirmation of inactivity before removal.
 */
export async function supervisePursuit(
  profile: SupervisorProfile,
  task: unknown,
  opts: SupervisePursuitOptions,
): Promise<SupervisedPursuitResult<Awaited<ReturnType<typeof supervise>>>> {
  // The run's limits cover its directory lifecycle too: lock, journals and settlement records.
  return withRuntimeLimits(opts.runtimeLimits, () => supervisePursuitScoped(profile, task, opts))
}

async function supervisePursuitScoped(
  profile: SupervisorProfile,
  task: unknown,
  opts: SupervisePursuitOptions,
): Promise<SupervisedPursuitResult<Awaited<ReturnType<typeof supervise>>>> {
  assertPursuitDirectory(opts, 'supervisePursuit')
  if (
    opts.pendingCancellationId !== undefined &&
    (opts.reopen !== undefined ||
      opts.fork !== undefined ||
      opts.versions !== undefined ||
      opts.runContext !== undefined)
  ) {
    throw new TypeError(
      'Pending cancellation replay requires the existing file run and its directory lock',
    )
  }
  if (opts.reopen !== undefined) assertRunReopen(opts.reopen, opts)

  if (opts.versions !== undefined) {
    return runPursuitVersions(
      profile,
      task,
      opts as SupervisePursuitOptions & { readonly versions: PursuitVersions },
      supervisePursuit,
    ) as Promise<SupervisedPursuitResult<Awaited<ReturnType<typeof supervise>>>>
  }

  const {
    pursuitId: _pursuitId,
    hooks: _hooks,
    fork,
    versions: _versions,
    observerDelivery: _observerDelivery,
    reopen,
    pendingCancellationId: _pendingCancellationId,
    ...superviseOptions
  } = opts

  // A fork is verified on every entry, a resume included, so the recorded root identity it
  // derives is the one the Supervisor's resume contract compares against. It reads only the
  // settled parent, and runs before the lock so a refused fork writes nothing, not even runDir.
  const forked =
    fork === undefined ? undefined : await prepareRunFork(profile, task, superviseOptions, fork)

  return runDurablePursuit(
    opts,
    ({ hooks, steerDir }) =>
      supervise(forked?.profile ?? profile, task, {
        ...superviseOptions,
        ...(forked === undefined ? {} : { execution: forked.execution }),
        ...(reopen === undefined
          ? {}
          : { resume: true, ...(reopen.budget === undefined ? {} : { budget: reopen.budget }) }),
        steerDir,
        // Settlement seals this segment; a later reopen replays its journal and continues the
        // root owner from any workspace the settlement kept (`retainRestorePoint`).
        retainedAtSettlement: 'release',
        hooks,
      }),
    (result) => result,
    opts.budget,
  )
}

/** Options for {@link superviseGraphPursuit}: every `runGraph` option, plus the pursuit identity,
 *  the run directory this execution owns, and optional observer delivery. */
export interface SuperviseGraphPursuitOptions extends RunGraphOptions {
  /** Stable objective identity spanning concrete Runtime runs. */
  readonly pursuitId: string
  /** The directory this execution owns: journal, blobs, observer journal, lock and terminal
   *  records. Re-running the same `runDir` and `runId` resumes an unsettled graph; a settled
   *  graph requires an explicit `reopen`. */
  readonly runDir: string
  /** Always `'release'`, as for {@link supervisePursuit}. */
  readonly retainedAtSettlement?: 'release'
  /** As for {@link supervisePursuit}. */
  readonly observerDelivery?: PursuitObserverDelivery
  /** Explicitly reopen a settled segment under this graph's existing run id and journal. */
  readonly reopen?: RunReopen
}

/**
 * Graph twin of `supervisePursuit`, using its directory lifecycle and `runGraph` execution.
 * The directory run id binds the supervised root; spawn-journal edge events own the ledger.
 * Explicit `reopen` archives the result and resumes this id; ordinary settled re-entry refuses.
 * Forks and version chains are offered by `supervisePursuit` only.
 */
export async function superviseGraphPursuit(
  graph: AgentGraph,
  opts: SuperviseGraphPursuitOptions,
): Promise<SupervisedPursuitResult<GraphResult>> {
  assertPursuitDirectory(opts, 'superviseGraphPursuit')
  if (opts.reopen !== undefined) assertRunReopen(opts.reopen, {})
  const {
    pursuitId: _pursuitId,
    hooks: _hooks,
    observerDelivery: _observerDelivery,
    brain,
    reopen,
    ...graphOptions
  } = opts
  return runDurablePursuit(
    opts,
    ({ hooks, steerDir }) =>
      superviseAgentGraph(
        reopen?.budget === undefined ? graph : { ...graph, budget: reopen.budget },
        graphExecutionOptions({
          ...graphOptions,
          // The lock, the settle record and the journal name one run, so the graph takes the
          // directory's run id rather than its own digest-derived default.
          runId: graphOptions.runId ?? 'supervise',
          ...(reopen === undefined ? {} : { resume: true }),
          steerDir,
          retainedAtSettlement: 'release',
          hooks,
        }),
        brain,
      ),
    (result) => result.result,
    graph.budget,
  )
}

/** The pursuit identity and run directory both durable entries require. */
function assertPursuitDirectory(
  opts: {
    readonly pursuitId: string
    readonly runDir: string
    readonly retainedAtSettlement?: string
  },
  entry: string,
): void {
  for (const field of ['pursuitId', 'runDir'] as const) {
    if (opts[field].trim().length === 0) throw new TypeError(`${entry}: ${field} must be non-empty`)
  }
  if (opts.retainedAtSettlement === 'keep') {
    throw new TypeError(
      `${entry}: retainedAtSettlement 'keep' cannot hold, because a reopen continues the root owner alone; retainRestorePoint keeps its workspace`,
    )
  }
}

/** Own the directory lock, terminal records and observer lifecycle for both pursuit entries. */
async function runDurablePursuit<Result>(
  opts: SupervisePursuitOptions | SuperviseGraphPursuitOptions,
  execute: (seams: { readonly hooks: RuntimeHooks; readonly steerDir: string }) => Promise<Result>,
  settled: (result: Result) => SupervisedResult<unknown>,
  budget: Budget,
): Promise<SupervisedPursuitResult<Result>> {
  const pursuitId = opts.pursuitId.trim()
  const runDir = opts.runDir.trim()
  const observerPath = resolve(runDir, 'observer.jsonl')
  const settlePath = resolve(runDir, SETTLE_RECORD_FILE)
  const failurePath = resolve(runDir, FAILURE_RECORD_FILE)
  const runId = opts.runId ?? 'supervise'
  const now = opts.now ?? Date.now

  // The lock is taken before the settle record is read so a run that settles between the read
  // and the lock cannot be re-entered; both refusals happen before the observer journal is touched.
  const lock = await acquireRunDirectoryLock(runDir, runId, now)
  return lock.run(async () => {
    let delivery: PursuitObserverDeliverer | undefined
    let terminalState: 'done' | 'failed' | 'running' = 'failed'
    try {
      await removeUnpublishedBlobs(resolve(runDir, 'blobs'))
      if ('pendingCancellationId' in opts && opts.pendingCancellationId !== undefined) {
        const request = readRunCancelRequest(runDir)
        if (request?.operationId !== opts.pendingCancellationId) {
          throw new Error(`Run cancellation '${opts.pendingCancellationId}' is not pending`)
        }
        const ack = readRunCancellation(runDir, request.operationId)
        if (ack !== undefined && ack.effect !== 'cancel_requested') {
          throw new Error(
            `Run cancellation '${request.operationId}' already has effect '${ack.effect}'`,
          )
        }
      }
      const observer = createFileObserverHooks(observerPath, pursuitId)
      if (opts.reopen !== undefined)
        await reopenSettledRun({
          runDir,
          runId,
          reopen: opts.reopen,
          journal: opts.journal,
          limits: {
            budget,
            ...(opts.reservationPolicy === undefined
              ? {}
              : { reservationPolicy: opts.reservationPolicy }),
          },
          observer: observer.journal,
          pursuitId,
          now,
        })
      else {
        const prior = await readSettleRecord(runDir)
        if (prior !== undefined) {
          throw new SettledRunDirectoryError(settlePath, prior.tree.root, runId)
        }
      }

      // Bind this attempt to existing journal boundaries while its directory lock is held.
      const events =
        (await (
          opts.journal ?? new FileSpawnJournal(resolve(runDir, 'spawn-journal.jsonl'))
        ).loadTree(runId)) ?? []
      const root = events.find((event) => event.kind === 'spawned' && event.id === runId)
      const prior =
        root?.kind === 'spawned' && root.identity
          ? await new FileCoordinationLog(resolve(runDir, 'coordination-log.jsonl')).load(
              runId,
              rootCoordinationOwner(root.identity),
            )
          : undefined
      await observer.journal.appendEvent(
        rootEvent(pursuitId, runId, 'before', now(), {
          coordinationOffset: prior?.records.length ?? 0,
        }),
      )
      delivery =
        opts.observerDelivery === undefined
          ? undefined
          : startPursuitObserverDelivery(opts.observerDelivery, async () =>
              projectPursuit(await observer.journal.read()),
            )

      let result: Result
      try {
        result = await execute({
          // The observer runs first so a caller hook that throws cannot prevent the
          // canonical lifecycle fact from entering the durable journal.
          hooks: withPursuitContext(pursuitId, composeRuntimeHooks(observer.hooks, opts.hooks)),
          // `runDir` owns the pursuit journal and terminal records. The public steer writer
          // addresses the canonical per-run event directory beneath that root, so keep its control
          // plane there without moving the durable pursuit records.
          steerDir: opts.steerDir ?? supervisorRunDir(runDir, runId),
        })
      } catch (error) {
        if (error instanceof RunParkedError && error.runId === runId) {
          terminalState = 'running'
          throw error
        }
        let pursuit: PursuitProjection
        try {
          // The journal fact is raw evidence and lands first; the failure record summarizes it.
          await observer.journal.appendEvent(
            rootEvent(pursuitId, runId, 'error', now(), {
              status: 'failed',
              error: errorMessage(error),
              failure: runtimeFailureCause(error),
            }),
          )
          pursuit = projectPursuit(await observer.journal.read())
        } catch (observerError) {
          // A process log keeps only the message, so the message names both failures.
          throw new Error(
            `supervisePursuit: Runtime failed (${errMessage(error)}) and durable observer completeness could not be proven (${errMessage(observerError)})`,
            { cause: new AggregateError([error, observerError]) },
          )
        }
        // A failure record that cannot be written must not hide the journal fact above; it is
        // reported as its own cause beside the run's error.
        try {
          // The root's stream is already on disk whether or not the run settled; the record names
          // it so a root that died mid-turn keeps what it had streamed.
          const rootStream = await readRootStreamReceipt(runDir)
          const causes = causeChain(error)
          const traceId = providerTraceId(causes)
          const stack = errorStack(causes)
          await writeFailureRecord(runDir, {
            runId,
            pursuitId,
            at: new Date(now()).toISOString(),
            error: {
              name: error instanceof Error ? error.name : 'NonError',
              message: errorMessage(error),
              ...(traceId === undefined ? {} : { providerTraceId: traceId }),
              ...(stack === undefined ? {} : { stack }),
            },
            ...(rootStream === undefined ? {} : { rootStream }),
          })
        } catch (recordError) {
          throw new Error(
            `supervisePursuit: Runtime failed (${errMessage(error)}) and the failure record ${failurePath} could not be written (${errMessage(recordError)})`,
            { cause: new AggregateError([error, recordError]) },
          )
        }
        throw new SupervisePursuitError(error, pursuit, observerPath, failurePath)
      }

      // The settle record is the re-entry guard, so it is durable before the journal says `done`.
      // A record that cannot be written leaves the attempt open in the journal and the run
      // re-enterable, which replays the settled children and settles again.
      const terminal = settled(result)
      try {
        await writeSettleRecord(runDir, terminal)
      } catch (cause) {
        throw new Error(
          `supervisePursuit: Runtime settled but the settle record ${settlePath} could not be written (${errMessage(cause)})`,
          { cause },
        )
      }
      await observer.journal.appendEvent(
        rootEvent(pursuitId, runId, 'after', now(), {
          status: 'done',
          ...(terminal.kind === 'no-winner' &&
          terminal.reason === 'driver-failed' &&
          terminal.error.failure
            ? { error: terminal.error.message, failure: terminal.error.failure }
            : {}),
        }),
      )
      terminalState = 'done'
      return Object.freeze({
        result,
        pursuit: projectPursuit(await observer.journal.read()),
        observerPath,
        settlePath,
      })
    } finally {
      // The terminal delivery reads the journal after its last fact, and is bounded so an
      // unreachable Intelligence delays the return by at most twice its timeout.
      await delivery?.close(terminalState)
      await lock.release()
    }
  })
}

function rootEvent(
  pursuitId: string,
  runId: string,
  phase: 'before' | 'after' | 'error',
  timestamp: number,
  payload?: Record<string, unknown>,
): RuntimeHookEvent {
  return Object.freeze({
    id: `${runId}:pursuit:${phase}:${timestamp}`,
    pursuitId,
    runId,
    target: 'agent.run',
    phase,
    timestamp,
    ...(payload ? { payload: Object.freeze({ ...payload }) } : {}),
  })
}
