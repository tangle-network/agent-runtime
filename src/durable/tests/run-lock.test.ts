import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockIdentity, readLockHolderIdentity } from '@tangle-network/agent-eval/lock-holder'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  acquireRunDirectoryLock,
  RUN_DIRECTORY_LOCK_FILE,
  RunDirectoryLockedError,
  readRunDirectoryLock,
  runDirectoryHolderIsLive,
} from '../run-lock'

/** A pid that belonged to a process which has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '0'])
  if (child.pid === undefined || child.status !== 0) throw new Error('helper process failed')
  return child.pid
}

/**
 * Write a lock file the way a holder with these fields would: this host's identity and the
 * file's own inode identity, so a dead or reused pid is provably dead.
 */
async function writeHolder(
  runDir: string,
  fields: { pid: number; startedAt: string; runId: string; processStart?: string },
): Promise<Record<string, unknown>> {
  const file = await open(join(runDir, RUN_DIRECTORY_LOCK_FILE), 'wx')
  try {
    const lock = lockIdentity(await file.stat({ bigint: true }))
    const record = { ...readLockHolderIdentity(process.pid), ...fields, lock }
    await file.writeFile(`${JSON.stringify(record)}\n`)
    return record
  } finally {
    await file.close()
  }
}

describe('acquireRunDirectoryLock', () => {
  let runDir: string
  beforeEach(async () => {
    runDir = await mkdtemp(join(tmpdir(), 'run-lock-'))
  })
  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  it('takes the lock once, refuses a concurrent call naming the holder, and releases it', async () => {
    const lock = await acquireRunDirectoryLock(runDir, 'run:a', () => 1_700_000_000_000)
    expect(lock.path).toBe(join(runDir, RUN_DIRECTORY_LOCK_FILE))
    const written = JSON.parse(await readFile(lock.path, 'utf8')) as Record<string, unknown>
    // A holder without its start token is never proved dead, so its lock would stay for good.
    expect(written.processStart).toBe(readLockHolderIdentity(process.pid).processStart)
    expect(written).toMatchObject({
      pid: process.pid,
      startedAt: '2023-11-14T22:13:20.000Z',
      runId: 'run:a',
    })
    expect(await readRunDirectoryLock(runDir)).toEqual(written)

    const refused = await acquireRunDirectoryLock(runDir, 'run:b').catch((error) => error)
    expect(refused).toBeInstanceOf(RunDirectoryLockedError)
    expect((refused as RunDirectoryLockedError).holder.pid).toBe(process.pid)
    expect((refused as Error).message).toContain(`pid ${process.pid}`)
    expect((refused as Error).message).toContain(lock.path)

    await lock.release()
    await lock.release()
    await expect(stat(lock.path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readRunDirectoryLock(runDir)).toBeUndefined()

    const next = await acquireRunDirectoryLock(runDir, 'run:b')
    expect(next.runId).toBe('run:b')
    await next.release()
  })

  it('grants only one concurrent stale-lock reclaimer', async () => {
    await writeHolder(runDir, { pid: deadPid(), startedAt: 'old', runId: 'dead' })
    const outcomes = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) => acquireRunDirectoryLock(runDir, `run:${index}`)),
    )
    const acquired = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : [],
    )
    try {
      expect(acquired).toHaveLength(1)
      expect(await readRunDirectoryLock(runDir)).toMatchObject({ runId: acquired[0]?.runId })
    } finally {
      await Promise.all(acquired.map((lock) => lock.release()))
    }
  })

  it('refuses rather than reclaims a lock file it cannot read', async () => {
    await writeFile(join(runDir, RUN_DIRECTORY_LOCK_FILE), '{not json')

    await expect(acquireRunDirectoryLock(runDir, 'run:x')).rejects.toThrow(/not a readable lock/)
    expect(await readFile(join(runDir, RUN_DIRECTORY_LOCK_FILE), 'utf8')).toBe('{not json')
  })

  it('preserves an uncertain mutation guard', async () => {
    const guard = join(runDir, `${RUN_DIRECTORY_LOCK_FILE}.guard`)
    await mkdir(guard)
    await expect(acquireRunDirectoryLock(runDir, 'run:x')).rejects.toThrow(
      /confirming no lock mutation/,
    )
    expect((await stat(guard)).isDirectory()).toBe(true)
  })

  it('waits for transient mutation contention before releasing', async () => {
    const lock = await acquireRunDirectoryLock(runDir, 'run:a')
    const guard = `${lock.path}.guard`
    await mkdir(guard)
    const cleanup = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        rm(guard, { recursive: true }).then(resolve, reject)
      }, 50)
    })
    await lock.release()
    await cleanup
    expect(await readRunDirectoryLock(runDir)).toBeUndefined()
  })

  it('does not release a different holder or malformed ownership', async () => {
    const lock = await acquireRunDirectoryLock(runDir, 'run:a')
    const replacement = { ...lock, processStart: 'another-process-start' }
    await writeFile(lock.path, JSON.stringify(replacement))
    await lock.release()
    expect(JSON.parse(await readFile(lock.path, 'utf8'))).toMatchObject({
      runId: 'run:a',
      processStart: 'another-process-start',
    })
  })

  it('reclaims a reused pid with a different process start token', async () => {
    await writeHolder(runDir, {
      pid: process.pid,
      processStart: 'old-process',
      startedAt: 'old',
      runId: 'dead',
    })
    const lock = await acquireRunDirectoryLock(runDir, 'run:new')
    expect(lock.runId).toBe('run:new')
    await lock.release()
  })

  it('preserves a live holder whose start token is unknown', async () => {
    await writeFile(
      join(runDir, RUN_DIRECTORY_LOCK_FILE),
      JSON.stringify({ pid: process.pid, startedAt: 'old', runId: 'live' }),
    )
    await expect(acquireRunDirectoryLock(runDir, 'run:new')).rejects.toBeInstanceOf(
      RunDirectoryLockedError,
    )
  })
})

it('refuses the lock of an ended container and says what lifts it', async () => {
  const runDir = await mkdtemp(join(tmpdir(), 'run-lock-'))
  try {
    const path = join(runDir, RUN_DIRECTORY_LOCK_FILE)
    // The holder is a real process, killed as it holds the lock.
    const module = JSON.stringify(new URL('../run-lock.ts', import.meta.url).href)
    const holder = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `const { acquireRunDirectoryLock } = await import(${module})
        await acquireRunDirectoryLock(${JSON.stringify(runDir)}, 'run:container')
        process.kill(process.pid, 'SIGKILL')`,
      ],
      { timeout: 30_000 },
    )
    expect(holder.signal, String(holder.stderr)).toBe('SIGKILL')
    // What it would have recorded in a container of its own. Written in place: the same inode.
    const record = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, `${JSON.stringify({ ...record, host: 'ended-container' })}\n`)

    const refused = await acquireRunDirectoryLock(runDir, 'run:next').catch((error) => error)
    expect(refused).toBeInstanceOf(RunDirectoryLockedError)
    expect(refused.message).toContain('(other host; its host is ended-container): remove the file')
    await rm(path)
    const next = await acquireRunDirectoryLock(runDir, 'run:next')
    expect(next.generation).toBe(record.generation + 1)
    await next.release()
  } finally {
    await rm(runDir, { recursive: true, force: true })
  }
}, 60_000)

describe('runDirectoryHolderIsLive', () => {
  let runDir: string
  beforeEach(async () => {
    runDir = await mkdtemp(join(tmpdir(), 'run-lock-live-'))
  })
  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true })
  })

  it('reads a stale lock whose pid was reused as NOT live', async () => {
    // The pid exists — it is this test process — so `process.kill(pid, 0)` would report a live
    // holder. Only the start token separates the holder that took the lock from whoever holds
    // its pid now, which is why a caller must not hand-roll the signal probe.
    const holder = await writeHolder(runDir, {
      pid: process.pid,
      processStart: 'old-process',
      startedAt: '2026-09-06T06:14:43.597Z',
      runId: 'dead',
    })

    const liveness = await runDirectoryHolderIsLive(runDir)
    expect(liveness.live).toBe(false)
    // The holder is still reported, so a caller can say WHICH run abandoned the directory.
    expect(liveness.holder).toEqual(holder)
  })

  it('reads a held directory as live and an unlocked one as not live', async () => {
    expect(await runDirectoryHolderIsLive(runDir)).toEqual({ live: false })

    const lock = await acquireRunDirectoryLock(runDir, 'run:a')
    const held = await runDirectoryHolderIsLive(runDir)
    expect(held.live).toBe(true)
    expect(held.holder?.runId).toBe('run:a')

    await lock.release()
    expect(await runDirectoryHolderIsLive(runDir)).toEqual({ live: false })
  })
})
