import { appendFile, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SpawnEvent } from '../../runtime/supervise/types'
import type { RuntimeHookEvent } from '../../runtime-hooks'
import { composeRuntimeHooks } from '../../runtime-hooks'
import * as jsonl from '../jsonl-file'
import { FileObserverJournal } from '../observer-journal'
import { FileSpawnJournal } from '../spawn-journal/journal-store'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
async function file(name = 'journal.jsonl') {
  const dir = await mkdtemp(join(tmpdir(), 'long-journal-'))
  dirs.push(dir)
  return join(dir, name)
}
const at = '2026-09-16T00:00:00.000Z'
const progress = (seq: number): SpawnEvent => ({
  kind: 'progress',
  id: 'worker',
  seq,
  at,
  spend: { iterations: seq, tokens: { input: seq, output: 0 }, usd: 0, ms: seq },
})
const cancelled = (seq: number): SpawnEvent => ({
  kind: 'cancelled',
  id: `worker-${seq}`,
  reason: 'test',
  seq,
  at,
  spent: { iterations: 0, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
})

describe('long-lived spawn journal', () => {
  it('rebuilds validation on restart and rejects already committed cursor positions', async () => {
    const path = await file()
    const journal = new FileSpawnJournal(path)
    await journal.beginTree('root', at)
    await journal.appendEvent('root', cancelled(1))
    const restarted = new FileSpawnJournal(path)
    await expect(restarted.appendEvent('root', cancelled(1))).rejects.toThrow('duplicate cursor')
    await restarted.appendEvent('root', cancelled(2))
    expect(await restarted.loadTree('root')).toHaveLength(2)
  })

  it('notices sequential writes by another journal instance', async () => {
    const path = await file()
    const first = new FileSpawnJournal(path)
    await first.beginTree('root', at)
    const second = new FileSpawnJournal(path)
    await second.appendEvent('root', cancelled(1))
    await expect(first.appendEvent('root', cancelled(1))).rejects.toThrow('duplicate cursor')
    await first.appendEvent('root', cancelled(2))
    expect(await second.loadTree('root')).toHaveLength(2)
  })

  it('invalidates a warm index when its file is replaced with equal-sized bytes', async () => {
    const path = await file()
    const journal = new FileSpawnJournal(path)
    await journal.beginTree('aaaa', at)
    const reader = new FileSpawnJournal(path)
    expect(await reader.loadTree('aaaa')).toEqual([])
    const text = await readFile(path, 'utf8')
    await writeFile(`${path}.new`, text.replace('aaaa', 'bbbb'))
    expect((await stat(path)).size).toBe((await stat(`${path}.new`)).size)
    await rename(`${path}.new`, path)
    expect(await reader.loadTree('aaaa')).toBeUndefined()
    expect(await reader.loadTree('bbbb')).toEqual([])
    await expect(journal.appendEvent('aaaa', progress(0))).rejects.toThrow('unknown spawn tree')
    await journal.appendEvent('bbbb', progress(0))
    expect(await journal.loadTree('bbbb')).toHaveLength(1)
  })

  it('detects an equal-sized in-place rewrite without relying on inode replacement', async () => {
    const path = await file()
    const journal = new FileSpawnJournal(path)
    await journal.beginTree('aaaa', at)
    const before = await stat(path, { bigint: true })
    const rewritten = (await readFile(path, 'utf8')).replace('aaaa', 'bbbb')
    // File times tick every few milliseconds. A rewrite in the tick of the journal's own write
    // leaves the same size and times, so rewrite until the file's clock has moved.
    let after = before
    while (after.ctimeNs === before.ctimeNs) {
      await writeFile(path, rewritten)
      after = await stat(path, { bigint: true })
    }
    expect(after.ino).toBe(before.ino)
    expect(after.size).toBe(before.size)
    await expect(journal.appendEvent('aaaa', progress(0))).rejects.toThrow('unknown spawn tree')
    await journal.appendEvent('bbbb', progress(0))
    expect(await journal.loadTree('bbbb')).toHaveLength(1)
  })

  it('invalidates a warm index on truncation and does not resurrect its old tree', async () => {
    const path = await file()
    const journal = new FileSpawnJournal(path)
    await journal.beginTree('root', at)
    await writeFile(path, '')
    await expect(journal.appendEvent('root', progress(0))).rejects.toThrow('unknown spawn tree')
    await journal.beginTree('fresh', at)
    expect(await journal.loadTree('root')).toBeUndefined()
  })

  it('recovers a torn tail without forgetting cursor uniqueness or another tree', async () => {
    const path = await file()
    const journal = new FileSpawnJournal(path)
    await journal.beginTree('root', at)
    await journal.beginTree('other', at)
    await journal.appendEvent('root', cancelled(1))
    await appendFile(path, '{"kind":"event"')
    await journal.appendEvent('other', cancelled(1))
    await expect(journal.appendEvent('root', cancelled(1))).rejects.toThrow('duplicate cursor')
    expect(await journal.loadTree('root')).toHaveLength(1)
    expect(await journal.loadTree('other')).toHaveLength(1)
  })

  it('still refuses committed corruption after its append index is warm', async () => {
    const path = await file()
    const journal = new FileSpawnJournal(path)
    await journal.beginTree('root', at)
    await appendFile(path, '{bad}\n')
    await expect(journal.loadTree('root')).rejects.toThrow('malformed JSONL')
    await expect(journal.appendEvent('root', progress(0))).rejects.toThrow('malformed JSONL')
  })

  it('takes an indexed prefix between local writes without holding up the next append', async () => {
    const path = await file()
    const journal = new FileSpawnJournal(path)
    await journal.beginTree('root', at)
    const read = jsonl.readCommittedJsonLines
    const reads = vi.spyOn(jsonl, 'readCommittedJsonLines')
    try {
      // Make progress on the next write a prerequisite for consuming the prefix.
      // Holding the queue through replay would deadlock here.
      reads.mockImplementationOnce(async function* (path, options) {
        await journal.appendEvent('root', cancelled(2))
        yield* read(path, options)
      })
      const first = journal.appendEvent('root', cancelled(1))
      const prefix = journal.loadTree('root')
      await first
      expect(await prefix).toEqual([cancelled(1)])
      expect(reads).toHaveBeenCalledTimes(1)
      expect(reads.mock.calls[0]?.[1]?.start).toBeGreaterThan(0)
      expect(await journal.loadTree('root')).toEqual([cancelled(1), cancelled(2)])
      expect(await new FileSpawnJournal(path).loadTree('root')).toEqual([
        cancelled(1),
        cancelled(2),
      ])
    } finally {
      reads.mockRestore()
    }
  })

  it('serializes validation with append and accepts only one duplicate cursor', async () => {
    const journal = new FileSpawnJournal(await file())
    await journal.beginTree('root', at)
    const results = await Promise.allSettled([
      journal.appendEvent('root', cancelled(1)),
      journal.appendEvent('root', cancelled(1)),
    ])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await journal.loadTree('root')).toHaveLength(1)
  })
})

describe('observer input ownership', () => {
  const event = (): RuntimeHookEvent => ({
    id: 'event',
    pursuitId: 'pursuit',
    runId: 'run',
    target: 'agent.child',
    phase: 'event',
    timestamp: 0,
    payload: { outcome: { text: 'original' } },
  })
  it('snapshots an event before yielding to the append queue', async () => {
    const journal = new FileObserverJournal(await file('observer.jsonl'), 'pursuit')
    const input = event()
    const pending = journal.appendEvent(input)
    ;(input.payload as { outcome: { text: string } }).outcome.text = 'mutated'
    await pending
    expect((await journal.read())[0]?.event?.payload).toEqual({ outcome: { text: 'original' } })
  })

  it('isolates the journal from another hook that mutates the shared event', async () => {
    const journal = new FileObserverJournal(await file('observer.jsonl'), 'pursuit')
    const hooks = composeRuntimeHooks(journal.hooks(), {
      onEvent: (input) => {
        ;(input.payload as { outcome: { text: string } }).outcome.text = 'rewritten'
      },
    })
    await hooks.onEvent!(event(), {})
    expect((await journal.read())[0]?.event?.payload).toEqual({ outcome: { text: 'original' } })
  })

  it('retains the original decision when a caller reuses its input objects', async () => {
    const journal = new FileObserverJournal(await file('observer.jsonl'), 'pursuit')
    const input = {
      id: 'decision',
      pursuitId: 'pursuit',
      runId: 'run',
      stepIndex: 0,
      kind: 'continue' as const,
      candidateActions: ['continue'],
      evidence: [],
    }
    const pending = journal.appendDecision(input)
    input.candidateActions[0] = 'stop'
    await pending
    expect((await journal.read())[0]?.decision?.candidateActions).toEqual(['continue'])
  })
})
