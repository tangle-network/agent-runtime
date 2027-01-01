import type {
  AgentExactRunControlRef,
  AgentProfile,
  AgentRunModelChangeCapability,
  WorkspaceCheckpointRef,
} from '@tangle-network/agent-interface'
import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import { contentAddressInSlices } from '../../durable/content-address'
import type { KeptComputer } from '../environment-provider/kept-computer'
import type { HarnessTranscriptCapture } from '../harness-transcript'
import type {
  RetainedRunAdmission,
  RetainedRunAdmissionHook,
  RetainedRunEnvironmentAdmission,
} from '../retained-run-types'
import { isCredentialRefusal } from './credential-refusal'
import { firstOf } from './cut-text'
import type { DriverAttemptRecord } from './driver-attempt-evidence'
import { causeChain, errorProperty, leavesBoxStanding } from './error-message'
import type { MoneyRefusal } from './run-money'
import { evidenceSnapshot } from './snapshot'
import type { BinaryTextStore } from './stored-binary-text'
import { type TraceRootWriter, traceRootWriter } from './trace-root'
import type { TraceSource } from './trace-source'
import type {
  AgentSpec,
  ExecutionBindingReceipt,
  ExecutorContext,
  ExecutorFactory,
  ExecutorResult,
  NodeId,
  ProfileMaterializationReceipt,
  ResultBlobStore,
  SpawnEvent,
  SpawnJournal,
  Spend,
  WorkerTraceEvidence,
  WorkspaceCheckpointMarker,
} from './types'
import { UNAVAILABLE_CODES } from './upstream-unavailable'

/** Scope owns the durable writer; provider executors only publish sanitized admissions. */
export const retainedExecutorSeamKey = 'runtime.retainedExecutor'

/** @internal One accepted model choice, with the provider's receipt for it. */
export type AcceptedModelChange = NonNullable<AgentRunModelChangeCapability['selection']>

/** @internal The model choice a continued turn runs on. */
export interface CarriedModelSelection {
  readonly modelSelection: AcceptedModelChange
  /** The exact run it continues, for the provider to verify. Absent when that run left no native
   *  session identity: the provider refuses a turn that names such a predecessor. */
  readonly previousRun?: AgentExactRunControlRef
}

/** @internal The environment of the node before this one. Empty after a restart, which knows it only
 *  by the id its journal names. */
export interface ContinuedEnvironment {
  readonly environment?: AgentEnvironment
  readonly computer?: KeptComputer
  /** The files that its computer has to come back with, where the journal names them. */
  readonly files?: RetainedExecutorPause['files']
  /** After a restart: its computer never slept, and the turn may run in it. */
  readonly awake?: true
}

export interface RetainedExecutorContext extends Partial<CarriedModelSelection> {
  /** What this invocation's harness accepted for its next request, in order. The observer appends
   *  each one as it reads it; the scope records them with the invocation's result. */
  readonly modelChanges?: AcceptedModelChange[]
  /** The supervising run’s clock for durable native-stop evidence. */
  readonly now?: () => number
  /** Stable across recovery; distinct for deliberate later invocations of one owner. */
  readonly executionId?: string
  /** Prior committed environment admission to reuse for a deliberate later invocation. */
  readonly priorSession?: RetainedRunEnvironmentAdmission
  /** Reuse only `priorSession`'s environment and start a new harness session in it, under the
   *  identity minted from this invocation's own keys (`continuation.session: 'fresh'`). */
  readonly newSession?: boolean
  /** A `continuity: 'resume'` spawn: this invocation's first turn runs in a new environment but in
   *  this earlier worker's provider session, which the provider keys its harness conversation by. */
  readonly resumeSessionId?: string
  /** Cumulative committed spend before this invocation; restored without summing prior totals. */
  readonly priorSpent?: Spend
  /** Keep the retained provider environment alive across deliberate invocations. */
  readonly preserveEnvironment?: boolean
  /** Absolute cutoff of the granted execution for placement and retained reads. */
  readonly deadlineMs?: number
  /** Asked once when a turn settles with a result: `true` keeps the environment for a keyed
   *  continuation (`Executor.heldForContinuation`), as the scope answers for a keyed leaf whose
   *  turn ended over its budget or past its deadline. */
  readonly holdOnSettle?: (spent: Spend) => boolean
  /** Asked when a turn settles with a result: `true` keeps the environment for a return of this
   *  worker, where the provider can stop its computer and start it again. */
  readonly holdForReturn?: () => boolean
  /** Set on a node's first invocation when it goes on in another node's environment. */
  readonly continued?: ContinuedEnvironment
  /** Why a dollar limit lets no turn start now. Read again after a wait for a machine or a place,
   *  directly before the environment is asked for. */
  readonly dollarStop?: () => string | undefined
  readonly admissions: readonly RetainedRunAdmission[]
  /** Recovery only. A committed execution identity must survive an interrupted settlement. */
  readonly priorMaterialization?: ProfileMaterializationReceipt
  /** Read after mount. Later attempts can have known bindings on an initially unknown node. */
  readonly readPriorBindings?: () => readonly ExecutionBindingReceipt[]
  readonly onReady?: () => void | Promise<void>
  readonly onAdmission: RetainedRunAdmissionHook
  /** How far an owner's retained execution's event stream was read, and the hook that moves it;
   *  the owner's `driver-attempt` records carry it across a restart. */
  readonly observed?: RetainedObservedPosition
  readonly onObserved?: (observed: RetainedObservedPosition) => void
  readonly onResult: (result: ExecutorResult<unknown>) => Promise<void>
  /** Register this invocation's synchronous usage read for an interrupted child. */
  readonly onPendingSpend?: (read: () => Spend | undefined) => void
  /** Retain failure evidence without accepting a result or changing recovery state. */
  readonly onEvidence?: (out: unknown) => Promise<void>
  /** Keeps the pictures of a streamed turn in the run's blobs, so the turn holds only their names. */
  readonly storeBinaryText?: BinaryTextStore
  /** Keeps what a turn streams in the run's files until its result holds it. */
  readonly openList?: ResultBlobStore['openList']
  /** Persist an invocation's capture before its provider environment can be destroyed or reused.
   *  Throws {@link TranscriptNotSavedError} for a copy to save again. */
  readonly onHarnessTranscript?: (
    task: unknown,
    capture: HarnessTranscriptCapture,
    result: ExecutorResult<unknown> | undefined,
    trace?: TraceSource,
  ) => Promise<void>
  /** Start this node's next invocation in its last one's environment and session, once that one
   *  committed its result: the scope journals `task` as the next `execution-input` and answers the
   *  new invocation's context. A Scope leaf has it; an owner's driver re-enters instead. */
  readonly continueInvocation?: (
    task: unknown,
    selection?: CarriedModelSelection,
  ) => Promise<RetainedExecutorContext>
  /** Count a turn that ended because the payer could not afford it, by the rule a lead follows.
   *  Absent, a node never waits for money. */
  readonly refusedForMoney?: (madeProgress: boolean) => MoneyRefusal
  /** Set on an invocation that a restart started for a worker that waited for money. */
  readonly moneyWait?: RetainedMoneyWait
  /** Journal the input of this invocation, with the model it runs on, and return the context that
   *  runs it. Set while that input is missing (`RetainedMoneyWait.refusedRun`). */
  readonly startInvocation?: (
    task: unknown,
    selection: CarriedModelSelection | undefined,
  ) => Promise<RetainedExecutorContext>
  /** Journal a pause of this node on an unavailable upstream: infrastructure time. */
  readonly onPause?: (pause: RetainedExecutorPause) => Promise<void>
  /** Take over a stopped manager's end-of-turn workspace capture, run after the turn's result
   *  commits. An owner whose environment outlives its turns awaits it before its next invocation
   *  and before release, so the capture precedes the destroy; its receipt arrives through
   *  `onEvidence`. Never rejects. */
  readonly onEndOfTurnWork?: (work: Promise<void>) => void
  /** The checkpoint a NEW environment of this invocation starts from: set only when the provider
   *  lost the environment the previous invocation ran in, and it holds a checkpoint of it. */
  readonly restoreWorkspace?: RetainedWorkspaceRestore
  /** Receives what a restored environment held of the checkpoint's marker, before turns use it. */
  readonly onWorkspaceRestored?: (receipt: RetainedWorkspaceRestoreReceipt) => Promise<void>
}

/** A retained execution's event stream, read through `replayPosition`. */
export type RetainedObservedPosition = NonNullable<DriverAttemptRecord['observed']>

/** @internal A capture may finish after cancellation; its durable citation remains appendable. */
export function executorEvidenceWriter(args: {
  journal: SpawnJournal
  blobs: ResultBlobStore
  rootId: string
  nodeId: string
  /** The exact attempt the evidence belongs to, recorded on the row rather than in the blob. */
  attemptId?: string
  attemptTrace?: WorkerTraceEvidence
  nextSequence: () => number
  now: () => number
  /** The node's trace-root writer: evidence whose events its result already rooted gets none. */
  traceRoots?: TraceRootWriter
}): (out: unknown) => Promise<void> {
  const traceRoots = args.traceRoots ?? traceRootWriter(args.blobs, args.nodeId)
  return async (out) => {
    const snapshot = await evidenceSnapshot(out)
    const outRef = await contentAddressInSlices(snapshot)
    await args.blobs.put(outRef, snapshot)
    const traceRoot = await traceRoots.writeEvidence(outRef, snapshot)
    await args.journal.appendEvent(args.rootId, {
      kind: 'execution-evidence',
      id: args.nodeId,
      ...(args.attemptId === undefined ? {} : { attemptId: args.attemptId }),
      ...(args.attemptTrace === undefined ? {} : { attemptTrace: args.attemptTrace }),
      outRef,
      ...(traceRoot === undefined ? {} : { traceRoot }),
      seq: args.nextSequence(),
      at: new Date(args.now()).toISOString(),
    })
  }
}

export class SeatCheckpointProofError extends Error {
  readonly failure = { kind: 'caller', code: 'retained_checkpoint_unverified' } as const

  constructor(detail: string, cause?: unknown) {
    super(`Cannot resume the quota-paused seat: ${detail}`, { cause })
  }
}

/** A checkpoint to create the next environment from, with the marker it must hold. */
export interface RetainedWorkspaceRestore {
  /** A parked account may resume work only after its replacement proves the source marker. */
  readonly requireVerified?: true
  readonly checkpoint: WorkspaceCheckpointRef
  readonly marker?: WorkspaceCheckpointMarker
}

/** What a restored environment was found to hold. */
export interface RetainedWorkspaceRestoreReceipt {
  readonly environmentId: string
  readonly checkpoint: WorkspaceCheckpointRef
  /** True only when the environment held the checkpoint's marker with its exact content. */
  readonly verified: boolean
  readonly detail?: string
}

/** What a `paused` spawn event records, less the fields the scope supplies. */
export type RetainedExecutorPause = Omit<
  Extract<SpawnEvent, { kind: 'paused' }>,
  'kind' | 'id' | 'seq' | 'at'
>

export function retainedExecutorContext(ctx: ExecutorContext): RetainedExecutorContext | undefined {
  return ctx.seams[retainedExecutorSeamKey] as RetainedExecutorContext | undefined
}

/** `retention` with `changes`. A spread would fix `deadlineMs` now, before the grant sets it. */
export function changedRetention(
  retention: RetainedExecutorContext,
  changes: Partial<RetainedExecutorContext>,
): RetainedExecutorContext {
  return Object.defineProperties(
    {} as RetainedExecutorContext,
    Object.assign(
      Object.getOwnPropertyDescriptors(retention),
      Object.getOwnPropertyDescriptors(changes),
    ),
  )
}

/**
 * Why a retained execution has no accepted terminal result. `unobservable` means it may have run
 * and nothing local can say, including a 4xx, not-found, or client deadline after admission, and
 * any plain `Error`. `provider-contract` is an answer the provider's contract forbids, or an event
 * bound to another run. `request-rejected` is a refusal before the request ran: schema, admission
 * 4xx, admission capacity code, unsupported credential route, a session owned by another
 * execution, a create Sandbox proved made nothing, or a box that could not be provisioned for the
 * turn, including Sandbox's partial provision at 502. `transport` is any other HTTP 5xx, a socket
 * error, or a platform server error.
 * `nested-recovery` is stated by the thrower. Classification reads class, `code`, HTTP `status`,
 * and a Zod issue list, plus two untyped Sandbox refusal strings, never other message text. A
 * `RetainedRunProviderContractError` for `RETAINED_RESULT_READ_FAILED` or
 * `RETAINED_CONTROL_REF_READ_FAILED` is classified by what it wraps.
 */
export type RetainedPendingCause =
  | 'unobservable'
  | 'provider-contract'
  | 'request-rejected'
  | 'transport'
  | 'nested-recovery'

const causeMessages: Record<RetainedPendingCause, string> = {
  unobservable: 'retained provider execution requires reconciliation before replacement',
  'provider-contract':
    'retained provider response violated its contract; original execution remains unresolved',
  'request-rejected': 'retained provider execution was refused before it ran; nothing to reconcile',
  transport: 'retained provider execution lost its transport; status in doubt',
  'nested-recovery': 'retained nested execution requires recovery before replacement',
}

/**
 * agent-provider-tangle's `TangleDispatchNotAdmittedError` (since 3.6.11): Sandbox answered a
 * dispatch with `dispatched: false` and named another execution that owns the session or turn.
 * Nothing ran for the request.
 */
export const DISPATCH_NOT_ADMITTED_CODE = 'DISPATCH_NOT_ADMITTED'

/**
 * agent-provider-tangle's `TangleDispatchExecutionChangedError` (since 5.0.8): Sandbox CONFIRMED
 * the dispatch but named an execution id other than the requested run's. The provider's own
 * answer violates its contract, identically on every retry (agent-sdk #475: 107 retries over
 * 39 minutes, all classed transient, before the run settled all-children-down).
 */
export const DISPATCH_EXECUTION_CHANGED_CODE = 'DISPATCH_EXECUTION_CHANGED'

/**
 * The Sandbox SDK's codes for a box that cannot be provisioned for this profile, by the HTTP status
 * each is sent with: a mount outside the box's writable roots and a materialization that would fail
 * the same way again (422), a mounted file changed on both sides since the last mount (409). Two
 * bare 500s are read by text: that conflict before Sandbox typed it, and two mounts of one target
 * (magnetar-rust-sandbox-20261031g's and 20261031h's managers retried them every turn). On run
 * queens21-h22-capture-root-1-20261019c 154 attempts across 4 workers retried a read-only mount of
 * `/work/queens21_count.c` as a lost transport. The same codes at another status may be transient.
 */
const PROVISIONING_REFUSALS: ReadonlyMap<string, number> = new Map([
  ['PROFILE_FILE_MOUNT_OUTSIDE_ROOTS', 422],
  ['PROFILE_FILES_MATERIALIZE_FAILED', 422],
  ['PROFILE_FILE_CONFLICT', 409],
])
const TEXT_REFUSALS = /Refusing to replace existing profile file: |Duplicate profile file target: /u

/**
 * The Sandbox SDK's partial provision: the box it created is RUNNING, but delivering the profile's
 * deferred inline file mounts was cut off partway, so no turn can run in it (`PartialFailureError`,
 * 502). The failure is the platform's. The Tangle provider deletes a box it created that fails
 * this way, as Runtime destroys an environment it created whose dispatch fails, and Sandbox spends
 * the create key once its box is deleted (agent-container docs/invariants.md): the same key is
 * refused 409 `CREATION_RESULT_UNAVAILABLE`, never answered with a second box. A new key is a new
 * allocation, and this error does not name the allocation whose retirement would make one safe.
 * real-work-benchmark-20261202c:s1 (spawn journal rows 67-182) resent four such keys, each refused
 * 409, and settled as its own refusal.
 */
const PARTIAL_PROVISIONS: ReadonlyMap<string, number> = new Map([
  ['PROFILE_FILES_MATERIALIZE_INTERRUPTED', 502],
])

/** True for an error that is itself Sandbox's partial provision of a created box (see above). */
export const isPartialProvision = (value: object): boolean => refusedAs(PARTIAL_PROVISIONS, value)

/**
 * True for a link that says its box still stands. The Tangle provider attaches `cleanupHandle`
 * when it replayed the box rather than creating it, and when its delete of the box it created
 * failed, in which case the handle is on an `AggregateError` around the failure. Runtime marks the
 * error it rethrows when it keeps the environment or its destroy fails (`markBoxStanding`).
 */
export function holdsBox(value: object): boolean {
  if (leavesBoxStanding(value)) return true
  try {
    return Reflect.get(value, 'cleanupHandle') !== undefined
  } catch {
    return true
  }
}

/**
 * True when `chain` holds a partial provision and no link says its box still stands: the box was
 * deleted, so the create key is spent. The evidence is a delete that returned without error, either
 * the provider's of the box it created (it rethrows the 502 without a handle only then) or
 * Runtime's of the environment it created. Neither reads the delete's outcome; Sandbox confirms
 * the key spent only by refusing it 409. A box that still stands keeps its key, which replays it.
 * Runtime's mark is in memory: after a restart the key is sent again, which replays a standing box.
 */
const spentPartialProvision = (chain: readonly object[]): boolean =>
  chain.some(isPartialProvision) && !chain.some(holdsBox)

/** SDK identity of a partially provisioned allocation whose original cleanup did not report a
 * standing box. Its absence and ownership still need confirmation before opening a new key. */
export function partialProvisionIdentity(
  error: unknown,
): { allocationId: string; idempotencyKey: string } | undefined {
  const chain = causeChain(error)
  if (chain.some(holdsBox)) return undefined
  const partial = chain.find(isPartialProvision)
  if (!partial) return undefined
  const allocationId: unknown = Object.getOwnPropertyDescriptor(partial, 'allocationId')?.value
  const idempotencyKey: unknown = Object.getOwnPropertyDescriptor(partial, 'idempotencyKey')?.value
  if (
    typeof allocationId !== 'string' ||
    !allocationId ||
    typeof idempotencyKey !== 'string' ||
    !idempotencyKey
  )
    return undefined
  return { allocationId, idempotencyKey }
}

/** The refusal that spent a create key, as the journal holds it. */
export type SpentKeyRefusal = NonNullable<
  Extract<SpawnEvent, { kind: 'execution-abandoned' }>['final']
>['refusal']

/** The recordable form of the refusal in `error`'s cause chain that spent its create key. */
export function spentKeyRefusalOf(error: unknown): SpentKeyRefusal | undefined {
  const refusal = causeChain(error).find(
    (link) => isSpentCreateKeyRefusal(link) || isPartialProvision(link),
  )
  const code = refusal && readString(refusal, 'code')
  const status = refusal && (readNumber(refusal, 'status') ?? readNumber(refusal, 'statusCode'))
  if (code === undefined || status === undefined) return undefined
  const message = refusal instanceof Error ? errorProperty(refusal, 'message') : undefined
  return { code, status, error: firstOf(message ?? code, 2_048) }
}

/** The failure a recorded refusal stands for. A later process classifies it as the first one did:
 *  the platform's, refused before it ran, with its key spent. */
export function recordedSpentKeyFailure(refusal: SpentKeyRefusal): RetainedExecutionPendingError {
  const { code, status, error } = refusal
  const cause = Object.assign(new Error(error), { code, status })
  return new RetainedExecutionPendingError(cause, 'admission')
}

/** True for an error that is itself a provisioning refusal (see above): the box cannot take this
 *  profile's turn under this create key. */
const isProvisioningRefusal = (value: object): boolean =>
  refusedAs(PROVISIONING_REFUSALS, value) ||
  (value instanceof Error && TEXT_REFUSALS.test(errorProperty(value, 'message') ?? ''))

/** True when `error`'s whole cause chain refuses provisioning under this create key: a link is a
 *  provisioning refusal, or the chain is a partial provision whose box was deleted (see above). */
export function provisioningRefused(error: unknown): boolean {
  const chain = causeChain(error)
  return chain.some(isProvisioningRefusal) || spentPartialProvision(chain)
}

/**
 * Sandbox's refusal of a keyed create whose recorded box no longer exists (409): "The keyed
 * create's recorded project is unavailable; use a new key". The key can never create again, and a
 * create under another key is not refused. A box deleted after its create spends its key: the
 * Tangle provider deletes a box that fails its post-create checks, and Sandbox rolls back a box
 * whose GPU attach failed.
 */
const SPENT_CREATE_KEY_REFUSALS: ReadonlyMap<string, number> = new Map([
  ['CREATION_RESULT_UNAVAILABLE', 409],
])

/** True for an error that is itself Sandbox's refusal of a spent create key (see above). */
export const isSpentCreateKeyRefusal = (value: object): boolean =>
  refusedAs(SPENT_CREATE_KEY_REFUSALS, value)

/**
 * Platform refusals the orchestrator answers BEFORE it forwards a dispatch, by machine code and
 * the HTTP status it is sent with. Run 002f69d5: `HUB_CREDENTIAL_REFRESH_FAILED` at 503 left no
 * effect, yet read as a lost transport. Any other 5xx stays a transport failure, in doubt.
 */
const PLATFORM_PREDISPATCH_REFUSALS: ReadonlyMap<string, number> = new Map([
  ['HUB_CREDENTIAL_REFRESH_FAILED', 503],
])

/** True for an error that is itself a named platform refusal of a dispatch (see above). */
export const isPlatformPredispatchRefusal = (value: object): boolean =>
  refusedAs(PLATFORM_PREDISPATCH_REFUSALS, value)

/**
 * True when Sandbox proved that the create call which threw `error` made no sandbox: the SDK's own
 * `createFailureDisposition`, read only on that error. Without it the outcome is unknown, whatever
 * the code or status says. `rolled-back` is no such proof: that sandbox existed until its removal.
 * The proof covers one call, so an earlier create of the same request (`createAttempts`) voids it.
 */
export function provesNothingCreated(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  try {
    const disposition: unknown = Reflect.get(error, 'createFailureDisposition')
    return (
      (disposition === 'never-created' || disposition === 'not-admitted') &&
      Reflect.get(error, 'createAttempts') === undefined
    )
  } catch {
    return false
  }
}

/** True when `value` carries one of `refusals`' codes at the status that code is sent with. */
function refusedAs(refusals: ReadonlyMap<string, number>, value: object): boolean {
  try {
    const code = readString(value, 'code')
    const status = readNumber(value, 'status') ?? readNumber(value, 'statusCode')
    // An unnamed code has no expected status; never let two absent values match.
    const expected = code === undefined ? undefined : refusals.get(code)
    return expected !== undefined && expected === status
  } catch {
    return false
  }
}

/** The contract-error codes that wrap a failed READ rather than name a broken answer. */
const readFailureCodes = new Set([
  'RETAINED_RESULT_READ_FAILED',
  'RETAINED_CONTROL_REF_READ_FAILED',
])

/** Socket-level failures, by the codes Node and undici assign, plus the Sandbox SDK's own. */
export const TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'NETWORK_ERROR',
])

/** Refused by a schema or bound, the same way every attempt: agent-provider-tangle's JsonBoundError
 *  (#1204's exhibit 6) or the Sandbox SDK refusing a capability document as HTTP 502, which
 *  institutional-compiler-20261031c:s14 retried 44 times as a lost transport. */
export function isSchemaRejection(value: object): boolean {
  const code = readString(value, 'code')
  return (
    readString(value, 'name') === 'ZodError' ||
    Array.isArray(Reflect.get(value, 'issues')) ||
    code === 'JSON_BOUND_VIOLATION' ||
    code === 'INVALID_CAPABILITY_DOCUMENT'
  )
}

function readNumber(value: object, key: string): number | undefined {
  const read: unknown = Reflect.get(value, key)
  return typeof read === 'number' && Number.isFinite(read) ? read : undefined
}

function readString(value: object, key: string): string | undefined {
  const read: unknown = Reflect.get(value, key)
  return typeof read === 'string' ? read : undefined
}

/**
 * When the cause arose relative to admission. A read wrapper, an event-stream failure and the
 * scope's own retained branch are all post-admission; only the bare admission path is not.
 */
type RetainedPendingPhase = 'admission' | 'execution'

// Preserve the specific admission evidence across local wrappers without adding a public cause
// category. An unsupported route observed later cannot settle an already admitted execution.
const credentialAdmissionRefusals = new WeakSet<RetainedExecutionPendingError>()

/**
 * Walk the cause chain (bounded, cycle-safe) and name the first cause whose structure decides.
 *
 * `phase` says whether a 4xx or a client deadline can mean "refused before it ran": only at
 * admission. After admission the same status means the provider cannot resolve what it
 * admitted, and the honest name is the refusal.
 */
export function classifyRetainedPendingCause(
  cause: unknown,
  phase: RetainedPendingPhase = 'execution',
  onCredentialRefusal?: () => void,
): RetainedPendingCause {
  const seen = new Set<object>()
  const queue: Array<{ value: unknown; phase: RetainedPendingPhase }> = [{ value: cause, phase }]
  // Read from the whole chain: a box that still stands keeps its key (see above).
  const spent = spentPartialProvision(causeChain(cause))
  let steps = 0
  while (queue.length > 0 && steps < 12) {
    steps += 1
    const { value, phase: at } = queue.shift()!
    if (typeof value !== 'object' || value === null || seen.has(value)) continue
    seen.add(value)
    if (value instanceof RetainedExecutionPendingError) {
      if (credentialAdmissionRefusals.has(value)) {
        if (at === 'execution') return 'unobservable'
        onCredentialRefusal?.()
      }
      return value.pendingCause
    }
    const name = readString(value, 'name')
    const code = readString(value, 'code')
    const status = readNumber(value, 'status') ?? readNumber(value, 'statusCode')
    if (name === 'RetainedRunProviderContractError') {
      if (code === undefined || !readFailureCodes.has(code)) return 'provider-contract'
      // A read that failed is a wrapper; what the read hit decides, after admission.
      queue.unshift({ value: Reflect.get(value, 'cause'), phase: 'execution' })
      continue
    }
    if (isSchemaRejection(value)) {
      // A schema or bound violation at admission is a rejected request. After admission it is
      // the runtime refusing the PROVIDER's answer — a contract violation on the provider's side.
      return at === 'admission' ? 'request-rejected' : 'provider-contract'
    }
    // Sandbox started nothing for this dispatch. After admission the same answer contradicts the
    // dispatch the provider already confirmed.
    if (code === DISPATCH_NOT_ADMITTED_CODE)
      return at === 'admission' ? 'request-rejected' : 'provider-contract'
    // Sandbox confirmed the dispatch but named a different execution: a broken answer at either
    // phase. Nothing about the request can change it — repeating the dispatch receives the same
    // contradiction — so it is a provider contract violation, which the driver classifies terminal.
    if (code === DISPATCH_EXECUTION_CHANGED_CODE) return 'provider-contract'
    // The box could not be provisioned for this profile, at either phase: no turn ran in it.
    if (isProvisioningRefusal(value)) return 'request-rejected'
    if (spent && isPartialProvision(value)) return 'request-rejected'
    // The credential command refused this route before dispatch. After admission, a refusal
    // encountered while observing the run cannot establish whether the admitted execution ran.
    if (isCredentialRefusal(value)) {
      if (at === 'execution') return 'unobservable'
      onCredentialRefusal?.()
      return 'request-rejected'
    }
    if (code !== undefined && TRANSPORT_ERROR_CODES.has(code)) return 'transport'
    // At admission a named platform refusal says nothing ran; after admission it says nothing.
    if (at === 'admission' && isPlatformPredispatchRefusal(value)) return 'request-rejected'
    if (name === 'NetworkError' || name === 'ServerError') return 'transport'
    // A capacity refusal with no HTTP response is the account owner refusing to bind a credential
    // to a fresh dispatch: agent-provider-tangle resolves the subscription credential before it
    // sends the dispatch, and its `TangleCredentialCapacityError` carries the router's code. At
    // admission nothing was sent, so nothing ran. Discovery run terraform-dc-tokens-20261006d died
    // on 20 such refusals named "requires reconciliation" (2026-10-07 19:07:56Z to 19:23:45Z).
    if (
      status === undefined &&
      at === 'admission' &&
      code !== undefined &&
      UNAVAILABLE_CODES.has(code.toLowerCase())
    )
      return 'request-rejected'
    if (status !== undefined) {
      if (status >= 500) return 'transport'
      if (at === 'admission' && status !== 408) return 'request-rejected'
      // 4xx after admission: the provider cannot resolve what it admitted. 408 is a client
      // deadline at either phase and says nothing about whether the request was admitted.
      return 'unobservable'
    }
    // An AggregateError carries its members in `errors`, with `cause` possibly the last one;
    // the first classifiable member decides.
    const errors: unknown = Reflect.get(value, 'errors')
    if (Array.isArray(errors)) for (const member of errors) queue.push({ value: member, phase: at })
    queue.push({ value: Reflect.get(value, 'cause'), phase: at })
  }
  return 'unobservable'
}

/**
 * Evidence debt, a {@link SpawnEvent} row: the workspace an accepted turn left in its retained
 * source environment could not be captured. The turn's result stands, the node continues in
 * another environment, and the source is never mutated. Written once per source, at the first
 * failed capture. A later `execution-evidence` receipt of that exact execution and source pays
 * it; the owner retries the capture on backoff while the supervisor lives, and a source still
 * owed at release is kept, named in the result's `teardownUnconfirmed[].kept` with
 * `keptFor: 'evidence'`, for the caller's salvage. Replay and cost readers skip it.
 */
export interface EvidencePendingEvent {
  kind: 'evidence-pending'
  id: NodeId
  environmentId: string
  /** The accepted turn's execution; absent when its admissions named none exactly. */
  executionId?: string
  /** The failed capture, as recorded. */
  error: string
  /** When the capture first failed: the durable copy is behind since then. */
  since: string
  seq: number
  at: string
}

/** A transcript was read and could not be saved, and its record names that gap. The turn's result
 *  stands; the copy is saved again before its environment is destroyed. */
export class TranscriptNotSavedError extends Error {}

/**
 * Local observation stopped; the retained provider execution has no accepted terminal result.
 *
 * The message names WHICH of the situations in {@link RetainedPendingCause} this is, and the
 * `pendingCause` field carries it as a value the settlement records, so a reader never splits
 * the population on the message's wording. The cause chain is kept for the `caused by` receipt.
 */
export class RetainedExecutionPendingError extends Error {
  readonly pendingCause: RetainedPendingCause
  readonly phase: RetainedPendingPhase

  constructor(
    cause: unknown,
    pendingCause: RetainedPendingCause | RetainedPendingPhase = 'execution',
    /** Every create of this request carried Sandbox's proof ({@link provesNothingCreated}). */
    nothingCreated = false,
  ) {
    let credentialRefused = false
    const resolved =
      nothingCreated && pendingCause === 'admission'
        ? 'request-rejected'
        : pendingCause === 'admission' || pendingCause === 'execution'
          ? classifyRetainedPendingCause(cause, pendingCause, () => {
              credentialRefused = true
            })
          : pendingCause
    super(causeMessages[resolved], { cause })
    this.name = 'RetainedExecutionPendingError'
    this.pendingCause = resolved
    this.phase = pendingCause === 'admission' ? 'admission' : 'execution'
    if (credentialRefused) credentialAdmissionRefusals.add(this)
  }
}

/** This turn was never sent: a dollar limit closed while it waited for its machine, or the computer
 *  it was to go on in did not start again. */
export class TurnNotStartedError extends RetainedExecutionPendingError {
  constructor(
    message: string,
    /** No environment can exist either. Without that proof the create stays to be reconciled. */
    readonly nothingCreated: boolean,
  ) {
    super(new Error(message), 'admission', true)
    this.message = message
  }
}

/** The first retained execution in the failure's cause chain was refused at admission
 *  (`request-rejected`): the provider admitted nothing, so no model call was made. */
export function refusedBeforeItRan(failure: unknown): boolean {
  let link = failure
  for (let steps = 0; steps < 12 && typeof link === 'object' && link !== null; steps += 1) {
    if (link instanceof RetainedExecutionPendingError)
      return link.pendingCause === 'request-rejected' && link.phase === 'admission'
    link = Reflect.get(link, 'cause')
  }
  return false
}

/** @internal Validated original invocation selected for live adoption by the supervisor. */
export interface RetainedChildRecovery {
  readonly spawned: Extract<SpawnEvent, { kind: 'spawned' }>
  readonly spec: AgentSpec
  /** The node's original task, which its admitted identity digests. */
  readonly task: unknown
  /** The admissions of the invocation being recovered. */
  readonly admissions: readonly RetainedRunAdmission[]
  readonly factory: ExecutorFactory<unknown>
  readonly priorMaterialization?: ProfileMaterializationReceipt
  /** The invocation being recovered, when it is a leaf's continuation rather than its first. */
  readonly continuation?: RetainedLeafContinuation
  /** The worker had been cancelled: it is recovered to be stopped and released, never to go on. */
  readonly cancellation?: { readonly source: string }
}

/** @internal A worker that ended with a saved result, and the environment that nobody released. */
export interface FinishedWorker extends Pick<RetainedChildRecovery, 'spawned' | 'admissions'> {
  readonly outRef: string
  readonly environment: { readonly provider: string; readonly environmentId: string }
  /** The recovered worker that is to go on in this environment. One that ends before it entered it
   *  leaves it to this worker. */
  readonly after?: NodeId
  /** Whether a transcript was saved too. A worker records it right after its result, or why it
   *  could not read one: then the release, which reads it once more, saves what it finds. */
  readonly transcribed: () => Promise<boolean>
  /** Read what builds its executor again. A failure leaves the environment named, and the resume
   *  goes on: the worker's result needs none of this. */
  readonly prepare: () => Promise<Pick<RetainedChildRecovery, 'task' | 'spec' | 'factory'>>
}

/** @internal A leaf's later invocation: its own task, input and execution identity, and the
 *  environment admission of the invocation it continues. */
export interface RetainedLeafContinuation extends Partial<CarriedModelSelection> {
  readonly task: unknown
  readonly inputSeq: number
  readonly executionId: string
  readonly priorSession: RetainedRunEnvironmentAdmission
  readonly priorSpent?: Spend
  /** Set when a node had not sent its first turn in another node's environment. */
  readonly continued?: ContinuedEnvironment
  /** Set when the leaf waited for money as its process stopped. */
  readonly moneyWait?: RetainedMoneyWait
}

/** @internal A worker's wait for its payer's money, as its journal left it. */
export interface RetainedMoneyWait {
  /** ISO 8601, when it began. */
  readonly since: string
  /** The environment it goes on in, while no later turn was admitted there. Its computer may run
   *  unless `stopped`. */
  readonly keptEnvironment?: {
    readonly provider: string
    readonly environmentId: string
    readonly stopped: boolean
  }
  /** The files that its next wake has to find. `restored` until an input tells the worker. */
  readonly files?: RetainedExecutorPause['files']
  /** The refused turn, when no input followed it. The next one is journaled only once the computer
   *  runs, with the model that was chosen meanwhile in that turn's session. */
  readonly refusedRun?: AgentExactRunControlRef
}

/** The instruction a keyed continuation runs in the held session: the node's task is unchanged,
 *  and its conversation and workspace are where the budget stop left them. */
export const BUDGET_CONTINUATION_TASK =
  'Your previous turn reached its budget and stopped. Your manager gave you more budget to ' +
  'continue the same task in the same session: your conversation so far and the files in your ' +
  'workspace are where you left them. Continue from where you stopped. Do not start over.'

/** The execution id of a leaf's later invocation, derived from its `execution-input` sequence so
 *  a recovery derives the same one. A first invocation keeps the node id. */
export function leafContinuationExecutionId(nodeId: string, inputSeq: number): string {
  return `${nodeId}:input:${inputSeq}`
}

interface RetainedExecutorPreparation {
  readonly spawned: Extract<SpawnEvent, { kind: 'spawned' }>
  readonly profile: AgentProfile
  readonly task: unknown
}

type PrepareRetainedExecutor = (input: RetainedExecutorPreparation) =>
  | {
      spec: AgentSpec
      factory: ExecutorFactory<unknown>
    }
  | undefined

const retainedPreparations = new WeakMap<ExecutorFactory<unknown>, PrepareRetainedExecutor>()

/** Reconstruct an admitted worker through its original composition boundary. @internal */
export function registerRetainedExecutorPreparation(
  factory: ExecutorFactory<unknown>,
  prepare: PrepareRetainedExecutor,
): ExecutorFactory<unknown> {
  retainedPreparations.set(factory, prepare)
  return factory
}

export function prepareRetainedExecutor(
  factory: ExecutorFactory<unknown>,
  input: RetainedExecutorPreparation,
) {
  return retainedPreparations.get(factory)?.(input)
}
