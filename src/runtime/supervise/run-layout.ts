/**
 * On-disk supervisor run layout: `<root>/.agent/supervisor/<id>`. `@tangle-network/traces` reads it
 * via `traces analyze --supervisor-run-dir`. Older writers used `.loops/supervisor/<id>`; readers
 * keep that fallback and this writer never creates `.loops`. Layout, relative to
 * `supervisorRunDir(root, id)`:
 *
 *   steers/requests/<hash>.json    one exact, caller-idempotent {@link WorkerSteerRequest}
 *   steers/acks/<hash>.json        runtime acknowledgement for that steer operation
 *   workers/<id>.inbox.ndjson      best-effort readable projection of admitted steer requests
 *   workers/<label>.ndjson         best-effort per-worker control-event log (delivery bookkeeping)
 *   questions/<id>.json            an `ask_parent` question {@link fileEscalateQuestion} hands to an
 *                                  outside observer, who answers with a root `writeWorkerSteer`
 *   cancellations/requests.ndjson  worker-scoped cancel requests (durable inbox); each line is a
 *                                  {@link WorkerCancelRequest}
 *   cancellations/<opId>.json      a {@link WorkerCancellation}, written ONLY by the owning
 *                                  manager's acknowledger (labels resolve at the root alone)
 *   cancellations/run.request.json the run-scoped cancel request — one {@link RunCancelRequest},
 *                                  the whole RUN rather than one worker
 *   cancellations/run.json         its {@link RunCancellation}, written ONLY by the runtime
 *
 * Reads are tolerant by contract: a partial trailing line (a writer mid-append) or a corrupt line
 * never poisons the rest of the file — later valid lines still matter. Duplicate operation ids
 * collapse to the first admitted request, while a payload conflict fails closed.
 *
 * Steer admission requires the exact worker id and a caller-owned operation id. One atomic request
 * file is the durable inbox; the NDJSON file is a readable projection that never controls idempotency.
 *
 * @experimental
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { canonicalCandidateDigest, type Sha256Digest } from '@tangle-network/agent-interface'
import { sha256 } from '../../content-digest'
import { runFencedAlways } from '../../durable/durable-writer'
import type { EscalateQuestion } from '../../mcp/tools/coordination-questions'
import type { RetainedRunEffect } from '../retained-run-types'
import type { DriverAttemptStop } from './driver-attempt-evidence'
import {
  appendDurableFile,
  appendRunLines,
  appendRunLinesFenced,
  assertNoSymlinkDescendant,
  publishExclusiveDurableFile,
  publishExclusiveDurableFileAsync,
  publishExclusiveFenced,
  writeAtomicDurableFile,
  writeAtomicDurableFileAsync,
} from './durable-file'

/** An `escalateQuestion` that writes each `ask_parent` question to `questions/<id>.json` for an
 *  out-of-process observer, who answers through `writeWorkerSteer` on the root (#1165). */
export function fileEscalateQuestion(rootDir: string, runId: string): EscalateQuestion {
  return (question) => {
    const dir = join(supervisorRunDir(rootDir, runId), 'questions')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${question.id.replace(/[^\w.-]/g, '_')}.json`)
    writeAtomicDurableFile(file, `${JSON.stringify(question, null, 2)}\n`, { mode: 0o600 })
    return { delivered: true, to: file }
  }
}

/** One atomically admitted down-leg request for an exact worker id. @stable */
export interface WorkerSteerRequest {
  readonly schemaVersion: 1
  /** Caller-minted stable idempotency key for this operation. */
  readonly operationId: string
  /** Digest of operation id, worker id, message, source, and interrupt mode. */
  readonly requestDigest: Sha256Digest
  /** ISO timestamp of durable admission. */
  readonly at: string
  /** Who asked — 'human', a brain label, a tool name. Provenance, not authorization. */
  readonly source: string
  /** Exact supervised node id, including the run id for its root manager. */
  readonly worker: string
  readonly message: string
  readonly interrupt: boolean
}

/** Runtime acknowledgement for one exact steer operation. @stable */
export interface WorkerSteerAcknowledgement {
  readonly schemaVersion: 1
  readonly operationId: string
  readonly requestDigest: Sha256Digest
  readonly worker: string
  readonly effect: 'unknown' | 'delivered' | 'not_live' | 'unsupported' | 'refused'
  readonly requestedAt: string
  readonly observedAt: string
  readonly detail: string
  /** The id the recipient saw, which its own `supervisor_input_observed` event names: the child
   *  coordination instruction id, or the root operation id. A root steer that a running turn refused
   *  is offered again as `<operationId>#2`, so join the recipient's events on this id. */
  readonly messageId?: string
  /** Evidence available at acknowledgement time. Older records do not distinguish these stages. */
  readonly deliveryStage?: 'queued' | 'offered' | 'consumed'
  /** This response delivered text without interrupting an active step. */
  readonly interrupted?: false
  /** The stop a paused root holds this steer on; `tokensLeft` when tokens are capped. */
  readonly pausedOn?: { readonly stop: DriverAttemptStop; readonly tokensLeft?: number }
}

/** Caller input for one retry-safe steer operation. @stable */
export interface WriteWorkerSteerOptions {
  /** Exact Runtime event/control directory, matching the run's `steerDir`.
   * Defaults to `supervisorRunDir(rootDir, supervisorId)` when omitted. */
  readonly eventDir?: string
  readonly operationId: string
  readonly message: string
  readonly source?: string
  readonly interrupt?: boolean
}

/** One durable worker-scoped cancel request appended to the run's cancellation inbox. */
export interface WorkerCancelRequest {
  /** Caller-minted stable operation identifier — the idempotency key of the whole operation. */
  readonly operationId: string
  /** ISO timestamp of the append. */
  readonly at: string
  /** Who asked — 'human', a brain label, a tool name. Provenance, not authorization. */
  readonly source: string
  /** The worker the request targets: a workerId (node id — routed to the owning manager at any
   *  depth), or a profile name or spawn label (resolved by the root manager against its direct
   *  children only). */
  readonly worker: string
  readonly reason?: string
}

/**
 * The durable acknowledgement state for one worker-scoped cancel operation, keyed by
 * `operationId`. The runtime acknowledger is the ONLY writer; `cancelWorker` only reads it.
 *
 * `effect` reuses the retained-run vocabulary ({@link RetainedRunEffect}) so the runtime has one
 * spelling of the four cancellation states:
 *  - `'unknown'`          — not yet resolved by the runtime (also what `cancelWorker` returns for
 *                           a request no acknowledger has answered), or — terminally, with the
 *                           run-over detail — an abort was issued but the run ended before the
 *                           termination could be observed. Never a success.
 *  - `'cancel_requested'` — the runtime issued the worker's abort; termination not yet proven.
 *  - `'cancelled'`        — the worker reached a terminal `down` state on the settle path.
 *  - `'not_live'`         — the worker was not live to cancel (already settled, it settled
 *                           `done` despite the abort, or the run ended before the request was
 *                           ever applied). Never a success of THIS operation.
 *
 * Expiry is run end: the owning manager's final pass closes every still-open request it owns
 * (`not_live` never applied, `unknown` issued-but-unproven), so a pending request cannot outlive
 * its run and abort a future spawn that happens to reuse a label.
 */
export interface WorkerCancellation {
  readonly operationId: string
  /** The worker reference exactly as requested. */
  readonly worker: string
  readonly effect: RetainedRunEffect
  /** ISO timestamp of the original request. */
  readonly requestedAt: string
  /** ISO timestamp of the runtime's most recent observation of this operation. */
  readonly observedAt: string
  /** The runtime's original abort time, retained on confirmation for late descendant evidence.
   * Older confirmations without this timestamp keep their previously proven set. */
  readonly abortIssuedAt?: string
  /** The node id the acknowledger resolved `worker` to, once resolved. */
  readonly workerId?: string
  /** The caller's reason, carried verbatim from the request. */
  readonly reason?: string
  /** The runtime's explanation of how it arrived at `effect`. */
  readonly detail?: string
  /**
   * Every node id this operation PROVED terminated: the requested worker plus each descendant of
   * its subtree observed to reach a terminal `down`/`cancelled` journal record at or after the
   * abort was ISSUED — the acknowledger's own `observedAt` on the `cancel_requested` record
   * (runtime clock), never the client's `requestedAt` (a cancelled lead cascades to its subtree
   * by design — the scope signal chain — so the acknowledgement names the set, not one id).
   * Proven at acknowledgement time; post-abort causation is approximate: a descendant that died
   * of its own cause after the abort is indistinguishable from the cascade and may be included,
   * a late teardown journal joins the set on a later pass while the manager still runs, and one
   * still absent at run end is absent from the set. Grows monotonically; empty until termination
   * is proven.
   */
  readonly terminated: ReadonlyArray<string>
}

/** The root every supervisor run of one workspace lives under. */
export function supervisorRunsRoot(rootDir: string): string {
  return join(resolve(rootDir), '.agent', 'supervisor')
}

/** The run directory every artifact of one supervisor run lives under. */
export function supervisorRunDir(rootDir: string, id: string): string {
  return join(supervisorRunsRoot(rootDir), id)
}

/**
 * Where a pre-rename writer put the same run (`<root>/.loops/supervisor/<id>`). Readers that must
 * see historical runs check {@link supervisorRunDir} first and fall back to this; nothing writes
 * here anymore.
 */
export function legacySupervisorRunDir(rootDir: string, id: string): string {
  return join(legacySupervisorRunsRoot(rootDir), id)
}

/**
 * The pre-rename runs root (`<root>/.loops/supervisor`). Only readers that ENUMERATE historical
 * runs need this — the per-id form is {@link legacySupervisorRunDir}. Nothing writes here.
 */
export function legacySupervisorRunsRoot(rootDir: string): string {
  return join(resolve(rootDir), '.loops', 'supervisor')
}

/** A worker label reduced to a safe filename stem. Empty labels get a stable fallback. */
export function safeWorkerFile(label: string): string {
  const safe = label.replace(/[^A-Za-z0-9._-]/g, '_')
  return safe.length > 0 ? safe : 'worker'
}

/** The directory holding every per-worker file of one run (inboxes and control-event logs). */
export function supervisorWorkersDir(eventDir: string): string {
  return join(eventDir, 'workers')
}

/** The durable inbox file for one worker of one run. */
export function workerInboxFile(rootDir: string, supervisorId: string, worker: string): string {
  return workerInboxFileFromEventDir(supervisorRunDir(rootDir, supervisorId), worker)
}

/** Same, addressed from an already-known run directory (the reader's usual entry point). */
export function workerInboxFileFromEventDir(eventDir: string, worker: string): string {
  return join(supervisorWorkersDir(eventDir), `${safeWorkerFile(worker)}.inbox.ndjson`)
}

/**
 * The best-effort control-event log for one worker (`workers/<label>.ndjson`) — delivery
 * bookkeeping for steers, plus whatever lifecycle events a writer chooses to append. Distinct from
 * the inbox: the inbox is the durable down-leg queue, this is the record of what happened to it.
 */
export function workerControlLogFile(eventDir: string, worker: string): string {
  return join(supervisorWorkersDir(eventDir), `${safeWorkerFile(worker)}.ndjson`)
}

/** Directory containing atomically admitted steer requests and runtime acknowledgements. */
export function workerSteersDir(eventDir: string): string {
  return join(eventDir, 'steers')
}

/** Directory containing one canonical request file per steer operation. */
export function workerSteerRequestsDir(eventDir: string): string {
  return join(workerSteersDir(eventDir), 'requests')
}

/** Directory containing one runtime acknowledgement per steer operation. */
export function workerSteerAcknowledgementsDir(eventDir: string): string {
  return join(workerSteersDir(eventDir), 'acks')
}

/** Canonical request file for one caller-owned steer operation id. */
export function workerSteerRequestFile(eventDir: string, operationId: string): string {
  return join(workerSteerRequestsDir(eventDir), `${operationFileHash(operationId)}.json`)
}

/** Runtime acknowledgement file for one caller-owned steer operation id. */
export function workerSteerAcknowledgementFile(eventDir: string, operationId: string): string {
  return join(workerSteerAcknowledgementsDir(eventDir), `${operationFileHash(operationId)}.json`)
}

/**
 * Admit one steer exactly once under a caller-owned operation id.
 *
 * Pass `supervisorId` as `worker` to address the root. Router roots consume requests between
 * turns; native roots use their existing accepting inbox during execution, or acknowledge
 * `unsupported` when none is available. Delivery does not prove model consumption.
 * This filesystem API requires trusted write access to the run directory; it adds no MCP grant.
 *
 * The per-operation request file is linked into place atomically after its bytes reach disk. A
 * same-body retry returns the winner's request. A changed-body retry fails loud. The NDJSON inbox
 * and control log are readable projections written only by the admission winner.
 * @stable
 */
export function writeWorkerSteer(
  rootDir: string,
  supervisorId: string,
  worker: string,
  options: WriteWorkerSteerOptions,
): {
  worker: string
  file: string
  request: WorkerSteerRequest
  acknowledgement?: WorkerSteerAcknowledgement
  replayed: boolean
} {
  const steer = prepareWorkerSteer(rootDir, supervisorId, worker, options)
  const admitted = admitSteerRequest(steer.file, steer.request)
  if (admitted.replayed) return replayedSteer(steer, admitted)
  for (const projection of steerProjections(steer)) {
    try {
      appendRunLines(projection.file, projection.lines, projection.options)
    } catch {
      // The atomic operation file is the queue. Its projections do not control admission.
    }
  }
  return { worker: steer.workerId, file: steer.file, request: steer.request, replayed: false }
}

/**
 * Admit one steer like `writeWorkerSteer`, without blocking the calling thread on the disk.
 * The request file is published by the durable writer whether or not the caller holds a run claim
 * (a coordinator outside the run holds none), so an event loop that admits steers keeps running
 * while the file and its directory reach disk. Same admission, replay and conflict rules.
 * @stable
 */
export async function writeWorkerSteerAsync(
  rootDir: string,
  supervisorId: string,
  worker: string,
  options: WriteWorkerSteerOptions,
): Promise<ReturnType<typeof writeWorkerSteer>> {
  const steer = prepareWorkerSteer(rootDir, supervisorId, worker, options)
  const admitted = await admitSteerRequestAsync(steer.file, steer.request)
  if (admitted.replayed) return replayedSteer(steer, admitted)
  for (const projection of steerProjections(steer)) {
    await runFencedAlways(
      'appendRunLines',
      appendRunLinesFenced,
      projection.file,
      projection.lines,
      projection.options,
    ).catch(() => {
      // The atomic operation file is the queue. Its projections do not control admission.
    })
  }
  return { worker: steer.workerId, file: steer.file, request: steer.request, replayed: false }
}

interface PreparedWorkerSteer {
  readonly dir: string
  readonly file: string
  readonly operationId: string
  readonly workerId: string
  readonly request: WorkerSteerRequest
}

function prepareWorkerSteer(
  rootDir: string,
  supervisorId: string,
  worker: string,
  options: WriteWorkerSteerOptions,
): PreparedWorkerSteer {
  const workerId = worker.trim()
  if (!workerId) throw new Error('writeWorkerSteer: worker id is empty')
  const operationId = options.operationId.trim()
  if (!operationId) throw new Error('writeWorkerSteer: operationId is empty')
  const trimmed = options.message.trim()
  if (!trimmed) throw new Error('steer message is empty')
  const source = options.source?.trim() || 'human'
  const interrupt = options.interrupt === true
  if (options.eventDir !== undefined && !options.eventDir.trim()) {
    throw new Error('writeWorkerSteer: eventDir is empty')
  }
  const dir =
    options.eventDir === undefined
      ? supervisorRunDir(rootDir, supervisorId)
      : resolve(options.eventDir)
  const requestDigest = workerSteerRequestDigest({
    operationId,
    worker: workerId,
    message: trimmed,
    source,
    interrupt,
  })
  const request: WorkerSteerRequest = {
    schemaVersion: 1,
    operationId,
    requestDigest,
    at: new Date().toISOString(),
    source,
    worker: workerId,
    message: trimmed,
    interrupt,
  }
  const file = workerSteerRequestFile(dir, operationId)
  assertNoSymlinkDescendant(dir, file, 'steer request')
  mkdirSync(workerSteerRequestsDir(dir), { recursive: true })
  assertNoSymlinkDescendant(dir, file, 'steer request')
  return { dir, file, operationId, workerId, request }
}

function replayedSteer(
  { dir, file, operationId }: PreparedWorkerSteer,
  admitted: SteerAdmission,
): ReturnType<typeof writeWorkerSteer> {
  const acknowledgement = readWorkerSteerAcknowledgement(dir, operationId)
  return {
    worker: admitted.request.worker,
    file,
    request: admitted.request,
    ...(acknowledgement === undefined ? {} : { acknowledgement }),
    replayed: true,
  }
}

/** The readable projections the admission winner appends: the worker's inbox line and control event. */
function steerProjections({ dir, operationId, workerId, request }: PreparedWorkerSteer): Array<{
  readonly file: string
  readonly lines: readonly string[]
  readonly options?: { readonly directory: string }
}> {
  mkdirSync(supervisorWorkersDir(dir), { recursive: true })
  const event = {
    at: new Date().toISOString(),
    label: workerId,
    kind: 'message',
    direction: 'down',
    source: request.source,
    operationId,
    requestDigest: request.requestDigest,
    message: request.message,
    interrupt: request.interrupt,
    queued: true,
    delivered: false,
  }
  return [
    { file: workerInboxFileFromEventDir(dir, workerId), lines: [`${JSON.stringify(request)}\n`] },
    {
      file: workerControlLogFile(dir, workerId),
      lines: [`${JSON.stringify(event)}\n`],
      options: { directory: supervisorWorkersDir(dir) },
    },
  ]
}

/** Read every atomically admitted request for one exact worker id, in admission order. @stable */
export function readWorkerSteerRequests(eventDir: string, worker?: string): WorkerSteerRequest[] {
  const workerId = worker?.trim()
  if (worker !== undefined && !workerId) return []
  let names: string[]
  assertNoSymlinkDescendant(eventDir, workerSteerRequestsDir(eventDir), 'steer request')
  try {
    names = readdirSync(workerSteerRequestsDir(eventDir))
  } catch {
    return []
  }
  const out: WorkerSteerRequest[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const file = join(workerSteerRequestsDir(eventDir), name)
      assertNoSymlinkDescendant(eventDir, file, 'steer request')
      const parsed = parseWorkerSteerRequest(JSON.parse(readFileSync(file, 'utf8')))
      if (name !== `${operationFileHash(parsed.operationId)}.json`) continue
      if (workerId === undefined || parsed.worker === workerId) out.push(parsed)
    } catch {
      // One corrupt request cannot hide other independently committed operations.
    }
  }
  return out.sort((left, right) =>
    left.at === right.at
      ? left.operationId.localeCompare(right.operationId)
      : left.at.localeCompare(right.at),
  )
}

/** Read one runtime steer acknowledgement, or `undefined` while no manager has answered. @stable */
export function readWorkerSteerAcknowledgement(
  eventDir: string,
  operationId: string,
): WorkerSteerAcknowledgement | undefined {
  const id = operationId.trim()
  if (!id) throw new Error('readWorkerSteerAcknowledgement: operationId is empty')
  const file = workerSteerAcknowledgementFile(eventDir, id)
  assertNoSymlinkDescendant(eventDir, file, 'steer acknowledgement')
  if (!existsSync(file)) return undefined
  const record = parseWorkerSteerAcknowledgement(JSON.parse(readFileSync(file, 'utf8')))
  if (record.operationId !== id) {
    throw new Error(`steer acknowledgement '${file}' belongs to another operation`)
  }
  return record
}

/**
 * Claim one steer for delivery with an atomic no-clobber acknowledgement.
 * Returns `true` only to the process that created the pre-delivery record.
 * @internal
 */
export async function claimWorkerSteerDelivery(
  eventDir: string,
  record: WorkerSteerAcknowledgement,
): Promise<boolean> {
  const exact = parseWorkerSteerAcknowledgement(record)
  if (exact.effect !== 'unknown') {
    throw new Error('steer delivery claim must use effect unknown')
  }
  const request = readWorkerSteerRequest(eventDir, exact.operationId)
  if (request === undefined || request.requestDigest !== exact.requestDigest) {
    throw new Error('steer delivery claim does not match an admitted request')
  }
  const dir = workerSteerAcknowledgementsDir(eventDir)
  assertNoSymlinkDescendant(eventDir, dir, 'steer acknowledgement')
  mkdirSync(dir, { recursive: true })
  assertNoSymlinkDescendant(eventDir, dir, 'steer acknowledgement')
  const file = workerSteerAcknowledgementFile(eventDir, exact.operationId)
  if (await publishExclusiveDurableFileAsync(file, `${JSON.stringify(exact, null, 2)}\n`)) {
    return true
  }
  const winner = readWorkerSteerAcknowledgement(eventDir, exact.operationId)
  if (
    winner === undefined ||
    winner.operationId !== exact.operationId ||
    winner.requestDigest !== exact.requestDigest
  ) {
    throw new Error('steer delivery claim conflicts with another operation')
  }
  return false
}

/** Atomically replace the runtime acknowledgement for one steer operation. @internal */
export async function writeWorkerSteerAcknowledgement(
  eventDir: string,
  record: WorkerSteerAcknowledgement,
): Promise<void> {
  const exact = parseWorkerSteerAcknowledgement(record)
  const request = readWorkerSteerRequest(eventDir, exact.operationId)
  if (request === undefined || request.requestDigest !== exact.requestDigest) {
    throw new Error('steer acknowledgement does not match an admitted request')
  }
  const dir = workerSteerAcknowledgementsDir(eventDir)
  assertNoSymlinkDescendant(eventDir, dir, 'steer acknowledgement')
  mkdirSync(dir, { recursive: true })
  assertNoSymlinkDescendant(eventDir, dir, 'steer acknowledgement')
  const file = workerSteerAcknowledgementFile(eventDir, exact.operationId)
  const prior = readWorkerSteerAcknowledgement(eventDir, exact.operationId)
  if (
    prior !== undefined &&
    prior.effect !== 'unknown' &&
    canonicalCandidateDigest(prior) !== canonicalCandidateDigest(exact)
  ) {
    throw new Error(`steer operation '${exact.operationId}' already has a terminal acknowledgement`)
  }
  await writeAtomicDurableFileAsync(file, `${JSON.stringify(exact, null, 2)}\n`)
}

/** The directory holding every cancellation artifact of one run (request inbox + acknowledgements). */
export function workerCancellationsDir(eventDir: string): string {
  return join(eventDir, 'cancellations')
}

/**
 * The durable cancel-request inbox of one run — one NDJSON line per {@link WorkerCancelRequest}.
 * It stays append-only so independent operations retain admission order and readers can skip a
 * partial trailing line. `appendDurableFile` uses O_APPEND, one write, file fsync, and directory
 * fsync; single-record acknowledgements use atomic replacement instead.
 */
export function workerCancelRequestsFile(eventDir: string): string {
  return join(workerCancellationsDir(eventDir), 'requests.ndjson')
}

/**
 * The acknowledgement file for one cancel operation. The filename is a sanitized stem of the
 * `operationId`; the record inside carries the exact id, and readers verify it so two distinct
 * ids that sanitize to one stem fail loud instead of answering for each other.
 */
export function workerCancellationFile(eventDir: string, operationId: string): string {
  return join(workerCancellationsDir(eventDir), `${safeOperationFile(operationId)}.json`)
}

function safeOperationFile(operationId: string): string {
  const safe = operationId.replace(/[^A-Za-z0-9._-]/g, '_')
  if (safe.length === 0) throw new Error('cancel operationId is empty')
  return safe
}

/** Read every valid cancel request in the run's cancellation inbox. Corrupt lines are skipped. */
export function readWorkerCancelRequests(eventDir: string): WorkerCancelRequest[] {
  const dir = workerCancellationsDir(eventDir)
  const file = workerCancelRequestsFile(eventDir)
  assertNoSymlinkDescendant(eventDir, dir, 'cancel request')
  assertNoSymlinkDescendant(eventDir, file, 'cancel request')
  if (!existsSync(file)) return []
  const out: WorkerCancelRequest[] = []
  const byOperationId = new Map<string, WorkerCancelRequest>()
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return out
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: Partial<WorkerCancelRequest>
    try {
      parsed = JSON.parse(trimmed) as Partial<WorkerCancelRequest>
    } catch {
      // Ignore partial or corrupt input lines; later valid lines still matter.
      continue
    }
    if (!isWorkerCancelRequest(parsed)) continue
    const prior = byOperationId.get(parsed.operationId)
    if (prior !== undefined) {
      assertSameWorkerCancelRequest(prior, parsed)
    } else {
      byOperationId.set(parsed.operationId, parsed)
      out.push(parsed)
    }
  }
  return out
}

/**
 * Read the acknowledgement for one cancel operation. `undefined` when the runtime has not
 * answered. A record whose stored `operationId` differs from the requested one is a filename
 * collision between two sanitized ids — fail loud rather than return another operation's answer.
 */
export function readWorkerCancellation(
  eventDir: string,
  operationId: string,
): WorkerCancellation | undefined {
  const dir = workerCancellationsDir(eventDir)
  const file = workerCancellationFile(eventDir, operationId)
  assertNoSymlinkDescendant(eventDir, dir, 'cancel acknowledgement')
  assertNoSymlinkDescendant(eventDir, file, 'cancel acknowledgement')
  if (!existsSync(file)) return undefined
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as WorkerCancellation
  if (parsed.operationId !== operationId) {
    throw new Error(
      `cancel acknowledgement collision: '${file}' holds operation '${parsed.operationId}', ` +
        `not '${operationId}' — use operation ids that stay distinct after filename sanitization`,
    )
  }
  return parsed
}

/**
 * Durably write one acknowledgement record. The shared writer fsyncs the file and containing
 * directory, so a concurrent reader sees the prior complete record or the new complete record.
 *
 * @internal The runtime acknowledger is the only intended writer; clients read via
 * {@link readWorkerCancellation} or {@link cancelWorker}.
 */
export function writeWorkerCancellation(eventDir: string, record: WorkerCancellation): void {
  const dir = workerCancellationsDir(eventDir)
  assertNoSymlinkDescendant(eventDir, dir, 'cancel acknowledgement')
  mkdirSync(dir, { recursive: true })
  assertNoSymlinkDescendant(eventDir, dir, 'cancel acknowledgement')
  const file = workerCancellationFile(eventDir, record.operationId)
  assertNoSymlinkDescendant(eventDir, file, 'cancel acknowledgement')
  writeAtomicDurableFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
}

/**
 * Request the cancellation of ONE worker, idempotently, and return the operation's current
 * durable state.
 *
 * The write half of the acknowledged-cancellation contract (`writeWorkerSteer` is the steer
 * analog): append the request to the run's cancellation inbox, where the OWNING manager's
 * acknowledger (its turn loop — the root for label/profile references, the parent manager for an
 * exact node id at any depth) applies it — aborting exactly that worker's subtree and recording
 * what it proved. This function never applies the cancellation itself; writing a
 * request file is not an acknowledgement.
 *
 * Idempotency is a lookup: when an acknowledgement for `operationId` already exists, it is
 * returned AS-IS and nothing is appended — repeating one operation can never apply twice. A
 * retry that changes the worker, source, or reason fails closed. A request the runtime has not
 * answered yet returns `effect: 'unknown'` (never a success); call again with the same
 * `operationId` — or `readWorkerCancellation` — to read the acknowledged result after a
 * reconnect.
 */
export function cancelWorker(
  eventDir: string,
  worker: string,
  operationId: string,
  options: { readonly reason?: string; readonly source?: string } = {},
): WorkerCancellation {
  const ref = worker.trim()
  if (!ref) throw new Error('cancelWorker: worker reference is empty')
  const opId = operationId.trim()
  if (!opId) throw new Error('cancelWorker: operationId is empty')
  const pending = readWorkerCancelRequests(eventDir).find((r) => r.operationId === opId)
  const candidate = {
    operationId: opId,
    worker: ref,
    source: options.source ?? 'human',
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  }
  if (pending !== undefined) assertSameWorkerCancelRequest(pending, candidate)
  const acknowledged = readWorkerCancellation(eventDir, opId)
  if (acknowledged !== undefined) {
    if (pending === undefined && options.source !== undefined) {
      throw new Error(
        `cancelWorker: operation '${opId}' cannot verify source without its admitted request`,
      )
    }
    assertWorkerCancellationMatchesCandidate(acknowledged, candidate)
    return acknowledged
  }
  const source = options.source ?? 'human'
  const request: WorkerCancelRequest = pending ?? {
    operationId: opId,
    at: new Date().toISOString(),
    source,
    worker: ref,
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  }
  if (!pending) {
    const dir = workerCancellationsDir(eventDir)
    assertNoSymlinkDescendant(eventDir, dir, 'cancel request')
    mkdirSync(dir, { recursive: true })
    assertNoSymlinkDescendant(eventDir, dir, 'cancel request')
    const file = workerCancelRequestsFile(eventDir)
    assertNoSymlinkDescendant(eventDir, file, 'cancel request')
    appendDurableFile(file, `${JSON.stringify(request)}\n`, { mode: 0o600 })
    appendWorkerControlEvent(eventDir, ref, {
      kind: 'cancel-request',
      operationId: opId,
      source,
      queued: true,
      ...(options.reason === undefined ? {} : { reason: options.reason }),
    })
  }
  return {
    operationId: opId,
    worker: request.worker,
    effect: 'unknown',
    requestedAt: request.at,
    observedAt: request.at,
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    detail: 'request queued; no runtime acknowledger has answered yet',
    terminated: [],
  }
}

type WorkerCancelRequestCandidate = Omit<WorkerCancelRequest, 'at'>

function assertSameWorkerCancelRequest(
  existing: WorkerCancelRequest,
  candidate: WorkerCancelRequestCandidate,
): void {
  if (existing.operationId !== candidate.operationId) {
    throw new Error(`cancelWorker: operation '${candidate.operationId}' has an id collision`)
  }
  if (existing.worker !== candidate.worker) {
    throw new Error(
      `cancelWorker: operation '${candidate.operationId}' conflicts with its admitted request ` +
        `(worker '${existing.worker}' != '${candidate.worker}')`,
    )
  }
  if (existing.source !== candidate.source) {
    throw new Error(
      `cancelWorker: operation '${candidate.operationId}' conflicts with its admitted request ` +
        `(source '${existing.source}' != '${candidate.source}')`,
    )
  }
  if (existing.reason !== candidate.reason) {
    throw new Error(
      `cancelWorker: operation '${candidate.operationId}' conflicts with its admitted request ` +
        `(reason differs)`,
    )
  }
}

function assertWorkerCancellationMatchesCandidate(
  existing: WorkerCancellation,
  candidate: WorkerCancelRequestCandidate,
): void {
  if (existing.worker !== candidate.worker) {
    throw new Error(
      `cancelWorker: operation '${candidate.operationId}' conflicts with its acknowledgement ` +
        `(worker '${existing.worker}' != '${candidate.worker}')`,
    )
  }
  if (existing.reason !== candidate.reason) {
    throw new Error(
      `cancelWorker: operation '${candidate.operationId}' conflicts with its acknowledgement ` +
        `(reason differs)`,
    )
  }
}

function isWorkerCancelRequest(value: Partial<WorkerCancelRequest>): value is WorkerCancelRequest {
  return (
    typeof value.operationId === 'string' &&
    value.operationId.length > 0 &&
    typeof value.at === 'string' &&
    typeof value.source === 'string' &&
    typeof value.worker === 'string' &&
    value.worker.length > 0 &&
    (value.reason === undefined || typeof value.reason === 'string')
  )
}

export function appendWorkerControlEvent(
  eventDir: string,
  label: string,
  event: Record<string, unknown>,
): void {
  try {
    appendRunLines(
      workerControlLogFile(eventDir, label),
      [`${JSON.stringify({ at: new Date().toISOString(), label, ...event })}\n`],
      { directory: supervisorWorkersDir(eventDir) },
    )
  } catch {
    // Control logging is best-effort; the inbox write above is the durable part.
  }
}

/** `appendWorkerControlEvent` on the durable writer, claimed or not, without blocking the caller. */
export async function appendWorkerControlEventAsync(
  eventDir: string,
  label: string,
  event: Record<string, unknown>,
): Promise<void> {
  await runFencedAlways(
    'appendRunLines',
    appendRunLinesFenced,
    workerControlLogFile(eventDir, label),
    [`${JSON.stringify({ at: new Date().toISOString(), label, ...event })}\n`],
    { directory: supervisorWorkersDir(eventDir) },
  ).catch(() => {
    // Control logging is best-effort; the inbox write is the durable part.
  })
}

function workerSteerRequestDigest(value: {
  readonly operationId: string
  readonly worker: string
  readonly message: string
  readonly source: string
  readonly interrupt: boolean
}): Sha256Digest {
  return canonicalCandidateDigest({ kind: 'worker-steer-request.v1', ...value })
}

function operationFileHash(operationId: string): string {
  const id = operationId.trim()
  if (!id) throw new Error('steer operationId is empty')
  return sha256(id)
}

interface SteerAdmission {
  readonly request: WorkerSteerRequest
  readonly replayed: boolean
}

function admitSteerRequest(file: string, request: WorkerSteerRequest): SteerAdmission {
  return (
    replayedSteerRequest(file, request) ??
    steerAdmission(file, request, publishExclusiveDurableFile(file, steerRequestText(request)))
  )
}

async function admitSteerRequestAsync(
  file: string,
  request: WorkerSteerRequest,
): Promise<SteerAdmission> {
  return (
    replayedSteerRequest(file, request) ??
    steerAdmission(
      file,
      request,
      await runFencedAlways(
        'publishExclusiveDurableFile',
        publishExclusiveFenced,
        file,
        steerRequestText(request),
      ),
    )
  )
}

const steerRequestText = (request: WorkerSteerRequest): string =>
  `${JSON.stringify(request, null, 2)}\n`

function replayedSteerRequest(
  file: string,
  request: WorkerSteerRequest,
): SteerAdmission | undefined {
  const existing = readWorkerSteerRequestFile(file)
  if (existing === undefined) return undefined
  assertSameSteerRequest(existing, request)
  return { request: existing, replayed: true }
}

function steerAdmission(
  file: string,
  request: WorkerSteerRequest,
  published: boolean,
): SteerAdmission {
  if (published) return { request, replayed: false }
  const winner = readWorkerSteerRequestFile(file)
  if (winner === undefined) {
    throw new Error('steer request publication lost its winner')
  }
  assertSameSteerRequest(winner, request)
  return { request: winner, replayed: true }
}

/** Read the digest-verified request for this exact operation. @internal */
export function readWorkerSteerRequest(
  eventDir: string,
  operationId: string,
): WorkerSteerRequest | undefined {
  const file = workerSteerRequestFile(eventDir, operationId)
  assertNoSymlinkDescendant(eventDir, file, 'steer request')
  const request = readWorkerSteerRequestFile(file)
  if (request !== undefined && request.operationId !== operationId) {
    throw new Error('steer request file belongs to another operation')
  }
  return request
}

function readWorkerSteerRequestFile(file: string): WorkerSteerRequest | undefined {
  if (!existsSync(file)) return undefined
  return parseWorkerSteerRequest(JSON.parse(readFileSync(file, 'utf8')))
}

function parseWorkerSteerRequest(value: unknown): WorkerSteerRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('steer request is malformed')
  }
  const request = value as Partial<WorkerSteerRequest>
  if (
    request.schemaVersion !== 1 ||
    typeof request.operationId !== 'string' ||
    request.operationId.length === 0 ||
    typeof request.requestDigest !== 'string' ||
    typeof request.at !== 'string' ||
    typeof request.source !== 'string' ||
    request.source.length === 0 ||
    typeof request.worker !== 'string' ||
    request.worker.length === 0 ||
    typeof request.message !== 'string' ||
    request.message.trim().length === 0 ||
    typeof request.interrupt !== 'boolean'
  ) {
    throw new Error('steer request is malformed')
  }
  const exact = request as WorkerSteerRequest
  const expected = workerSteerRequestDigest({
    operationId: exact.operationId,
    worker: exact.worker,
    message: exact.message,
    source: exact.source,
    interrupt: exact.interrupt,
  })
  if (exact.requestDigest !== expected) throw new Error('steer request digest does not match')
  return exact
}

function parseWorkerSteerAcknowledgement(value: unknown): WorkerSteerAcknowledgement {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('steer acknowledgement is malformed')
  }
  const record = value as Partial<WorkerSteerAcknowledgement>
  if (
    record.schemaVersion !== 1 ||
    typeof record.operationId !== 'string' ||
    record.operationId.length === 0 ||
    typeof record.requestDigest !== 'string' ||
    typeof record.worker !== 'string' ||
    record.worker.length === 0 ||
    (record.effect !== 'unknown' &&
      record.effect !== 'delivered' &&
      record.effect !== 'not_live' &&
      record.effect !== 'unsupported' &&
      record.effect !== 'refused') ||
    typeof record.requestedAt !== 'string' ||
    typeof record.observedAt !== 'string' ||
    typeof record.detail !== 'string' ||
    (record.messageId !== undefined && typeof record.messageId !== 'string') ||
    (record.interrupted !== undefined && record.interrupted !== false) ||
    (record.deliveryStage !== undefined &&
      record.deliveryStage !== 'queued' &&
      record.deliveryStage !== 'offered' &&
      record.deliveryStage !== 'consumed') ||
    (record.pausedOn !== undefined && typeof record.pausedOn?.stop !== 'string')
  ) {
    throw new Error('steer acknowledgement is malformed')
  }
  return record as WorkerSteerAcknowledgement
}

function assertSameSteerRequest(existing: WorkerSteerRequest, candidate: WorkerSteerRequest): void {
  if (existing.operationId !== candidate.operationId) {
    throw new Error('steer operation file collision')
  }
  if (existing.requestDigest !== candidate.requestDigest) {
    throw new Error(
      `writeWorkerSteer: operation '${candidate.operationId}' conflicts with its admitted request`,
    )
  }
}
