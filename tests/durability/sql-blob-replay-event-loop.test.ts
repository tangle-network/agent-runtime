import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import { openSqlRunStore } from '../../src/durable/sql-run-store'
import { createFencedSqlRunContext } from '../../src/runtime/supervise/sql-run-context'
import { openSql, TEST_LEASE } from '../helpers/durability/sql-adapter'

/*
 * ops-board #11545: a Platform worker reclaimed a graph run whose history held whole harness
 * transcripts inline, one run record each. Load and replay parsed and hashed each 15-30 MB record
 * in one synchronous turn, /health went unanswered for 22 s, and the watchdog restarted the API
 * eight times. Sized from that incident: ~30 transcripts of 16 MiB raw, about 1 GB of heap.
 */
const BLOBS = Number(process.env.SQL_BLOB_REPLAY_BLOBS ?? 30)
const MIB = Number(process.env.SQL_BLOB_REPLAY_MIB ?? 16)
/** No load, projection or replay step may hold the loop past these, at any record size. */
const P99_LIMIT_MS = 50
const MAX_LIMIT_MS = 200
/** One bound statement's text: 128 Ki UTF-16 code units at most 3 UTF-8 bytes each. */
const STATEMENT_LIMIT_BYTES = 384 * 1024

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
async function databasePath() {
  const dir = await mkdtemp(join(tmpdir(), 'sql-blob-replay-'))
  directories.push(dir)
  return join(dir, 'runs.sqlite')
}

/** A harness transcript: JSONL session files carried as escaped strings, plus a structured tail. */
function transcript(index: number, mib: number) {
  const line = JSON.stringify({
    type: 'assistant',
    index,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: `Step ${index}: the "result" was\n\tchecked ✓ `.repeat(24) }],
    },
    usage: { input_tokens: 1200 + index, output_tokens: 340 },
  })
  const files: { path: string; bytes: number; content: string }[] = []
  for (let remaining = mib * 1024 * 1024, file = 0; remaining > 0; file++) {
    const bytes = Math.min(4 * 1024 * 1024, remaining)
    const content = `${line}\n`.repeat(Math.ceil(bytes / (line.length + 1))).slice(0, bytes)
    files.push({ path: `session-${index}-${file}.jsonl`, bytes: content.length, content })
    remaining -= bytes
  }
  const events = Array.from({ length: 4000 }, (_, seq) => ({
    seq,
    kind: seq % 3 ? 'tool' : 'text',
    at: 1_765_000_000_000 + seq,
    fields: { ok: seq % 7 !== 0, tags: ['a', 'b', String(index)], cost: seq / 1000 },
  }))
  return { schemaVersion: 1, harness: 'claude-code', files, events, skipped: [] }
}

/** Names the step running now, so the slowest turns can be attributed. */
let phase = 'idle'

/** The event-loop delay the work causes, read with Node's own monitor at 1 ms resolution,
 * with the longest turns by step and the garbage-collection pauses inside the window. */
async function measured<T>(work: () => Promise<T>) {
  const histogram = monitorEventLoopDelay({ resolution: 1 })
  const turns: { phase: string; ms: number }[] = []
  const pauses: number[] = []
  const gc = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) pauses.push(entry.duration)
  })
  gc.observe({ entryTypes: ['gc'] })
  let last = performance.now()
  const ticker = setInterval(() => {
    const now = performance.now()
    if (now - last > 25) turns.push({ phase, ms: Math.round(now - last) })
    last = now
  }, 2)
  histogram.enable()
  const started = performance.now()
  try {
    const result = await work()
    return {
      result,
      wallMs: performance.now() - started,
      p99Ms: histogram.percentile(99) / 1e6,
      maxMs: histogram.max / 1e6,
      slowestTurns: turns.sort((a, b) => b.ms - a.ms).slice(0, 6),
      gcPauseMaxMs: Math.round(Math.max(0, ...pauses)),
    }
  } finally {
    histogram.disable()
    clearInterval(ticker)
    gc.disconnect()
    phase = 'idle'
  }
}

/** A replay reads each settled node's output back, as replaySpawnTree does through blobs.get. */
async function replay(path: string, runId: string, refs: readonly string[], sizes: number[]) {
  const db = openSql(path)
  try {
    return await measured(async () => {
      phase = 'acquire'
      const run = await createFencedSqlRunContext(db.adapter, runId, TEST_LEASE)
      const lease = await run.acquire()
      try {
        for (const [index, ref] of refs.entries()) {
          phase = `get ${index}`
          const value = (await lease.context.blobs.get(ref)) as ReturnType<typeof transcript>
          sizes.push(value.files.reduce((sum, file) => sum + file.content.length, 0))
        }
      } finally {
        await lease.release()
      }
    })
  } finally {
    db.database.close()
  }
}

describe('SQL run blob replay keeps the event loop responsive', () => {
  it(`replays ${BLOBS} transcripts of ${MIB} MiB with bounded turns and bounded statements`, async () => {
    const path = await databasePath()
    let statementBytes = 0
    let recordChars = 0
    const writer = openSql(path, (when, sql, params) => {
      if (when !== 'before' || !sql.trimStart().startsWith('INSERT')) return
      const bytes = params.reduce<number>(
        (sum, param) => sum + (typeof param === 'string' ? Buffer.byteLength(param) : 8),
        0,
      )
      statementBytes = Math.max(statementBytes, bytes)
      if (sql.includes('_records')) recordChars = Math.max(recordChars, String(params[4]).length)
    })
    const refs: string[] = []
    try {
      const run = await createFencedSqlRunContext(writer.adapter, 'replay', TEST_LEASE)
      const lease = await run.acquire()
      try {
        for (let index = 0; index < BLOBS; index++) {
          const value = transcript(index, MIB)
          const ref = contentAddress(value)
          await lease.context.blobs.put(ref, value)
          refs.push(ref)
        }
      } finally {
        await lease.release()
      }
    } finally {
      writer.database.close()
    }
    const sizes: number[] = []
    const { wallMs, p99Ms, maxMs, slowestTurns, gcPauseMaxMs } = await replay(
      path,
      'replay',
      refs,
      sizes,
    )
    console.log(
      JSON.stringify({
        case: 'sql-blob-replay',
        blobs: BLOBS,
        mib: MIB,
        replayWallMs: Math.round(wallMs),
        loopDelayP99Ms: Number(p99Ms.toFixed(1)),
        loopDelayMaxMs: Number(maxMs.toFixed(1)),
        largestStatementBytes: statementBytes,
        largestRecordChars: recordChars,
        gcPauseMaxMs,
        slowestTurns,
      }),
    )
    expect(sizes).toEqual(refs.map(() => MIB * 1024 * 1024))
    expect(statementBytes).toBeLessThanOrEqual(STATEMENT_LIMIT_BYTES)
    expect(p99Ms).toBeLessThan(P99_LIMIT_MS)
    expect(maxMs).toBeLessThan(MAX_LIMIT_MS)
  }, 900_000)

  it('loads and replays inline blob rows written before out-of-line storage', async () => {
    const path = await databasePath()
    const db = openSql(path)
    const large = transcript(1, MIB)
    const small = { files: [], note: 'small inline blob' }
    const refs = [contentAddress(large), contentAddress(small)]
    try {
      // The record shape every earlier Runtime wrote: the whole value inline.
      const writer = await (await openSqlRunStore(db.adapter, 'legacy', TEST_LEASE)).acquire()
      try {
        await writer.append({ kind: 'blobs', ref: refs[0], value: large })
        await writer.append({ kind: 'blobs', ref: refs[1], value: small })
      } finally {
        await writer.release()
      }
    } finally {
      db.database.close()
    }
    const reader = openSql(path)
    try {
      const { wallMs, p99Ms, maxMs, result } = await measured(async () => {
        const run = await createFencedSqlRunContext(reader.adapter, 'legacy', TEST_LEASE)
        const lease = await run.acquire()
        try {
          return [await lease.context.blobs.get(refs[0]!), await lease.context.blobs.get(refs[1]!)]
        } finally {
          await lease.release()
        }
      })
      console.log(
        JSON.stringify({
          case: 'sql-blob-legacy-inline',
          mib: MIB,
          replayWallMs: Math.round(wallMs),
          loopDelayP99Ms: Number(p99Ms.toFixed(1)),
          loopDelayMaxMs: Number(maxMs.toFixed(1)),
        }),
      )
      expect(result[0]).toEqual(large)
      expect(result[1]).toEqual(small)
      const inspection = await createFencedSqlRunContext(reader.adapter, 'legacy', TEST_LEASE)
      const snapshot = await inspection.readSnapshot!()
      expect(await snapshot.blobs.get(refs[1]!)).toEqual(small)
      expect(p99Ms).toBeLessThan(P99_LIMIT_MS)
      expect(maxMs).toBeLessThan(MAX_LIMIT_MS)
    } finally {
      reader.database.close()
    }
  }, 300_000)
})
