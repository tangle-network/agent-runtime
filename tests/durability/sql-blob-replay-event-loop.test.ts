import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { contentAddress } from '../../src/durable/content-address'
import { openSqlRunStore } from '../../src/durable/sql-run-store'
import { createFencedSqlRunContext } from '../../src/runtime/supervise/sql-run-context'
import { openSql, TEST_LEASE } from '../helpers/durability/sql-adapter'
import { runFixtureProcess } from '../helpers/fixture-process'
import { expectWithinCeiling } from '../helpers/timing-ceiling'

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

const child = new URL('../helpers/sql-blob-replay-child.ts', import.meta.url).pathname

interface Replay {
  replayWallMs: number
  loopDelayP99Ms: number
  loopDelayMaxMs: number
  gcPauseMaxMs: number
  values: unknown[]
}

/**
 * Reclaim and replay the run in a fresh process, as the restarted Platform worker did: it
 * acquires the run (load and projection) and reads each settled node's output back through
 * blobs.get, as replaySpawnTree does, while Node's own monitor samples its event loop.
 */
async function replay(path: string, runId: string, refs: readonly string[]) {
  const { exitCode, stdout, stderr } = await runFixtureProcess({
    args: ['--import', 'tsx', child, path, runId, ...refs],
    cwd: process.cwd(),
  })
  if (exitCode !== 0) throw new Error(`replay child exited ${exitCode}: ${stderr}`)
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as Replay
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
    const measured = await replay(path, 'replay', refs)
    const { values, ...numbers } = measured
    console.log(
      JSON.stringify({
        case: 'sql-blob-replay',
        blobs: BLOBS,
        mib: MIB,
        largestStatementBytes: statementBytes,
        largestRecordChars: recordChars,
        ...numbers,
      }),
    )
    expect(values).toEqual(refs.map(() => ({ chars: MIB * 1024 * 1024 })))
    expect(statementBytes).toBeLessThanOrEqual(STATEMENT_LIMIT_BYTES)
    expectWithinCeiling('sql-blob-replay loop delay p99', measured.loopDelayP99Ms, P99_LIMIT_MS)
    expectWithinCeiling('sql-blob-replay loop delay max', measured.loopDelayMaxMs, MAX_LIMIT_MS)
  }, 900_000)

  it('writes a large blob through a synchronous driver without one long turn', async () => {
    // A synchronous driver answers inside the awaited call, so only the writer's own slices
    // yield. Each chunk INSERT here also holds the thread for 3 ms, as a slow disk would.
    const db = openSql(await databasePath(), (when, sql) => {
      if (when !== 'after' || !sql.includes('INSERT INTO agent_run_blobs')) return
      const until = performance.now() + 3
      let spins = 0
      while (performance.now() < until) spins++
      return spins > 0 ? undefined : undefined
    })
    try {
      const value = transcript(0, MIB)
      const ref = contentAddress(value)
      const run = await createFencedSqlRunContext(db.adapter, 'write', TEST_LEASE)
      const lease = await run.acquire()
      const histogram = monitorEventLoopDelay({ resolution: 1 })
      try {
        histogram.enable()
        await lease.context.blobs.put(ref, value)
        // The monitor records a stall only when its timer next runs, so let it run once.
        await delay(20)
      } finally {
        histogram.disable()
        await lease.release()
      }
      const maxMs = histogram.max / 1e6
      console.log(JSON.stringify({ case: 'sql-blob-write', mib: MIB, loopDelayMaxMs: maxMs }))
      expectWithinCeiling('sql-blob-write loop delay max', maxMs, MAX_LIMIT_MS)
    } finally {
      db.database.close()
    }
  }, 300_000)

  it('reclaims an old run without transferring all inline transcripts together', async () => {
    const path = await databasePath()
    const db = openSql(path)
    const runId = 'old-history'
    const refs: string[] = []
    try {
      const writer = await (await openSqlRunStore(db.adapter, runId, TEST_LEASE)).acquire()
      try {
        for (let index = 0; index < 3; index++) {
          const value = transcript(index, 1)
          const ref = contentAddress(value)
          refs.push(ref)
          await writer.append({ kind: 'blobs', ref, value })
        }
      } finally {
        await writer.release()
      }
      // A lost head race can leave a large record at the same revision. Never transfer it.
      db.database
        .prepare(
          'INSERT INTO agent_run_records SELECT run_id, ?, parent, revision, payload FROM agent_run_records WHERE revision = 1',
        )
        .run('orphan')
    } finally {
      db.database.close()
    }
    const reader = openSql(path)
    try {
      const transfers: number[] = []
      const query = reader.adapter.query.bind(reader.adapter)
      reader.adapter.query = async <Row>(sql: string, params?: readonly unknown[]) => {
        const rows = await query<Row>(sql, params)
        const large = rows.filter((row) =>
          Object.values(row as Record<string, unknown>).some(
            (field) => typeof field === 'string' && field.length > 1024 * 1024,
          ),
        )
        if (large.length) transfers.push(large.length)
        return rows
      }
      const run = await createFencedSqlRunContext(reader.adapter, runId, TEST_LEASE)
      const lease = await run.acquire()
      try {
        for (const [index, ref] of refs.entries()) {
          expect(await lease.context.blobs.get(ref)).toEqual(transcript(index, 1))
        }
        expect(transfers).toEqual([1, 1, 1])
      } finally {
        await lease.release()
      }
    } finally {
      reader.database.close()
    }
  })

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
    const measured = await replay(path, 'legacy', refs)
    const { values, ...numbers } = measured
    console.log(JSON.stringify({ case: 'sql-blob-legacy-inline', mib: MIB, ...numbers }))
    expect(values).toEqual([{ chars: MIB * 1024 * 1024 }, small])
    expectWithinCeiling(
      'sql-blob-legacy-inline loop delay p99',
      measured.loopDelayP99Ms,
      P99_LIMIT_MS,
    )
    expectWithinCeiling(
      'sql-blob-legacy-inline loop delay max',
      measured.loopDelayMaxMs,
      MAX_LIMIT_MS,
    )
    // The deferred value is the exact value written, through a lease and through a snapshot.
    const reader = openSql(path)
    try {
      const run = await createFencedSqlRunContext(reader.adapter, 'legacy', TEST_LEASE)
      const lease = await run.acquire()
      try {
        expect(await lease.context.blobs.get(refs[0]!)).toEqual(large)
      } finally {
        await lease.release()
      }
      const snapshot = await run.readSnapshot!()
      expect(await snapshot.blobs.get(refs[1]!)).toEqual(small)
    } finally {
      reader.database.close()
    }
  }, 300_000)

  // A bounded turn must not cost throughput: a legacy record read in pieces that each rescan the
  // value from its start replayed 16 MiB in 9.9 s, against 0.65 s for one read (15 Dec). Replay
  // grows about linearly with the record, so 16 MiB may take at most twice 4 times the 4 MiB
  // wall. A 1 MiB base is mostly fixed cost and let the quadratic read pass (321 ms, 9.1 s).
  it('replays a legacy inline record in time linear in its size', async () => {
    const wall = async (mib: number) => {
      const path = await databasePath()
      const db = openSql(path)
      const value = transcript(0, mib)
      const ref = contentAddress(value)
      try {
        const writer = await (await openSqlRunStore(db.adapter, 'legacy', TEST_LEASE)).acquire()
        try {
          await writer.append({ kind: 'blobs', ref, value })
        } finally {
          await writer.release()
        }
      } finally {
        db.database.close()
      }
      const measured = await replay(path, 'legacy', [ref])
      expect(measured.values).toEqual([{ chars: mib * 1024 * 1024 }])
      return measured.replayWallMs
    }
    const small = await wall(4)
    const large = await wall(16)
    console.log(JSON.stringify({ case: 'sql-blob-legacy-linear', wallMs: { 4: small, 16: large } }))
    expectWithinCeiling(
      'sql-blob-legacy-linear 16 MiB replay wall',
      large,
      2 * 4 * Math.max(small, 1),
      {
        inclusive: true,
      },
    )
  }, 300_000)
})
