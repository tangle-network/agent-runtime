/**
 * Reclaim one SQL run in a fresh process, as a restarted worker does, and replay its blobs while
 * measuring this process's event loop. Prints one JSON line.
 *
 * Usage: `node --import tsx sql-blob-replay-child.ts <database> <runId> <ref>...`
 */

import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { createFencedSqlRunContext } from '../../src/runtime/supervise/sql-run-context'
import { openSqlOffLoop, TEST_LEASE } from './durability/sql-adapter'

const [path, runId, ...refs] = process.argv.slice(2)
if (!path || !runId) throw new Error('usage: sql-blob-replay-child.ts <database> <runId> <ref>...')

let phase = 'acquire'
const turns: { phase: string; ms: number }[] = []
const pauses: { kind: number; ms: number }[] = []
const gc = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    const { kind } = (entry.detail ?? {}) as { kind?: number }
    pauses.push({ kind: kind ?? -1, ms: Math.round(entry.duration) })
  }
})
gc.observe({ entryTypes: ['gc'] })
let last = performance.now()
const ticker = setInterval(() => {
  const now = performance.now()
  if (now - last > 25) turns.push({ phase, ms: Math.round(now - last) })
  last = now
}, 2)
const histogram = monitorEventLoopDelay({ resolution: 1 })
histogram.enable()
// Give the monitor a baseline before even the first synchronous driver call.
await delay(5)

const opening = performance.now()
// SQLite runs on a worker, as in Platform, so the loop measures Runtime's own turns.
const db = openSqlOffLoop(path)
const openMs = performance.now() - opening
// Each SQL call that held the loop past 10 ms, by phase and statement verb: node:sqlite runs
// on the loop, so this names the synchronous driver time inside a slow turn.
const slowSql: { phase: string; sql: string; ms: number }[] = []
const timed =
  <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    const at = performance.now()
    try {
      return await call(...args)
    } finally {
      const ms = Math.round(performance.now() - at)
      if (ms > 10) slowSql.push({ phase, sql: String(args[0]).trim().split(/\s+/, 3).join(' '), ms })
    }
  }
db.adapter.query = timed(db.adapter.query.bind(db.adapter)) as typeof db.adapter.query
db.adapter.exec = timed(db.adapter.exec.bind(db.adapter))
let closeMs = 0
const started = performance.now()
const values: unknown[] = []
try {
  const run = await createFencedSqlRunContext(db.adapter, runId, TEST_LEASE)
  const lease = await run.acquire()
  try {
    // Hold only a summary of each value, as a replayed driver holds only what it uses.
    for (const [index, ref] of refs.entries()) {
      phase = `get ${index}`
      values.push(summary(await lease.context.blobs.get(ref)))
    }
  } finally {
    phase = 'release'
    await lease.release()
  }
} finally {
  phase = 'close'
  const closing = performance.now()
  await db.close()
  closeMs = performance.now() - closing
  phase = 'settle'
}
const wallMs = performance.now() - started
// The monitor records a stall only when its timer next runs, so let it run once.
await delay(20)
histogram.disable()
clearInterval(ticker)
gc.disconnect()
console.log(
  JSON.stringify({
    replayWallMs: Math.round(wallMs),
    loopDelayP99Ms: Number((histogram.percentile(99) / 1e6).toFixed(1)),
    loopDelayMaxMs: Number((histogram.max / 1e6).toFixed(1)),
    gcPauseMaxMs: Math.max(0, ...pauses.map((pause) => pause.ms)),
    slowestGc: pauses.sort((a, b) => b.ms - a.ms).slice(0, 3),
    slowestTurns: turns.sort((a, b) => b.ms - a.ms).slice(0, 6),
    openMs: Math.round(openMs),
    closeMs: Math.round(closeMs),
    slowSql: slowSql.sort((a, b) => b.ms - a.ms).slice(0, 6),
    values,
  }),
)

/** Total file characters of a transcript, or the value itself when it is small. */
function summary(value: unknown) {
  const files = (value as { files?: { content: string }[] } | undefined)?.files
  if (!Array.isArray(files) || files.length === 0) return value
  return { chars: files.reduce((sum, file) => sum + file.content.length, 0) }
}
