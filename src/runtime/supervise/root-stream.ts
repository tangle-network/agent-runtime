/**
 * The root manager's own provider stream, retained where Runtime owns it.
 *
 * Measured motive (agent-runtime#1233): a child's full event stream is retained in the blob its
 * `settled` record names as `outRef`, but the root's reached nobody: `driveHarnessFromBackend`
 * discarded every root `progress` event, and a `winner` run's `result.outRef` is the selected
 * child's. A root that died at its join barrier (fourier-e, 63 children) left a 607-byte
 * `failure.json` and nothing it thought.
 *
 * `<runDir>/root-stream.jsonl` is the record: one JSONL line per `ExecutorProgressEvent`, written
 * AS IT ARRIVES, so a root whose process is killed mid-turn keeps every line already written. The
 * file itself is the evidence; the receipt (`ref`, the content address of the file's bytes, and
 * `events`, its committed line count) is what `result.json` and `failure.json` carry. The winner's
 * `outRef` keeps its meaning; this is a separate reference.
 *
 * Durability boundary: after a quiet second an append reaches an `O_APPEND` descriptor when the
 * event-loop turn ends; under load, lines group into one fenced `writeSync` per second. A fence
 * fsyncs a lock-owner file: 10-20 ms on SSD, 150 ms to 1.8 s on a busy SMR drive, where a fence per
 * line drained 2.5 events/s and one per turn (one upstream page, ~24 lines) ~20/s while the model
 * streamed ~210 (us-legal-exploits-20261103a and b). The file is fsynced at each drive-attempt
 * boundary and at close. A process kill loses at most the last second; a kernel crash or power loss
 * can drop lines since the last fsync, and the reader's torn-tail rule keeps the file readable.
 *
 * The bridge wire carries text and tool calls only (cli-bridge decodes `delta.content` and
 * `delta.tool_calls`), so a bridge-placed root's stream has no reasoning; reasoning arrives only on
 * the provider path, which projects `message.part.updated` reasoning parts to `reasoning_delta`.
 */

import { createHash } from 'node:crypto'
import { closeSync, constants as fsConstants, fsyncSync, openSync, writeSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { runFencedAsync } from '../../durable/durable-writer'
import { isNoEntError, prepareJsonlAppend, readCommittedJsonLines } from '../../durable/jsonl-file'
import { captureRunWriteContext, fenceRunWrite } from '../../durable/run-fence'
import { errorMessage } from '../util'
import { assertNoSymlinkDescendant } from './durable-file'
import { safeWorkerFile } from './run-layout'
import type { ExecutorProgressEvent, RootStreamReceipt } from './types'

export type { RootStreamReceipt } from './types'

/** The root stream: one JSONL line per progress event the root's executor observed. */
export const ROOT_STREAM_FILE = 'root-stream.jsonl'

/** Each other node's stream, in the same record shape, keyed by its node id. A name the filename
 *  rules changed carries a digest of the id, so `a:b` and `a_b` never share a file. */
export function nodeStreamFile(nodeId: string): string {
  const safe = safeWorkerFile(nodeId)
  const name =
    safe === nodeId
      ? safe
      : `${safe}.${createHash('sha256').update(nodeId).digest('hex').slice(0, 12)}`
  return `streams/${name}.jsonl`
}

/** One line of `root-stream.jsonl`. */
export type RootStreamRecord = {
  /** 1-based position in the file, continuing across drive attempts and across processes. */
  readonly seq: number
  /** ISO instant the line was appended, from the run's own clock. */
  readonly at: string
  /** The 1-based drive attempt of the root that produced it: a driver retry or re-prompt
   *  re-enters the harness and continues the same file with the next attempt number. */
  readonly attempt: number
} & (
  | { readonly event: ExecutorProgressEvent }
  | {
      /** The event could not be written as JSON; its kind and the reason stand in so the gap
       *  is recorded in the file itself instead of silently narrowing the stream. */
      readonly dropped: { readonly kind: ExecutorProgressEvent['kind']; readonly reason: string }
    }
)

/** The append-only writer one root drive holds. */
export interface RootStreamSink {
  /** Mark the next drive attempt; opens the file on the first call. An attempt that `recovers` a turn
   *  still running at its provider is sent that turn from its start. */
  beginAttempt(options?: { readonly recovers?: boolean }): Promise<void>
  /** Append one event; its line reaches the kernel within one turn, or a second under load. A tool call
   *  or result the file already holds is left out of an attempt that recovers its turn. */
  append(event: ExecutorProgressEvent): void
  /** Fsync, close the writer, and return the receipt, or `undefined` when no attempt ever began. */
  close(): Promise<RootStreamReceipt | undefined>
}

/** Most characters one write carries, unless a single line is longer. A replayed turn arrives faster
 *  than the disk takes it, so what waits can be longer than any one string. */
const WRITE_CHARS = 8 * 1024 * 1024

/** Create the writer for `<runDir>/root-stream.jsonl`, or for another `file` in the run directory.
 *  Nothing touches disk until the first `beginAttempt`, so a run whose root never drives leaves no
 *  file and no receipt. The root numbers attempts per process; a node stream, whose writer closes
 *  after every execution attempt, sets `continueAttempts` so a later attempt never reuses a number. */
export function createRootStreamSink(
  runDir: string,
  now: () => number,
  file = ROOT_STREAM_FILE,
  options: { readonly continueAttempts?: boolean } = {},
): RootStreamSink {
  const withClaim = captureRunWriteContext()
  const dir = resolve(runDir)
  const path = resolve(dir, file)
  let fd: number | undefined
  let attempt = 0
  let seq = 0
  let closed = false
  // Encoded only when written: until then a waiting event costs no copy of its text.
  type Waiting = Pick<RootStreamRecord, 'seq' | 'at' | 'attempt'> & { event: ExecutorProgressEvent }
  let pending: Waiting[] = []
  let failure: unknown
  let flushedAt = 0
  // Group commit: at most one fenced write per second and never two in flight, so lines that
  // arrive while the disk is slow join the next write; a lost claim or failed write is thrown to
  // the next caller.
  let writes: Promise<void> = Promise.resolve()
  let writing = false
  // The tool calls and results this file holds, and those a recovered turn may still send again. On
  // one run, one restart wrote 316 MB of results a second time, half of the file.
  const recorded = new Set<string>()
  let resent = new Set<string>()
  const flush = (): void =>
    withClaim(() => {
      const writer = fd
      if (writing || pending.length === 0 || writer === undefined) return
      const lines: string[] = []
      for (let chars = 0; lines.length < pending.length && chars < WRITE_CHARS; ) {
        const line = encodeLine(pending[lines.length]!)
        lines.push(line)
        chars += line.length
      }
      pending = pending.slice(lines.length)
      flushedAt = Date.now()
      writing = true
      writes = runFencedAsync('writeStreamLines', writeStreamLinesFenced, writer, lines.join('\n'))
        .catch((error: unknown) => {
          failure ??= error
        })
        .finally(() => {
          writing = false
          if (pending.length > 0 && !closed) setImmediate(flush)
        })
    })
  // Write every pending line, waiting out a write already in flight.
  const drain = async (): Promise<void> => {
    flush()
    while (writing) {
      await writes
      flush()
    }
  }

  const openOnce = async (): Promise<void> => {
    if (fd !== undefined) return
    await mkdir(dirname(path), { recursive: true })
    assertNoSymlinkDescendant(dir, path, 'root stream')
    // A resumed run continues the same file. Recovery scans the tail once, so a torn line from a
    // process that died mid-write is truncated rather than followed by a record it would corrupt.
    const needsSeparator = await prepareJsonlAppend(path)
    seq = 0
    let priorAttempts = 0
    for await (const record of readCommittedJsonLines<RootStreamRecord>(path, {
      allowMissing: true,
    })) {
      seq += 1
      priorAttempts = Math.max(priorAttempts, record.attempt)
      const tool = 'event' in record ? toolEventKey(record.event) : undefined
      if (tool !== undefined) recorded.add(tool)
    }
    // Text from different attempts never merges when their numbers stay distinct.
    if (options.continueAttempts === true) attempt += priorAttempts
    fd = await runFencedAsync('openStreamFile', openStreamFileFenced, path, needsSeparator)
  }

  return {
    async beginAttempt({ recovers = false } = {}) {
      return withClaim(async () => {
        if (closed) throw new Error('root stream: beginAttempt after close')
        attempt += 1
        // A retry re-enters the harness after the previous attempt's lines; make them durable
        // before the next attempt appends after them.
        const writer = fd
        await drain()
        if (failure !== undefined) throw failure
        if (writer !== undefined)
          await runFencedAsync('syncStreamFile', syncStreamFileFenced, writer)
        await openOnce()
        // A new turn may repeat a call of an earlier one word for word, id included.
        if (!recovers) recorded.clear()
        resent = new Set(recovers ? recorded : [])
      })
    },
    append(event) {
      if (closed) throw new Error('root stream: append after close')
      if (fd === undefined) throw new Error('root stream: append before beginAttempt')
      if (failure !== undefined) throw failure
      const tool = toolEventKey(event)
      if (tool !== undefined) {
        if (resent.delete(tool)) return
        recorded.add(tool)
      }
      seq += 1
      pending.push({ seq, at: new Date(now()).toISOString(), attempt, event })
      if (pending.length > 1) return
      const wait = flushedAt + 1_000 - Date.now()
      if (wait > 0) setTimeout(flush, wait).unref()
      else setImmediate(flush)
    },
    async close() {
      return withClaim(async () => {
        if (closed) throw new Error('root stream: closed twice')
        closed = true
        const writer = fd
        if (writer === undefined) return undefined
        try {
          await drain()
          if (failure !== undefined) throw failure
          await runFencedAsync('syncStreamFile', syncStreamFileFenced, writer)
        } finally {
          fd = undefined
          // A descriptor belongs to the thread that opened it: the writer closes what it opened.
          await runFencedAsync('closeStreamFile', closeStreamFile, writer)
        }
        return readRootStreamReceipt(dir, file)
      })
    },
  }
}

/** Names one tool call or result by its whole content. An event with no call id has no such name: two
 *  calls can look the same. */
function toolEventKey(event: ExecutorProgressEvent): string | undefined {
  if (event.kind !== 'tool_call' && event.kind !== 'tool_result') return undefined
  if (event.toolCallId === undefined) return undefined
  try {
    return createHash('sha256').update(JSON.stringify(event)).digest('base64')
  } catch {
    return undefined
  }
}

/** A progress payload is JSON the wire already parsed, so the catch is a guard, not a path: a value
 *  JSON cannot encode (a BigInt, a cycle, a hostile `toJSON`) is recorded as a dropped line so the
 *  turn continues and the file still says something was lost. */
function encodeLine({
  event,
  ...position
}: Omit<RootStreamRecord, 'event'> & { event: ExecutorProgressEvent }): string {
  try {
    return JSON.stringify({ ...position, event })
  } catch (error) {
    const dropped = { kind: event.kind, reason: errorMessage(error) }
    return JSON.stringify({ ...position, dropped })
  }
}

/** Open a stream file for append under the fence, separating it from a torn tail. @internal */
export function openStreamFileFenced(path: string, needsSeparator: boolean): number {
  return fenceRunWrite(() => {
    const writer = openSync(
      path,
      fsConstants.O_APPEND |
        fsConstants.O_CREAT |
        fsConstants.O_WRONLY |
        (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0),
      0o600,
    )
    try {
      if (needsSeparator) writeLine(writer, '')
      return writer
    } catch (error) {
      closeSync(writer)
      throw error
    }
  })
}

/** Write grouped stream lines to an open descriptor under the fence. @internal */
export function writeStreamLinesFenced(fd: number, lines: string): void {
  fenceRunWrite(() => writeLine(fd, lines))
}

/** Close a stream descriptor on the thread that opened it. @internal */
export function closeStreamFile(fd: number): void {
  closeSync(fd)
}

/** Fsync an open stream descriptor under the fence. @internal */
export function syncStreamFileFenced(fd: number): void {
  fenceRunWrite(() => fsyncSync(fd))
}

/** `writeSync` may legally make a short write; loop until the whole line and its newline land. */
function writeLine(fd: number, line: string): void {
  const bytes = Buffer.from(`${line}\n`, 'utf8')
  let offset = 0
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset)
    if (written <= 0) throw new Error(`root stream: append made no progress at byte ${offset}`)
    offset += written
  }
}

/** A `task` tool result names the session the harness itself spawned (`<task id="ses_...">` or
 *  `task_id: ses_...`), the same text `shared-box-worker` reads from a live part. #1264: the id
 *  reached no record, so a subagent the harness completed stayed invisible to settle and
 *  coverage alike. */
const TASK_SESSION_ID = /(?:<task id="|task_id: )(ses_[A-Za-z0-9]+)/gu

function subagentSessionIdsIn(event: ExecutorProgressEvent): readonly string[] {
  if (event.kind !== 'tool_result' || event.toolName !== 'task') return []
  const ids: string[] = []
  for (const text of [event.result, event.error?.message]) {
    if (typeof text !== 'string') continue
    for (const match of text.matchAll(TASK_SESSION_ID)) ids.push(match[1]!)
  }
  return ids
}

/**
 * The receipt for the root stream a run directory holds, recomputed from the file's bytes, or
 * `undefined` when the directory holds none. This is what a run that never settled — a root that
 * died mid-turn — gets on its failure record, and it equals what `close()` returned for a run
 * that did.
 */
export async function readRootStreamReceipt(
  runDir: string,
  file = ROOT_STREAM_FILE,
): Promise<RootStreamReceipt | undefined> {
  const path = resolve(runDir, file)
  const hash = createHash('sha256')
  let events = 0
  const subagentSessionIds = new Set<string>()
  try {
    for await (const record of readCommittedJsonLines<RootStreamRecord>(path, {
      onBytes: (bytes) => void hash.update(bytes),
    })) {
      events += 1
      if ('event' in record)
        for (const id of subagentSessionIdsIn(record.event)) subagentSessionIds.add(id)
    }
  } catch (error) {
    if (isNoEntError(error)) return undefined
    throw error
  }
  return Object.freeze({
    ref: `sha256:${hash.digest('hex')}`,
    events,
    ...(subagentSessionIds.size > 0 ? { subagentSessionIds: [...subagentSessionIds] } : {}),
  })
}

/** Every committed line of the root stream, in order, or `undefined` when there is no file. A
 *  torn final line from a process that died mid-write is not a record and is left out. */
export async function readRootStream(
  runDir: string,
  options: { readonly nodeId?: string } = {},
): Promise<RootStreamRecord[] | undefined> {
  if (options.nodeId !== undefined && options.nodeId.trim().length === 0)
    throw new TypeError('node stream: nodeId must be non-empty')
  const dir = resolve(runDir)
  const path = resolve(
    dir,
    options.nodeId === undefined ? ROOT_STREAM_FILE : nodeStreamFile(options.nodeId),
  )
  assertNoSymlinkDescendant(dir, path, 'node stream')
  const records: RootStreamRecord[] = []
  try {
    for await (const record of readCommittedJsonLines<RootStreamRecord>(path)) records.push(record)
  } catch (error) {
    if (isNoEntError(error)) return undefined
    throw error
  }
  return records
}
