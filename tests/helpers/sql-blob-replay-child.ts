/**
 * Reclaim one SQL run in a fresh process, as a restarted worker does, and replay its blobs while
 * measuring the CPU each event-loop turn uses. Prints one JSON line.
 *
 * Usage: `node --import tsx sql-blob-replay-child.ts <database> <runId> <ref>...`
 */

import { setTimeout as delay } from 'node:timers/promises'
import { createFencedSqlRunContext } from '../../src/runtime/supervise/sql-run-context'
import { openSqlOffLoop, TEST_LEASE } from './durability/sql-adapter'
import { watchTurnCpu } from './turn-cpu'

const [path, runId, ...refs] = process.argv.slice(2)
if (!path || !runId) throw new Error('usage: sql-blob-replay-child.ts <database> <runId> <ref>...')

const turns = watchTurnCpu()
// Take a baseline before even the first synchronous driver call.
await delay(5)

// SQLite runs on a worker, as in Platform, so the loop measures Runtime's own turns.
const db = openSqlOffLoop(path)
const started = process.cpuUsage()
const values: unknown[] = []
try {
  const run = await createFencedSqlRunContext(db.adapter, runId, TEST_LEASE)
  const lease = await run.acquire()
  try {
    // Hold only a summary of each value, as a replayed driver holds only what it uses.
    for (const ref of refs) values.push(summary(await lease.context.blobs.get(ref)))
  } finally {
    await lease.release()
  }
} finally {
  await db.close()
}
// Every thread counts here: SQLite's worker does the reading.
const used = process.cpuUsage(started)
console.log(
  JSON.stringify({
    replayCpuMs: Math.round((used.user + used.system) / 1000),
    turnCpuMaxMs: Number(turns.stop().toFixed(1)),
    values,
  }),
)

/** Total file characters of a transcript, or the value itself when it is small. */
function summary(value: unknown) {
  const files = (value as { files?: { content: string }[] } | undefined)?.files
  if (!Array.isArray(files) || files.length === 0) return value
  return { chars: files.reduce((sum, file) => sum + file.content.length, 0) }
}
