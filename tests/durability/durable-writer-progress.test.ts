import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it } from 'vitest'
import { acquireRunDirectoryLock, RUN_DIRECTORY_LOCK_FILE } from '../../src/durable/run-lock'
import { writeAtomicDurableFileAsync } from '../../src/runtime/supervise/durable-file'
import { holdMutationLock } from '../helpers/hold-mutation-lock'

// The writer's stall window for these cases. Each lock below is held for less than the mutation
// wait's own 5 s bound, so every write either completes or is still waiting when it is judged.
const STALL_MS = 4_000

const children = new Set<ChildProcess>()
const directories: string[] = []
const priorStall = process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS

afterEach(async () => {
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
  children.clear()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  if (priorStall === undefined) delete process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS
  else process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS = priorStall
})

async function heldRun(name: string) {
  const dir = await mkdtemp(join(tmpdir(), `durable-writer-progress-${name}-`))
  directories.push(dir)
  const lock = await acquireRunDirectoryLock(dir, name)
  const holder = await holdMutationLock(join(dir, RUN_DIRECTORY_LOCK_FILE), children)
  return { dir, lock, holder }
}

const outcome = (write: Promise<unknown>) =>
  write.then(
    () => ({ ok: true as const, at: Date.now() }),
    (error: Error) => ({ ok: false as const, at: Date.now(), message: error.message }),
  )

// The tenth real-work press (real-work-benchmark-20261202a, 2026-12-02) lost driver attempts to
// "durable writer did not answer writeStreamLines within 180000 ms; the writer is still running":
// on a saturated archive disk each write took seconds, so a write queued behind others outwaited
// a per-call deadline while the writer finished one operation after another.
it('a write queued behind a slow but progressing writer completes past the stall window', async () => {
  const first = await heldRun('first')
  const second = await heldRun('second')
  try {
    // Fixture claims start the writer. Apply the short window only to the queued writes.
    process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS = String(STALL_MS)
    const startedAt = Date.now()
    // The writer takes the first write, waits on the first run's lock, then takes the second.
    const a = outcome(
      first.lock.run(() => writeAtomicDurableFileAsync(join(first.dir, 'a.json'), '{"a":1}\n')),
    )
    const b = outcome(
      second.lock.run(() => writeAtomicDurableFileAsync(join(second.dir, 'b.json'), '{"b":1}\n')),
    )
    // The writer finishes the first write at about 3 s: progress inside the window.
    await delay(3_000)
    const firstReleasedAt = await first.holder.release()
    // The second write has now waited longer than the window, behind a writer that kept working.
    await delay(STALL_MS + 2_000 - (Date.now() - startedAt))
    await second.holder.release()
    const [first_, second_] = await Promise.all([a, b])
    expect(
      first_,
      first_.ok
        ? undefined
        : `first write failed after ${first_.at - startedAt} ms, lock holder released after ${firstReleasedAt - startedAt} ms: ${first_.message}`,
    ).toMatchObject({ ok: true })
    expect(
      second_,
      'the queued write failed while the writer was still finishing writes',
    ).toMatchObject({ ok: true })
    expect(second_.at - startedAt).toBeGreaterThan(STALL_MS)
    expect(await readFile(join(second.dir, 'b.json'), 'utf8')).toBe('{"b":1}\n')
  } finally {
    await first.lock.release()
    await second.lock.release()
  }
}, 30_000)

// A journal append is an awaited write: failing it over a silent window used to end the run
// (lead ruling 2026-12-03). It now records the stall and keeps waiting for the writer it is queued on.
it('an awaited write records a stall when the writer finishes nothing for the window, and completes once the writer does', async () => {
  const stallMs = 1_000
  const warnings: string[] = []
  const onWarning = (warning: Error & { code?: string }) => {
    if (warning.code === 'AGENT_RUNTIME_DURABLE_WRITER_STALL') warnings.push(warning.message)
  }
  process.on('warning', onWarning)
  const stuck = await heldRun('stuck')
  try {
    // Fixture claims start the writer. Apply the short window only to the stalled write.
    process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS = String(stallMs)
    const startedAt = Date.now()
    const write = outcome(
      stuck.lock.run(() => writeAtomicDurableFileAsync(join(stuck.dir, 'c.json'), '{}\n')),
    )
    // Three silent windows, still under the mutation wait's own 5 s bound.
    await delay(3_200)
    expect(warnings.length, 'each silent window is recorded').toBeGreaterThanOrEqual(2)
    expect(warnings[0]).toMatch(
      /durable writer finished no operation for 1000 ms while writeAtomicDurableFile waited; the write keeps waiting/,
    )
    await stuck.holder.release()
    const result = await write
    expect(result, 'the stalled write failed instead of waiting').toMatchObject({ ok: true })
    expect(result.at - startedAt).toBeGreaterThan(3 * stallMs)
    expect(await readFile(join(stuck.dir, 'c.json'), 'utf8')).toBe('{}\n')
  } finally {
    process.off('warning', onWarning)
    await stuck.lock.release()
  }
}, 30_000)
