import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { journalFileStamp } from '../../durable/jsonl-append'
import { spawnJournalRecordEvents } from '../../durable/spawn-journal/record-events'
import type { SettledWorker } from '../../mcp/tools/coordination-contracts'
import type { LeadMessage } from '../../mcp/tools/coordination-events'
import type { DownMessageEvent } from '../../mcp/tools/coordination-messages'
import type { InboxReceipt } from './inbox'
import { isTerminalNodeStatus } from './node-status'
import type { RunCancelRequest } from './run-cancellation'
import {
  applyRunCancellation,
  type RunCancellation,
  readRunCancellation,
  readRunCancelRequest,
  writeRunCancellation,
} from './run-cancellation'
import {
  claimWorkerSteerDelivery,
  readWorkerCancellation,
  readWorkerCancelRequests,
  readWorkerSteerAcknowledgement,
  readWorkerSteerRequest,
  readWorkerSteerRequests,
  type WorkerCancellation,
  type WorkerCancelRequest,
  type WorkerSteerAcknowledgement,
  type WorkerSteerRequest,
  workerCancelRequestsFile,
  workerSteerRequestsDir,
  writeWorkerCancellation,
  writeWorkerSteerAcknowledgement,
} from './run-layout'
import { cancelOutcome, scopeNodeReaders } from './scope-observation'
import type { Scope } from './types'

const SPAWN_JOURNAL_FILE = 'spawn-journal.jsonl'

type ControlPass = 'poll' | 'turn' | 'boundary' | 'final'

// Nested managers watch the same two paths. Only sibling timer callbacks may
// share a stamp until the next check phase. An explicit turn, delivery retry
// or boundary always sees the file as it is now. No requests are shared.
const pollStamps = new Map<string, string>()

// Most turns have no control inbox. Poll without throwing for an absent path,
// and notice replacements even when the request file has the same byte count.
function controlStamp(path: string, poll = false): string {
  const prior = poll ? pollStamps.get(path) : undefined
  if (prior !== undefined) return prior
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    const stamp = stat ? journalFileStamp(stat) : 'missing'
    if (poll) {
      if (!pollStamps.size) setImmediate(() => pollStamps.clear()).unref()
      pollStamps.set(path, stamp)
    }
    return stamp
  } catch {
    return 'missing'
  }
}

/** One stamp per path pair, independent of the managers that may read the requests. */
export function pollControlStamp(dir?: string, steerDir?: string): string {
  const cancel = dir === undefined ? '' : controlStamp(workerCancelRequestsFile(dir), true)
  const steer = steerDir === undefined ? '' : controlStamp(workerSteerRequestsDir(steerDir), true)
  return `${cancel}/${steer}`
}

interface Tail {
  file: string
  offset: number
  partial: string
  at: Map<string, string>
}

function appendedLines(tail: Tail): string[] | undefined {
  let size: number
  try {
    size = statSync(tail.file).size
  } catch {
    return undefined
  }
  if (size < tail.offset) {
    tail.offset = 0
    tail.partial = ''
    tail.at.clear()
  }
  if (size === tail.offset) return undefined
  const buf = Buffer.allocUnsafe(size - tail.offset)
  const fd = openSync(tail.file, 'r')
  try {
    const got = readSync(fd, buf, 0, buf.length, tail.offset)
    tail.offset += got
    const text = tail.partial + buf.subarray(0, got).toString('utf8')
    const parts = text.split('\n')
    tail.partial = text.endsWith('\n') ? '' : (parts.pop() ?? '')
    if (text.endsWith('\n')) parts.pop()
    return parts
  } finally {
    closeSync(fd)
  }
}

function indexDeaths(tail: Tail): boolean {
  const lines = appendedLines(tail)
  if (lines === undefined) return false
  let grew = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      for (const event of spawnJournalRecordEvents(JSON.parse(trimmed))) {
        if (event === undefined) continue
        const died =
          (event.kind === 'settled' && event.status === 'down') || event.kind === 'cancelled'
        if (!died || typeof event.id !== 'string' || typeof event.at !== 'string') continue
        const prev = tail.at.get(event.id)
        if (prev !== undefined && prev >= event.at) continue
        tail.at.set(event.id, event.at)
        grew = true
      }
    } catch {}
  }
  return grew
}

function descendantsSince(tail: Tail, nodeId: string, sinceIso: string): string[] {
  const prefix = `${nodeId}:`
  const ids = [...tail.at.keys()].filter(
    (id) => id.startsWith(prefix) && (tail.at.get(id) ?? '') >= sinceIso,
  )
  ids.sort()
  return ids
}

interface CancelAcknowledgerDeps {
  readonly dir: string
  readonly coord: {
    settled(): ReadonlyArray<SettledWorker>
    abortWorker(
      ref: string,
      reason?: string,
    ): { readonly id: string; readonly label: string } | undefined
  }
  readonly scope: Scope<unknown>
  readonly now: () => number
  readonly ownerId: string
  readonly controlScope: 'run' | 'subtree'
  readonly abortRun?: (reason: string, request?: RunCancelRequest) => void
}

export interface RootSteer {
  readonly steer: string
  readonly interrupt: boolean
  readonly messageId: string
  readonly receipt: (receipt: InboxReceipt) => void
}

interface SteerAcknowledgerDeps {
  readonly deliverRoot?: (message: RootSteer) => boolean
  /** The stop-pause holding the root, read when a root steer waits for a turn. */
  readonly rootPause?: () => WorkerSteerAcknowledgement['pausedOn']
  /** Why the root's running execution has not taken a root steer that waits for a turn. */
  readonly rootRefusal?: (messageId: string) => string | undefined
  readonly dir: string
  readonly coord: {
    steerWorker(
      workerId: string,
      instruction: string,
      options?: { readonly interrupt?: boolean },
    ): Promise<DownMessageEvent>
  }
  readonly now: () => number
  readonly ownerId: string
  readonly signal?: AbortSignal
}

const QUEUED_ROOT_DETAIL = 'queued in the root inbox; no root turn has consumed it yet'

function rootPauseDetail(pause: WorkerSteerAcknowledgement['pausedOn']): string {
  if (pause === undefined) return ''
  const left = pause.tokensLeft === undefined ? '' : ` with ${pause.tokensLeft} tokens left`
  return `; the root is paused on ${pause.stop}${left}`
}

/** The prior journal and the durable root request must name exactly the same waiting operation.
 * The caller separately proves the root had no execution that could have received that row. */
function samePendingRootSteer(deps: SteerAcknowledgerDeps, message: LeadMessage): boolean {
  if (!deps.deliverRoot || message.kind !== 'steer' || !message.messageId?.trim()) return false
  const request = readWorkerSteerRequest(deps.dir, message.messageId)
  if (
    request?.worker !== deps.ownerId ||
    request.message !== message.text ||
    request.interrupt !== message.interrupt
  )
    return false
  const claim = readWorkerSteerAcknowledgement(deps.dir, message.messageId)
  return (
    claim?.effect === 'unknown' &&
    claim.worker === request.worker &&
    claim.requestDigest === request.requestDigest &&
    claim.requestedAt === request.at &&
    claim.detail.startsWith(QUEUED_ROOT_DETAIL)
  )
}

/** Unknown ack lands before delivery. A crash can lose the steer; a restart must not deliver it twice. */
export function createSteerAcknowledger(deps: SteerAcknowledgerDeps): {
  pass(phase: ControlPass): Promise<void> | undefined
  flushRootSteers(): Promise<void>
  pendingRootSteer(message: LeadMessage): boolean
  confirmRootSteerInput(operationId: string, executionId: string): Promise<void>
} {
  const iso = () => new Date(deps.now()).toISOString()
  const awaiting = new Map<string, WorkerSteerRequest>()
  // The stop and refusal each queued root steer's acknowledgement last named: each is written once,
  // never again as a live child's spend moves `tokensLeft`.
  const named = new Map<string, string>()
  // The exclusive claim has one owner. Serialize its provisional writes with its final receipt.
  const provisional = new Map<string, Promise<void>>()

  const paused = (): Pick<WorkerSteerAcknowledgement, 'pausedOn'> & { why: string } => {
    const pause = deps.rootPause?.()
    if (pause === undefined) return { why: '' }
    return { pausedOn: pause, why: rootPauseDetail(pause) }
  }
  const queuedRoot = async (request: WorkerSteerRequest): Promise<void> => {
    // A receipt answered while an earlier write was awaited has already written the outcome.
    if (!awaiting.has(request.operationId)) return
    const { pausedOn, why } = paused()
    const refusal = deps.rootRefusal?.(request.operationId)
    const key = JSON.stringify([pausedOn?.stop, refusal])
    if (named.get(request.operationId) === key) return
    named.set(request.operationId, key)
    const write = (provisional.get(request.operationId) ?? Promise.resolve()).then(() =>
      writeWorkerSteerAcknowledgement(deps.dir, {
        ...base(request),
        effect: 'unknown',
        observedAt: iso(),
        detail: `${QUEUED_ROOT_DETAIL}${why}${refusal === undefined ? '' : `; the running turn could not take it: ${refusal}`}`,
        ...(pausedOn === undefined ? {} : { pausedOn }),
      }),
    )
    provisional.set(request.operationId, write)
    try {
      await write
    } finally {
      if (provisional.get(request.operationId) === write) provisional.delete(request.operationId)
    }
  }
  const answerRoot = async (
    request: WorkerSteerRequest,
    receipt: InboxReceipt,
    recoveredInput = false,
  ): Promise<void> => {
    if (!awaiting.delete(request.operationId) && !recoveredInput) return
    named.delete(request.operationId)
    await provisional.get(request.operationId)
    const { pausedOn, why }: ReturnType<typeof paused> =
      receipt.status === 'failed' ? paused() : { why: '' }
    await writeWorkerSteerAcknowledgement(deps.dir, {
      ...base(request),
      messageId: receipt.messageId,
      ...rootSteerOutcome(receipt, why),
      observedAt: iso(),
      ...(pausedOn === undefined ? {} : { pausedOn }),
    })
  }

  const base = (
    request: WorkerSteerRequest,
  ): Omit<WorkerSteerAcknowledgement, 'effect' | 'observedAt' | 'detail'> => ({
    schemaVersion: 1,
    operationId: request.operationId,
    requestDigest: request.requestDigest,
    worker: request.worker,
    requestedAt: request.at,
  })
  // A root answers its receipt synchronously; its acknowledgement write is awaited by the next
  // pass, and a failed one fails that pass and every pass after it.
  const answering = new Map<string, Promise<void>>()
  let answerFailure: { readonly error: unknown } | undefined
  const answerLater = (
    request: WorkerSteerRequest,
    receipt: InboxReceipt,
    recoveredInput = false,
  ): void => {
    if (answering.has(request.operationId)) return
    const write = answerRoot(request, receipt, recoveredInput).catch((error: unknown) => {
      answerFailure ??= { error }
    })
    answering.set(request.operationId, write)
    void write.finally(() => answering.delete(request.operationId))
  }
  const answered = async (): Promise<void> => {
    await Promise.all(answering.values())
    if (answerFailure !== undefined) throw answerFailure.error
  }
  // Steers a pass is claiming or answering. Their writes await the durable writer, so another
  // pass can run before the acknowledgement reaches disk.
  const deciding = new Map<string, RootDecision | undefined>()
  // Delivery claims still on their way to disk, and whether the final pass has begun.
  const claiming = new Set<Promise<boolean>>()
  let finalizing = false
  const requestsDir = workerSteerRequestsDir(deps.dir)
  let steerStamp = ''
  let steerIdle = false
  const steerChanged = (phase: 'turn' | 'boundary' | 'final'): boolean => {
    const stamp = controlStamp(requestsDir)
    const changed = stamp !== steerStamp
    if (changed && phase !== 'boundary') steerStamp = stamp
    return changed
  }

  const runPass = async (
    phase: 'turn' | 'boundary' | 'final',
    sealingInput = false,
  ): Promise<void> => {
    if (phase === 'final') {
      finalizing = true
      // Claims still reaching disk settle first, so the final pass reads them as claimed.
      await Promise.allSettled(claiming)
    }
    await answered()
    if (phase === 'turn') for (const request of [...awaiting.values()]) await queuedRoot(request)
    const changed = steerChanged(phase)
    if (!sealingInput && phase !== 'final' && !changed && steerIdle) return
    for (const request of readWorkerSteerRequests(deps.dir)) {
      if (phase !== 'final' && deps.signal?.aborted) {
        steerIdle = false
        return
      }
      const rootRequest = request.worker === deps.ownerId && deps.deliverRoot !== undefined
      // A boundary pass must not deliver to a worker whose execution already finished.
      if (phase === 'boundary' && !rootRequest) continue
      if (!rootRequest && !isDirectChildNodeId(deps, request.worker)) continue
      const queued = awaiting.get(request.operationId)
      if (phase === 'final' && queued !== undefined) {
        await answerRoot(queued, {
          status: 'failed',
          messageId: request.operationId,
          cause: 'closed',
          reason: 'the run ended before a root turn read it',
        })
        continue
      }
      if (deciding.has(request.operationId)) {
        // An overlapping poll can have written the root claim before publishing the lead message.
        // At input seal, wait for that root decision even when the claim is already on disk.
        if (sealingInput) {
          const failed = await deciding.get(request.operationId)?.promise
          if (failed) throw failed.error
        }
        continue
      }
      if (readWorkerSteerAcknowledgement(deps.dir, request.operationId) !== undefined) continue
      const rootDecision = rootRequest ? rootDecisionSlot() : undefined
      deciding.set(request.operationId, rootDecision)
      let failed: { error: unknown } | undefined
      try {
        if (phase === 'final') {
          await writeWorkerSteerAcknowledgement(deps.dir, {
            ...base(request),
            effect: 'not_live',
            observedAt: iso(),
            detail: 'run ended before the steer was applied',
          })
          continue
        }
        const claim = claimWorkerSteerDelivery(deps.dir, {
          ...base(request),
          effect: 'unknown',
          observedAt: iso(),
          detail: 'delivery admitted; outcome not yet known',
        })
        claiming.add(claim)
        const claimed = await claim.finally(() => claiming.delete(claim))
        if (!claimed) continue
        // The final pass began while this claim reached disk: nothing will consume a delivery now.
        if (finalizing) {
          await writeWorkerSteerAcknowledgement(deps.dir, {
            ...base(request),
            effect: 'not_live',
            observedAt: iso(),
            detail: 'run ended before the steer was applied',
          })
          continue
        }
        try {
          let outcome: Pick<DownMessageEvent, 'delivered' | 'outcome'> &
            Partial<Pick<DownMessageEvent, 'receiptId'>>
          if (rootRequest) {
            awaiting.set(request.operationId, request)
            const delivered = deps.deliverRoot!({
              steer: request.message,
              interrupt: request.interrupt,
              messageId: request.operationId,
              receipt: (receipt) => answerLater(request, receipt),
            })
            if (!delivered) awaiting.delete(request.operationId)
            outcome = { delivered, outcome: delivered ? 'delivered' : 'runtime-has-no-inbox' }
          } else {
            outcome = await deps.coord.steerWorker(request.worker, request.message, {
              interrupt: request.interrupt,
            })
          }
          if (rootRequest && outcome.delivered) {
            if (awaiting.has(request.operationId)) await queuedRoot(request)
            continue
          }
          const effect: WorkerSteerAcknowledgement['effect'] = outcome.delivered
            ? 'delivered'
            : outcome.outcome === 'runtime-has-no-inbox'
              ? 'unsupported'
              : outcome.outcome === 'unknown-worker' ||
                  outcome.outcome === 'already-settled' ||
                  outcome.outcome === 'scope-stopped'
                ? 'not_live'
                : 'unknown'
          await writeWorkerSteerAcknowledgement(deps.dir, {
            ...base(request),
            effect,
            ...(outcome.receiptId === undefined ? {} : { messageId: outcome.receiptId }),
            observedAt: iso(),
            detail: rootRequest
              ? 'the root exposes no accepting inbox at delivery time'
              : steerAcknowledgementDetail(outcome),
          })
        } catch (error) {
          void error
          awaiting.delete(request.operationId)
          await writeWorkerSteerAcknowledgement(deps.dir, {
            ...base(request),
            effect: 'unknown',
            observedAt: iso(),
            detail: 'delivery outcome is unknown after a runtime error',
          })
        }
      } catch (error) {
        failed = { error }
        throw error
      } finally {
        deciding.delete(request.operationId)
        rootDecision?.resolve(failed)
      }
    }
    if (phase === 'final') await answered()
    if (phase === 'turn') steerIdle = true
  }
  return {
    pass(visit) {
      const phase = visit === 'poll' ? 'turn' : visit
      // A native manager may poll thousands of times between requests. Pending deliveries
      // and failed writes still go through the full acknowledgement path on an unchanged inbox.
      if (
        phase === 'turn' &&
        steerIdle &&
        !answerFailure &&
        !answering.size &&
        !awaiting.size &&
        controlStamp(requestsDir, visit === 'poll') === steerStamp
      )
        return
      return runPass(phase)
    },
    pendingRootSteer: (message) => samePendingRootSteer(deps, message),
    // Re-read the durable request set: a worker poll may already have advanced its directory
    // stamp while that worker's instruction is still being recorded.
    flushRootSteers: () => runPass('boundary', true),
    // A recovered owner supplies IDs from its sealed input and the exact confirmed dispatch.
    // Its previous process's inbox callbacks no longer exist. Reconcile only an outstanding
    // root claim, without applying the operation a second time.
    async confirmRootSteerInput(operationId, executionId) {
      if (!deps.deliverRoot) return
      await answered()
      const claim = readWorkerSteerAcknowledgement(deps.dir, operationId)
      if (claim?.effect !== 'unknown' || claim.worker !== deps.ownerId) return
      const request = readWorkerSteerRequest(deps.dir, operationId)
      if (request?.worker !== deps.ownerId || request.requestDigest !== claim.requestDigest) return
      answerLater(
        request,
        {
          status: 'offered',
          via: 'input',
          messageId: operationId,
          attemptId: executionId,
          ...(request.interrupt ? { interrupted: false } : {}),
        },
        true,
      )
      await answered()
    },
  }
}

function rootSteerOutcome(
  receipt: InboxReceipt,
  pauseDetail: string,
): Pick<WorkerSteerAcknowledgement, 'effect' | 'detail' | 'deliveryStage' | 'interrupted'> {
  if (receipt.status === 'failed')
    return {
      effect: receipt.cause === 'unconfirmed' ? 'unknown' : 'not_live',
      detail: `the root steer receipt failed: ${receipt.reason}${pauseDetail}`,
    }
  let detail: string
  switch (receipt.status) {
    case 'queued':
      detail = `the native execution queued the root steer in ${receipt.attemptId}`
      break
    case 'offered':
      detail =
        receipt.via === 'input'
          ? `the native execution accepted the root steer in its input for ${receipt.attemptId}`
          : `the manager tool response offered the root steer in ${receipt.attemptId}`
      break
    case 'consumed':
      detail = `the root consumed the steer in ${receipt.attemptId}`
      break
  }
  return {
    effect: 'delivered',
    deliveryStage: receipt.status,
    ...(receipt.interrupted === false ? { interrupted: false } : {}),
    detail:
      receipt.interrupted === false
        ? `${detail}; this delivery did not interrupt the active step`
        : detail,
  }
}

function steerAcknowledgementDetail(outcome: Pick<DownMessageEvent, 'outcome'>): string {
  switch (outcome.outcome) {
    case 'delivered':
      return 'the owning manager delivered the steer to the exact live worker'
    case 'runtime-has-no-inbox':
      return 'the exact worker does not expose a steer inbox'
    case 'unknown-worker':
      return 'the owning manager does not know the exact worker'
    case 'already-settled':
      return 'the exact worker settled before delivery'
    case 'not-started':
      return 'the exact worker is live but its inbox is not open at this moment; try again shortly, and read the worker first'
    case 'scope-stopped':
      return 'the owning manager stopped before delivery'
    case 'revision-changed':
      return 'the exact worker changed after it was observed, so the steer was not sent'
    case 'runtime-error':
      return 'delivery outcome is unknown after a runtime error'
  }
}

export function createCancelAcknowledger(deps: CancelAcknowledgerDeps): {
  pass(phase: ControlPass): void
  pending(): boolean
  finish(): void
} {
  const tracked = new Map<string, WorkerCancellation>()
  let runTracked: RunCancellation | undefined
  const iso = () => new Date(deps.now()).toISOString()
  const waiting = new Map<string, WorkerCancelRequest>()
  const reconciling = new Map<string, WorkerCancellation>()
  const regrowing = new Set<string>()
  const requestsFile = workerCancelRequestsFile(deps.dir)
  let inboxStamp: string | undefined
  const deaths: Tail = {
    file: join(deps.dir, SPAWN_JOURNAL_FILE),
    offset: 0,
    partial: '',
    at: new Map(),
  }
  const watch = (record: WorkerCancellation): void => {
    if (record.effect === 'cancel_requested') reconciling.set(record.operationId, record)
    else reconciling.delete(record.operationId)
    // Older terminal records only retain the last observation. Never substitute the
    // client's request clock for an unknown abort time.
    const at = record.abortIssuedAt
    if (record.effect === 'cancelled' && typeof at === 'string' && new Date(at).toJSON() === at)
      regrowing.add(record.operationId)
    else regrowing.delete(record.operationId)
  }

  const write = (record: WorkerCancellation): void => {
    writeWorkerCancellation(deps.dir, record)
    tracked.set(record.operationId, record)
    watch(record)
  }

  const owned = (ref: string): boolean => {
    if (isDirectChildNodeId(deps, ref)) return true
    if (deps.controlScope !== 'run') return false
    return !ref.startsWith(`${deps.ownerId}:`) && ref !== deps.ownerId
  }

  const deliveredTerminal = (id: string): 'down' | 'done' | undefined => {
    const row = deps.coord.settled().find((w) => w.id === id)
    if (row !== undefined) return row.status
    const node = deps.scope.view.nodes.find((n) => n.id === id)
    if (node === undefined) return undefined
    if (node.status === 'done') return 'done'
    if (node.status === 'failed' || node.status === 'cancelled') return 'down'
    return undefined
  }

  const apply = (request: WorkerCancelRequest): void => {
    const observedAt = iso()
    const aborted = deps.coord.abortWorker(request.worker, request.reason ?? 'cancel requested')
    const base = {
      operationId: request.operationId,
      worker: request.worker,
      requestedAt: request.at,
      observedAt,
      ...(request.reason === undefined ? {} : { reason: request.reason }),
    }
    if (aborted !== undefined) {
      write({
        ...base,
        effect: 'cancel_requested',
        workerId: aborted.id,
        detail: `abort issued to live worker '${aborted.label}' (${aborted.id}); termination not yet proven`,
        terminated: [],
      })
      return
    }
    // Nothing matched stays pending, so a worker that appears later can still be cancelled.
    const settledNode = deps.scope.view.nodes.find(
      (n) =>
        (n.id === request.worker || n.label === request.worker) && isTerminalNodeStatus(n.status),
    )
    const goneId = settledNode?.id ?? deps.coord.settled().find((w) => w.id === request.worker)?.id
    const gone = goneId === undefined ? undefined : scopeNodeReaders.get(deps.scope)?.ended(goneId)
    if (goneId !== undefined && gone?.status === 'cancelled' && !gone.stopped) {
      write({
        ...base,
        effect: 'cancel_requested',
        workerId: goneId,
        detail: `worker '${goneId}' was told to stop before; termination not yet proven`,
        terminated: [],
      })
      return
    }
    if (goneId !== undefined) {
      write({
        ...base,
        effect: 'not_live',
        workerId: goneId,
        detail: `worker '${goneId}' had already settled before this operation was applied`,
        terminated: [],
      })
    }
  }

  /** Grows only: the worker, the record's ids, and subtree deaths at or after the abort. */
  const provenTerminated = (record: WorkerCancellation, workerId: string): string[] => {
    const since = record.abortIssuedAt ?? record.observedAt
    const ids = new Set<string>([
      ...record.terminated,
      workerId,
      ...descendantsSince(deaths, workerId, since),
    ])
    return [...ids].sort()
  }

  const reconcile = (record: WorkerCancellation): void => {
    const workerId = record.workerId
    if (workerId === undefined) return
    const terminal = deliveredTerminal(workerId)
    if (terminal === undefined) return
    const outcome = cancelOutcome(scopeNodeReaders.get(deps.scope)?.ended(workerId))
    // Runtime stopped waiting for the worker, but nothing has confirmed yet that it stopped.
    if (outcome === 'stopping') return
    if (terminal === 'down' && outcome !== 'not-live') {
      write({
        ...record,
        effect: 'cancelled',
        abortIssuedAt: record.observedAt,
        observedAt: iso(),
        terminated: provenTerminated(record, workerId),
        detail: `worker '${workerId}' reached a terminal down state on the settle path`,
      })
      return
    }
    write({
      ...record,
      effect: 'not_live',
      observedAt: iso(),
      terminated: [],
      detail: `worker '${workerId}' ended by itself (${terminal}) despite the abort request; nothing was terminated`,
    })
  }

  const regrow = (record: WorkerCancellation): void => {
    const workerId = record.workerId
    if (workerId === undefined) return
    const terminated = provenTerminated(record, workerId)
    if (terminated.length > record.terminated.length) {
      write({ ...record, observedAt: iso(), terminated })
    }
  }

  const passRun = (): void => {
    if (deps.controlScope !== 'run' || deps.abortRun === undefined) return
    if (runTracked !== undefined) return
    runTracked = applyRunCancellation(deps.dir, deps.abortRun, iso)
  }

  const ingest = (poll: boolean): void => {
    const stamp = controlStamp(requestsFile, poll)
    if (stamp === inboxStamp) return
    inboxStamp = stamp
    for (const request of readWorkerCancelRequests(deps.dir)) {
      if (
        !owned(request.worker) ||
        tracked.has(request.operationId) ||
        waiting.has(request.operationId)
      )
        continue
      const record = readWorkerCancellation(deps.dir, request.operationId)
      if (record === undefined) waiting.set(request.operationId, request)
      else {
        tracked.set(record.operationId, record)
        watch(record)
        // An earlier process told this worker to stop. If it was recovered, it is told again.
        if (record.effect === 'cancel_requested' && record.workerId !== undefined)
          scopeNodeReaders.get(deps.scope)?.abort(record.workerId, record.reason)
      }
    }
  }

  const hasPending = (): boolean => waiting.size + reconciling.size + regrowing.size > 0
  const pass = (visit: ControlPass): void => {
    const phase = visit === 'poll' ? 'turn' : visit
    if (phase === 'turn') passRun()
    ingest(visit === 'poll' && !hasPending())
    if (!hasPending()) return
    const pending = [...reconciling.values()]
    if (phase === 'turn') {
      for (const request of [...waiting.values()]) {
        waiting.delete(request.operationId)
        apply(request)
        if (!tracked.has(request.operationId)) waiting.set(request.operationId, request)
      }
    }
    // Only a pending abort or a cancelled subtree can use descendant deaths.
    // A first cancellation reads the full prefix, including deaths before recovery.
    if (reconciling.size === 0 && regrowing.size === 0) return
    // Read once per pass. A second tail read inside one reconciliation would consume
    // deaths belonging to other operations without waking their regrowth pass.
    const grew = indexDeaths(deaths)
    for (const record of pending) {
      const current = tracked.get(record.operationId)
      if (current?.effect === 'cancel_requested') reconcile(current)
    }
    if (!grew) return
    for (const id of [...regrowing]) {
      const record = tracked.get(id)
      if (record !== undefined) regrow(record)
    }
  }

  return {
    pass,
    pending: hasPending,
    finish(): void {
      const runRequest =
        deps.controlScope === 'run' && deps.abortRun !== undefined
          ? readRunCancelRequest(deps.dir)
          : undefined
      if (
        runRequest !== undefined &&
        readRunCancellation(deps.dir, runRequest.operationId) === undefined
      ) {
        writeRunCancellation(deps.dir, {
          operationId: runRequest.operationId,
          effect: 'not_live',
          requestedAt: runRequest.at,
          observedAt: iso(),
          ...(runRequest.reason === undefined ? {} : { reason: runRequest.reason }),
          ...(runRequest.operator === undefined ? {} : { operator: runRequest.operator }),
          detail: 'run ended before the request was applied',
        })
      }
      for (const request of readWorkerCancelRequests(deps.dir)) {
        if (!owned(request.worker)) continue
        const record =
          tracked.get(request.operationId) ?? readWorkerCancellation(deps.dir, request.operationId)
        if (record === undefined) {
          write({
            operationId: request.operationId,
            worker: request.worker,
            effect: 'not_live',
            requestedAt: request.at,
            observedAt: iso(),
            ...(request.reason === undefined ? {} : { reason: request.reason }),
            detail: 'run ended before the request was applied',
            terminated: [],
          })
          continue
        }
        if (record.effect === 'cancel_requested') {
          // Abort went out. The run ended before termination was proven, so this is not success.
          write({
            ...record,
            effect: 'unknown',
            observedAt: iso(),
            detail: 'abort issued; run ended before termination was observed',
          })
        }
      }
    },
  }
}

function isDirectChildNodeId(owner: { readonly ownerId: string }, ref: string): boolean {
  return ref.startsWith(`${owner.ownerId}:s`) && /^s\d+$/.test(ref.slice(owner.ownerId.length + 1))
}

// The package targets ES2022, which has no Promise.withResolvers.
interface RootDecision {
  readonly promise: Promise<{ error: unknown } | undefined>
  readonly resolve: (failed: { error: unknown } | undefined) => void
}

function rootDecisionSlot(): RootDecision {
  let resolve!: RootDecision['resolve']
  const promise = new Promise<{ error: unknown } | undefined>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}
