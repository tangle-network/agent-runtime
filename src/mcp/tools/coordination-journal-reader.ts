import { recordValue } from '../../record-value'
import { resolveRedactor } from '../../redact'
import type { BusRecord, EventBus } from '../../runtime/supervise/event-bus'
import { type InboxReceipt, supervisorOperationText } from '../../runtime/supervise/inbox'
import type { ParkedMessage } from '../../runtime/supervise/parked-messages'
import { detachedFrozen } from '../../runtime/supervise/snapshot'
import type { CoordinationToolsOptions } from './coordination-contracts'
import {
  type CoordinationEvent,
  JOURNAL_READ_BOUNDS,
  type JournalEntry,
  type JournalEventKind,
  type JournalPage,
  journalEventKinds,
  type LeadMessage,
} from './coordination-events'
import { obj } from './coordination-input'
import { safeJsonText } from './coordination-json'

export function createJournalReader({
  opts,
  bus,
  readSteer,
  answerSteer,
}: {
  readonly opts: CoordinationToolsOptions
  readonly bus: EventBus<CoordinationEvent>
  /** A lead message of this process the manager's own read returned in full, by bus `seq`. */
  readonly readSteer: (seq: number, stage?: 'offered', inputExecutionId?: string) => void
  /** A queued lead message a running execution answered for, by bus `seq`. */
  readonly answerSteer: (seq: number, receipt: InboxReceipt) => void
}) {
  let journalReadTo = 0

  // ── read_journal ──────────────────────────────────────────────────────────────
  //
  // Reads `bus.history()`, which is this manager's own log and nothing else. Bounds are clamped,
  // never rejected: a model that asks for 10_000 rows gets `maxLimit` rows and reads the exact
  // bound it was given back in `bounds`, which is more useful than an error it has to re-plan
  // around. A kind it cannot name IS an error, because silently dropping an unknown filter would
  // answer a different question than the one asked.
  const redactJournalEvent = resolveRedactor(opts.redactJournal)
  const clampBound = (raw: unknown, field: string, fallback: number, max: number): number => {
    if (raw === undefined) return fallback
    if (typeof raw !== 'number' || !Number.isInteger(raw))
      throw new Error(`coordination tools: "${field}" must be an integer`)
    return Math.min(Math.max(raw, 1), max)
  }
  const journalKinds = (raw: unknown): ReadonlySet<JournalEventKind> | undefined => {
    if (raw === undefined) return undefined
    if (!Array.isArray(raw))
      throw new Error('coordination tools: "kinds" must be an array of event kinds')
    for (const kind of raw) {
      if (!(journalEventKinds as ReadonlyArray<unknown>).includes(kind))
        throw new Error(
          `coordination tools: "kinds" accepts ${journalEventKinds.join(', ')}; received ${JSON.stringify(kind)}`,
        )
    }
    return new Set(raw as ReadonlyArray<JournalEventKind>)
  }
  // DETACHED, then redacted, in that order and unconditionally. Detaching must not depend on which
  // redactor was configured: `redact: false` or a pass-through domain hook would otherwise hand the
  // manager live references into `bus.history()`, and in code mode a model-written program holds
  // that result and can write through it into the run's own audit log. A redactor that throws
  // yields a marker for that row alone — the manager still learns an event of that kind happened.
  const redactedRow = (record: BusRecord<CoordinationEvent>): unknown => {
    try {
      return redactJournalEvent(detachedFrozen(record.event))
    } catch (error) {
      return {
        type: record.event.type,
        redactionFailed: error instanceof Error ? error.message : String(error),
      }
    }
  }
  // Prior-process rows first, then this process's bus. `row` indexes THIS concatenation, so the
  // cursor is stable across a restart even though the bus `seq` space restarts with it.
  const priorJournal = opts.priorJournal ?? []
  const readJournal = (raw: unknown, trackOwnRead = true): JournalPage => {
    const a = raw === undefined ? {} : obj(raw)
    const sinceRow =
      a.sinceRow === undefined
        ? 0
        : typeof a.sinceRow === 'number' && Number.isInteger(a.sinceRow) && a.sinceRow >= 0
          ? a.sinceRow
          : (() => {
              throw new Error('coordination tools: "sinceRow" must be a non-negative integer')
            })()
    const limit = clampBound(
      a.limit,
      'limit',
      JOURNAL_READ_BOUNDS.defaultLimit,
      JOURNAL_READ_BOUNDS.maxLimit,
    )
    const maxBytes = clampBound(
      a.maxBytes,
      'maxBytes',
      JOURNAL_READ_BOUNDS.defaultMaxBytes,
      JOURNAL_READ_BOUNDS.maxMaxBytes,
    )
    const kinds = journalKinds(a.kinds)
    const live = bus.history()
    const priorRows = priorJournal.length
    const end = priorRows + live.length

    const entries: JournalEntry[] = []
    // Seeded with the array's own two brackets, and each later row adds its separating comma, so
    // `usedBytes` equals the byte length of the `entries` array the caller receives — not a sum
    // that ignores the envelope and overshoots the budget by a few bytes on a full page.
    const envelopeBytes = 2
    let usedBytes = envelopeBytes
    let matches = 0
    // A bound APPLIED, which is not the same as "records were left over": an oversize row is
    // consumed and still elided, so a caller keying completeness off `truncated` must see it.
    let bounded = false
    // Visit only the suffix. A filtered page owes an exact count of later matches,
    // but only entries we can deliver need stamps, redaction and serialization.
    for (let index = sinceRow; index < end; index++) {
      const prior = index < priorRows
      const record = prior ? priorJournal[index]! : live[index - priorRows]!
      if (kinds && !kinds.has(record.event.type)) continue
      matches++
      if (bounded || entries.length >= limit) {
        bounded = true
        if (kinds) continue
        matches += end - index - 1
        break
      }
      const stamp = {
        row: index,
        seq: record.seq,
        at: record.at,
        priority: record.priority,
        ...(prior && { prior: true as const }),
      }
      const row: JournalEntry = { ...stamp, event: redactedRow(record) }
      // Measured on the ASSEMBLED row, because the stamp is part of what the caller receives; the
      // event alone under-counts by ~50 bytes a row and a full page then overshoots the budget.
      const bytes = Buffer.byteLength(safeJsonText(row), 'utf8') + (entries.length === 0 ? 0 : 1)
      if (usedBytes + bytes > maxBytes) {
        bounded = true
        // A row that cannot fit ANY budget would stall the cursor forever, so the first row of a
        // page is always emitted — as a marker when it is too big to render.
        if (entries.length > 0) continue
        const marker: JournalEntry = {
          ...stamp,
          event: { type: record.event.type },
          oversize: { type: record.event.type, bytes },
        }
        entries.push(marker)
        usedBytes += Buffer.byteLength(safeJsonText(marker), 'utf8')
        // The marker is only ever the FIRST row of a page, so it never adds a separator.
        continue
      }
      entries.push(row)
      usedBytes += bytes
      // A redaction marker carries no text: the steer stays queued for a read or wake that shows it.
      const shown =
        (row.event as { redactionFailed?: string } | null)?.redactionFailed === undefined
      if (trackOwnRead && !prior && record.event.type === 'lead-message' && shown)
        readSteer(record.seq)
    }
    const last = entries[entries.length - 1]
    const nextRow = last === undefined ? sinceRow : last.row + 1
    if (trackOwnRead) journalReadTo = Math.max(journalReadTo, nextRow)
    return {
      entries,
      nextRow,
      remaining: matches - entries.length,
      truncated: bounded,
      bounds: { sinceRow, limit, maxBytes, usedBytes },
      priorRows,
    }
  }

  // A pending write owns its response's messages until the connection finishes or closes.
  const reserved = new Set<number>()
  function renderLead(record: BusRecord<CoordinationEvent>, namedOnly: boolean) {
    const event = recordValue(redactedRow(record))
    const message = recordValue(event?.message)
    if (typeof message?.text !== 'string') return undefined
    const id = typeof message.messageId === 'string' ? message.messageId : undefined
    if (
      namedOnly &&
      (id === undefined ||
        record.event.type !== 'lead-message' ||
        record.event.message.messageId !== id)
    )
      return undefined
    const body = `[SUPERVISOR] ${message.text}`
    return {
      seq: record.seq,
      id,
      text: id === undefined ? body : supervisorOperationText(id, body),
    }
  }

  function reserveLeadMessages(namedOnly = false) {
    const messages = []
    for (const record of bus.queued(['lead-message'])) {
      if (reserved.has(record.seq)) continue
      const message = renderLead(record, namedOnly)
      if (!message) continue
      messages.push(message)
      reserved.add(record.seq)
    }
    return messages
  }
  /** Lease every waiting lead message for the turn that runs now. */
  function leaseLeadMessages(): ParkedMessage[] {
    return bus.queued(['lead-message']).flatMap(({ seq, event }) => {
      if (event.type !== 'lead-message' || reserved.has(seq)) return []
      reserved.add(seq)
      return [
        {
          message: event.message,
          answer: (receipt: InboxReceipt) => {
            reserved.delete(seq)
            answerSteer(seq, receipt)
          },
          release: () => void reserved.delete(seq),
        },
      ]
    })
  }
  function attachLeadMessages(append: (text: string) => void) {
    const messages = reserveLeadMessages()
    if (!messages.length) return undefined
    for (const message of messages) append(message.text)
    return (written: boolean) => {
      for (const { seq } of messages) {
        reserved.delete(seq)
        if (written) readSteer(seq, 'offered')
      }
    }
  }
  // A sealed manager input exclusively carries these rows until its exact dispatch is known.
  // A later fresh input replaces an abandoned one; its pending rows become eligible again.
  const inputRows = new Map<string, number>()
  function reserveManagerInput(recover: (message: LeadMessage, at: number) => boolean) {
    for (const seq of inputRows.values()) reserved.delete(seq)
    inputRows.clear()
    const messages = reserveLeadMessages(true)
    for (const { id, seq } of messages) inputRows.set(id!, seq)
    const result: Array<{ id: string; text: string }> = []
    const seen = new Set(inputRows.keys())
    for (const record of priorJournal) {
      const event = record.event
      const id = event.type === 'lead-message' ? event.message.messageId : undefined
      if (
        event.type !== 'lead-message' ||
        !id ||
        seen.has(id) ||
        !recover(event.message, record.at)
      )
        continue
      const rendered = renderLead(record, true)
      if (!rendered) continue
      seen.add(id)
      result.push({ id, text: rendered.text })
    }
    return [...result, ...messages.map(({ id, text }) => ({ id: id!, text }))]
  }
  function offerManagerInput(id: string, executionId: string): boolean {
    const seq = inputRows.get(id)
    if (seq === undefined) return false
    inputRows.delete(id)
    reserved.delete(seq)
    readSteer(seq, 'offered', executionId)
    return true
  }
  return {
    readJournal,
    reserveManagerInput,
    offerManagerInput,
    attachLeadMessages,
    leaseLeadMessages,
    priorJournal,
    redactJournalEvent,
    readTo: () => journalReadTo,
  }
}
