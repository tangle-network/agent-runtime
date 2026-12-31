/**
 * Durable side-log for coordination evidence the spawn journal does not own: questions, analyst
 * findings, answer decisions, authorized continuation receipts, delivery-attempt markers, and
 * delivery outcomes. A durable run
 * (`supervise({ runDir })`) appends them as they publish and loads them on resume, so a restarted
 * coordinator retains the exact evidence produced by prior processes.
 *
 * Answer down-events also fold status on load: a question answered before the crash reloads as
 * `answered`, not as a re-blocking `open`. Settled events are skipped (the spawn journal is their
 * ledger). A receipt followed by an attempt but no outcome proves the process died in the delivery
 * window; that outcome remains unknown and no prior instruction is auto-delivered.
 *
 * JSONL, one record per event, fsynced before acknowledgment, keyed by `runId` — several runs may share one log file
 * exactly as they share one spawn-journal file.
 *
 * @experimental
 */

import { type FileHandle, mkdir, open } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  appendEncodedJsonLines,
  encodeJsonLine,
  journalFileStamp,
} from '../../durable/jsonl-append'
import { isNoEntError, JsonlRanges, readCommittedJsonLines } from '../../durable/jsonl-file'
import { captureRunWriteContext, currentRunWriteClaim } from '../../durable/run-fence'
import type {
  AnalystFindingEvent,
  DefinedAnalystRecord,
} from '../../mcp/tools/coordination-analysts'
import type { CoordinationEvent } from '../../mcp/tools/coordination-events'
import type { ContinuationInstruction } from '../../mcp/tools/coordination-messages'
import type {
  QuestionEscalationRecord,
  QuestionRecord,
} from '../../mcp/tools/coordination-questions'
import type { BusRecord } from './event-bus'
import type { PeerMailEvent } from './peer-mail'

/** Stable identity of the supervisor that owns one coordination stream. High-level supervision
 * derives it from the exact root/child execution identity plus its parent assignment. */
export type CoordinationOwnerId = string

/** Durable delivery evidence retained in commit order. An attempt without a later event carrying
 * the same `receiptId` has an unknown outcome after a crash and is never replayed. */
export type CoordinationDeliveryEvidence = Extract<
  CoordinationEvent,
  { readonly type: 'delivery-attempt' | 'steer' | 'answer' }
>

/** Coordination evidence loaded from prior processes of one durable supervised run. */
export interface PriorCoordination {
  /** The owner filter used for this replay. Omitted only for the compatibility all-owner read. */
  readonly ownerId?: CoordinationOwnerId
  /** Every question the prior process raised, with answer-status folded in, raise order. */
  readonly questions: ReadonlyArray<QuestionRecord>
  /** Every analyst finding the prior process published, publish order. */
  readonly findings: ReadonlyArray<AnalystFindingEvent>
  /** Every `ask_parent` escalation the prior process made, raise order. An undelivered one names a
   * question the run raised that nothing above it received — retained so a resuming operator sees
   * it, never auto-redelivered. */
  readonly escalations: ReadonlyArray<QuestionEscalationRecord>
  /** Every lens the prior process DEFINED at run time, definition order. The exact authored bytes
   * and their digest, so an invented lens can be re-registered and any finding it produced can be
   * traced to the words that produced it. Re-registration is the owner's decision, never automatic:
   * the registry may have changed between processes. */
  readonly analystDefinitions: ReadonlyArray<DefinedAnalystRecord>
  /** Every authorized continuation, in commit order. These are evidence, never replayed to a new
   * worker automatically. */
  readonly continuations: ReadonlyArray<ContinuationInstruction>
  /** Delivery intent and result records in commit order, linked to receipts by `receiptId`. */
  readonly deliveryEvidence: ReadonlyArray<CoordinationDeliveryEvidence>
  /** Every peer-mail attempt the prior process made, delivered and refused alike, in commit order.
   * Evidence of what siblings told each other; never replayed into a new worker's inbox. */
  readonly mail: ReadonlyArray<PeerMailEvent>
  /** Exact source-bus stamps in durable append order. Bus `seq` restarts with each process; append
   * order remains the cross-process replay order. */
  readonly records: ReadonlyArray<BusRecord<CoordinationEvent>>
}

/** The durable coordination side-log seam. `append` records one bus event (kinds it does not
 *  persist are ignored); `load` replays a run's prior records folded into `PriorCoordination`. */
export interface CoordinationLog {
  append(
    runId: string,
    record: BusRecord<CoordinationEvent>,
    ownerId?: CoordinationOwnerId,
  ): Promise<void>
  load(runId: string, ownerId?: CoordinationOwnerId): Promise<PriorCoordination>
}

type CoordinationLogRecord = {
  readonly runId: string
  readonly ownerId?: CoordinationOwnerId
  readonly seq: number
  readonly at: number
  readonly priority: number
  readonly event: CoordinationEvent
}

type LegacyCoordinationLogRecord = {
  readonly runId: string
  readonly ownerId?: CoordinationOwnerId
  readonly at: string
  readonly event: CoordinationEvent
}

/** Persist prior context plus exact continuation authorization, attempt, and result evidence.
 * Settlements have their own journal. */
function persisted(event: CoordinationEvent): boolean {
  return event.type !== 'settled'
}

type StoredRecord = CoordinationLogRecord | LegacyCoordinationLogRecord

// One run context shares this reader among nested supervisors. Keep just the latest
// file generation. A different inode, size or modification invalidates its offsets.
const owners = new WeakMap<
  FileCoordinationLog,
  {
    stamp: string
    ranges: Promise<JsonlRanges<CoordinationOwnerId>>
  }
>()

async function indexOwners(path: string, handle: FileHandle, end: number) {
  const ranges = new JsonlRanges<CoordinationOwnerId>()
  let start = 0
  let offset = 0
  for await (const record of readCommittedJsonLines<StoredRecord>(path, {
    handle,
    end,
    onCommit(next) {
      start = offset
      offset = next
    },
  })) {
    if (record.ownerId !== undefined) ranges.add(record.ownerId, { start, end: offset })
  }
  return ranges
}

async function* readOwner(log: FileCoordinationLog, path: string, owner: CoordinationOwnerId) {
  let handle: FileHandle
  try {
    handle = await open(path, 'r')
  } catch (error) {
    if (isNoEntError(error)) return
    throw error
  }
  try {
    const stat = await handle.stat({ bigint: true })
    const stamp = journalFileStamp(stat)
    let current = owners.get(log)
    if (current?.stamp !== stamp) {
      const ranges = indexOwners(path, handle, Number(stat.size))
      current = { stamp, ranges }
      owners.set(log, current)
      // A failed read must never become a cached empty inbox or poison a retry.
      ranges.catch(() => {
        if (owners.get(log)?.ranges === ranges) owners.delete(log)
      })
    }
    for (const range of (await current.ranges).snapshot(owner)) {
      for await (const record of readCommittedJsonLines<StoredRecord>(path, { handle, ...range })) {
        if (record.ownerId !== owner)
          throw new Error('coordination log changed during indexed read')
        yield record
      }
    }
  } finally {
    await handle.close()
  }
}

/** FS-backed coordination log. Concurrent callers share a commit and wait for its fsync. */
export class FileCoordinationLog implements CoordinationLog {
  private readonly writeContext = captureRunWriteContext()
  private appendTail:
    | {
        claim: ReturnType<typeof currentRunWriteClaim>
        lines?: string[]
        characters: number
        committed: Promise<void>
      }
    | undefined

  constructor(private readonly path: string) {}

  async append(
    runId: string,
    record: BusRecord<CoordinationEvent>,
    ownerId?: CoordinationOwnerId,
  ): Promise<void> {
    if (!persisted(record.event)) return
    // Capture each caller's bytes before grouping so a mutable or unserializable payload cannot
    // alter another caller's record or poison its commit. JSON escapes embedded newlines.
    const entry: CoordinationLogRecord = {
      runId,
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...record,
    }
    const line = encodeJsonLine(entry)
    return this.writeContext(() => this.appendRecord(line))
  }

  private appendRecord(line: string): Promise<void> {
    const claim = currentRunWriteClaim()
    const tail = this.appendTail
    // Cap the joined string. A single oversized record still commits on its own.
    if (tail?.lines && tail.claim === claim && tail.characters + line.length <= 1024 * 1024) {
      tail.lines.push(line)
      tail.characters += line.length + 1
      return tail.committed
    }

    const lines = [line]
    const commit = async () => {
      if (this.appendTail?.lines === lines) this.appendTail.lines = undefined
      await mkdir(dirname(this.path), { recursive: true })
      await appendEncodedJsonLines(this.path, lines.join('\n'))
    }
    const committed = (tail?.committed ?? Promise.resolve()).then(commit, commit)
    this.appendTail = { claim, lines, characters: line.length + 1, committed }
    return committed
  }

  async load(runId: string, ownerId?: CoordinationOwnerId): Promise<PriorCoordination> {
    return foldCoordinationRecords(
      ownerId === undefined
        ? readCommittedJsonLines<StoredRecord>(this.path, { allowMissing: true })
        : readOwner(this, this.path, ownerId),
      runId,
      ownerId,
    )
  }
}

/** @internal Shared replay semantics for file and SQL coordination evidence. */
export async function foldCoordinationRecords(
  source: Iterable<StoredRecord> | AsyncIterable<StoredRecord>,
  runId: string,
  ownerId?: CoordinationOwnerId,
): Promise<PriorCoordination> {
  const byId = new Map<string, QuestionRecord>()
  const findings: AnalystFindingEvent[] = []
  const escalations: QuestionEscalationRecord[] = []
  const analystDefinitions: DefinedAnalystRecord[] = []
  const continuations: ContinuationInstruction[] = []
  const deliveryEvidence: CoordinationDeliveryEvidence[] = []
  const mail: PeerMailEvent[] = []
  const records: BusRecord<CoordinationEvent>[] = []
  let legacySeq = 0
  for await (const stored of source) {
    if (stored.runId !== runId) continue
    // Omitting ownerId preserves the historical all-run read for direct consumers. Runtime always
    // supplies one, so root and nested supervisors never receive one another's evidence.
    if (ownerId !== undefined && stored.ownerId !== ownerId) continue
    const record: BusRecord<CoordinationEvent> =
      'seq' in stored
        ? {
            seq: stored.seq,
            at: stored.at,
            priority: stored.priority,
            event: stored.event,
          }
        : {
            seq: legacySeq++,
            at: Date.parse(stored.at),
            priority: 0,
            event: stored.event,
          }
    records.push(record)
    const ev = record.event
    if (ev.type === 'delivery-attempt' || ev.type === 'steer' || ev.type === 'answer') {
      deliveryEvidence.push(ev)
    }
    if (ev.type === 'question') {
      byId.set(ev.question.id, ev.question)
    } else if (ev.type === 'question-decision') {
      const { questionId, decision } = ev
      const prior = byId.get(questionId)
      const status = decision.kind === 'defer' ? 'deferred' : 'escalated'
      if (prior) byId.set(questionId, { ...prior, status, decision })
    } else if (ev.type === 'finding') {
      findings.push(ev.finding)
    } else if (ev.type === 'answer') {
      // Only accepted delivery resolves a blocking question. Authorization and an attempted
      // refusal remain evidence, but cannot turn "worker never received the answer" into answered
      // state on replay. `by` is not on the wire; prior-run is the honest attribution.
      const prior = byId.get(ev.questionId)
      if (prior && ev.down.delivered) {
        byId.set(ev.questionId, {
          ...prior,
          status: 'answered',
          decision: { kind: 'answer', answer: ev.down.instruction, by: 'prior-run' },
        })
      }
    } else if (ev.type === 'instruction') {
      continuations.push(ev.instruction)
    } else if (ev.type === 'mail') {
      mail.push(ev.mail)
    } else if (ev.type === 'escalation') {
      escalations.push(ev.escalation)
    } else if (ev.type === 'analyst-defined') {
      analystDefinitions.push(ev.analyst)
    }
  }
  return {
    ...(ownerId !== undefined ? { ownerId } : {}),
    questions: [...byId.values()],
    findings,
    escalations,
    analystDefinitions,
    continuations,
    deliveryEvidence,
    mail,
    records,
  }
}
