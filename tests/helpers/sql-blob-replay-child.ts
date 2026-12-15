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
// A slow turn splits into GC (overlapping pauses), this thread's own CPU, and the rest: time the
// thread was runnable but not scheduled, which is host CPU pressure, not Runtime work.
const turns: { phase: string; at: number; ms: number; cpuMs: number; gcMs?: number }[] = []
const pauses: { kind: number; at: number; ms: number }[] = []
const threadCpu = () => {
  const usage =
    (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage?.() ?? process.cpuUsage()
  return (usage.user + usage.system) / 1000
}
const gc = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    const { kind } = (entry.detail ?? {}) as { kind?: number }
    pauses.push({ kind: kind ?? -1, at: entry.startTime, ms: entry.duration })
  }
})
gc.observe({ entryTypes: ['gc'] })
let last = performance.now()
let lastCpu = threadCpu()
const ticker = setInterval(() => {
  const now = performance.now()
  const cpu = threadCpu()
  if (now - last > 25) turns.push({ phase, at: last, ms: now - last, cpuMs: cpu - lastCpu })
  last = now
  lastCpu = cpu
}, 2)
const histogram = monitorEventLoopDelay({ resolution: 1 })
histogram.enable()
// Give the monitor a baseline before even the first synchronous driver call.
await delay(5)

const opening = performance.now()
// SQLite runs on a worker, as in Platform, so the loop measures Runtime's own turns.
const db = openSqlOffLoop(path)
const openMs = performance.now() - opening
// Each SQL round trip past 10 ms, by phase and statement verb, to name a slow driver call.
const slowSql: { phase: string; sql: string; ms: number }[] = []
const timed =
  <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
  async (...args: A): Promise<R> => {
    const at = performance.now()
    try {
      return await call(...args)
    } finally {
      const ms = Math.round(performance.now() - at)
      if (ms > 10)
        slowSql.push({ phase, sql: String(args[0]).trim().split(/\s+/, 3).join(' '), ms })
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
for (const turn of turns) {
  turn.gcMs = pauses.reduce(
    (sum, p) =>
      sum + Math.max(0, Math.min(p.at + p.ms, turn.at + turn.ms) - Math.max(p.at, turn.at)),
    0,
  )
}
const round = <T extends Record<string, unknown>>(row: T) =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      k,
      k === 'at' ? undefined : typeof v === 'number' ? Math.round(v) : v,
    ]),
  )
console.log(
  JSON.stringify({
    replayWallMs: Math.round(wallMs),
    loopDelayP99Ms: Number((histogram.percentile(99) / 1e6).toFixed(1)),
    loopDelayMaxMs: Number((histogram.max / 1e6).toFixed(1)),
    gcPauseMaxMs: Math.round(Math.max(0, ...pauses.map((pause) => pause.ms))),
    // perf_hooks constants.NODE_PERFORMANCE_GC_MAJOR: mark-sweep-compact, the pause that holds the loop.
    majorGcs: pauses.filter((pause) => pause.kind === 4).length,
    majorGcMs: Math.round(
      pauses.filter((pause) => pause.kind === 4).reduce((sum, p) => sum + p.ms, 0),
    ),
    slowestGc: pauses
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 3)
      .map(round),
    slowestTurns: turns
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 6)
      .map(round),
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
