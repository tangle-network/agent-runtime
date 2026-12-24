import { randomUUID } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { defaultRedactor } from '../../redact'
import { createRootStreamSink, nodeStreamFile, type RootStreamSink } from './root-stream'
import type { ExecutorProgressEvent } from './types'

/** Live observation is bounded and process-local. A reconnect explicitly reports expired history. */
export interface WorkerEventCursor {
  readonly epoch: string
  readonly next: number
}

export interface WorkerEventEntry {
  readonly sequence: number
  readonly at: number
  readonly event: unknown
  readonly omitted?: 'event-too-large' | 'event-not-serializable'
}

export type WorkerEventPage =
  | { readonly status: 'unavailable'; readonly reason: 'unknown-worker' | 'not-captured' }
  | {
      readonly status: 'available'
      readonly entries: readonly WorkerEventEntry[]
      readonly cursor: WorkerEventCursor
      readonly reset: boolean
      readonly historyExpired: boolean
      readonly remaining: number
    }

interface KeptEntry {
  readonly entry: WorkerEventEntry
  readonly bytes: number
}

const MAX_EVENTS = 256
const MAX_BYTES = 262_144

/** Where a worker's redacted output is also kept: its node stream in the durable run directory. */
export interface WorkerEventStream {
  readonly runDir: string
  readonly nodeId: string
  readonly now: () => number
}

/** One worker's already-redacted live output. Accounting stays on Scope's existing usage channel. */
export class WorkerEvents {
  readonly #epoch = randomUUID()
  #live: KeptEntry[] = []
  /** The entries of a worker that has settled. It may still be read, and a play of months has thousands. */
  #settled: Buffer | undefined
  #next = 0
  #capturing = false
  readonly #stream: WorkerEventStream | undefined
  #sink: RootStreamSink | undefined
  #writes: Promise<void> = Promise.resolve()
  #failure: unknown

  constructor(
    stream?: WorkerEventStream,
    private readonly observeProgress?: (event: ExecutorProgressEvent, at: number) => void,
  ) {
    this.#stream = stream
  }

  /** `recovers` when the worker's turn was already running, and its provider sends it from its start. */
  async start(recovers: boolean): Promise<void> {
    this.#capturing = true
    const stream = this.#stream
    if (stream === undefined) return
    this.#sink = createRootStreamSink(stream.runDir, stream.now, nodeStreamFile(stream.nodeId), {
      continueAttempts: true,
    })
    await this.#sink.beginAttempt({ recovers })
  }
  #bytes = 0

  get #entries(): KeptEntry[] {
    return this.#settled === undefined
      ? this.#live
      : (JSON.parse(inflateRawSync(this.#settled).toString()) as KeptEntry[])
  }

  append(event: ExecutorProgressEvent, at: number): void {
    if (this.#settled !== undefined) {
      this.#live = this.#entries
      this.#settled = undefined
    }
    const redacted = defaultRedactor(event)
    this.observeProgress?.(redacted as ExecutorProgressEvent, at)
    this.#record(redacted as ExecutorProgressEvent)
    let entry: WorkerEventEntry = { sequence: this.#next++, at, event: redacted }
    let bytes: number
    try {
      bytes = Buffer.byteLength(JSON.stringify(entry))
    } catch {
      entry = { sequence: entry.sequence, at, event: null, omitted: 'event-not-serializable' }
      bytes = Buffer.byteLength(JSON.stringify(entry))
    }
    if (bytes > MAX_BYTES) {
      entry = { sequence: entry.sequence, at, event: null, omitted: 'event-too-large' }
      bytes = Buffer.byteLength(JSON.stringify(entry))
    }
    this.#live.push({ entry, bytes })
    this.#bytes += bytes
    while (this.#live.length > MAX_EVENTS || this.#bytes > MAX_BYTES) {
      this.#bytes -= this.#live.shift()!.bytes
    }
  }

  #record(event: ExecutorProgressEvent): void {
    const sink = this.#sink
    if (sink === undefined) return
    this.#chain(() => sink.append(event))
  }

  #chain(write: () => void | Promise<void>): void {
    this.#writes = this.#writes.then(write).catch((error: unknown) => {
      this.#failure ??= error
    })
  }

  /** Make this attempt's node stream durable and close it; throws the first write failure. */
  async settle(): Promise<void> {
    await this.#writes
    const sink = this.#sink
    this.#sink = undefined
    this.#settled ??= deflateRawSync(JSON.stringify(this.#live))
    this.#live = []
    if (sink !== undefined) await sink.close()
    if (this.#failure !== undefined) throw this.#failure
  }

  read(cursor?: WorkerEventCursor): WorkerEventPage {
    if (!this.#capturing) return { status: 'unavailable', reason: 'not-captured' }
    if (cursor && (!Number.isSafeInteger(cursor.next) || cursor.next < 0)) {
      throw new Error('worker event cursor must name a non-negative safe integer')
    }
    const reset = cursor !== undefined && cursor.epoch !== this.#epoch
    const entries = this.#entries
    const first = entries[0]?.entry.sequence ?? this.#next
    const start = reset ? first : (cursor?.next ?? first)
    if (!reset && start > this.#next) throw new Error('worker event cursor is ahead of this stream')
    return {
      status: 'available',
      entries: entries
        .filter(({ entry }) => entry.sequence >= start)
        .map(({ entry }) => structuredClone(entry)),
      cursor: { epoch: this.#epoch, next: this.#next },
      reset,
      historyExpired: start < first || (cursor === undefined && first > 0),
      remaining: 0,
    }
  }
}
