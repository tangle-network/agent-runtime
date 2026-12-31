import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { runFixtureProcess } from '../helpers/fixture-process'

const script = new URL('../helpers/resume-unkeyed-child.ts', import.meta.url).pathname

// The resume message named workers in progress by their keys only. A lead that had hired without
// keys was told of none, hired them again, and the same work was paid for twice.
it('names both workers hired without a key to a resumed lead, which hires no third', {
  timeout: 120_000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'resume-unkeyed-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const run = (phase: 'killed' | 'resumed') =>
    runFixtureProcess({
      args: ['--import', 'tsx', script, directory, phase],
      cwd: process.cwd(),
    })
  const journaled = async () => {
    const journal = new FileSpawnJournal(join(directory, 'run', 'spawn-journal.jsonl'))
    const events = (await journal.loadTree('unkeyed-workers')) ?? []
    return {
      hired: events.flatMap((event) =>
        event.kind === 'spawned' && event.parent !== undefined
          ? [{ id: event.id, label: event.label, key: event.key }]
          : [],
      ),
      settled: events.flatMap((event) =>
        event.kind === 'settled' ? [{ id: event.id, status: event.status }] : [],
      ),
    }
  }

  const killed = await run('killed')
  expect(killed.exitCode, killed.stderr).toBeNull()
  const before = await journaled()
  expect(before.hired).toEqual([
    { id: expect.any(String), label: 'north', key: undefined },
    { id: expect.any(String), label: 'south', key: undefined },
  ])
  expect(before.settled).toEqual([])

  const resumed = await run('resumed')
  expect(resumed.exitCode, resumed.stderr).toBe(0)
  const { firstInput } = JSON.parse(resumed.stdout.trim()) as { firstInput: string }
  expect(firstInput).toContain('Recovered workers are attached to this scope')
  // Each is named once, by id and label.
  for (const { id, label } of before.hired)
    expect(firstInput.split(`- ${id} (${label})`)).toHaveLength(2)

  // The lead hired nobody again, and both original workers delivered.
  const after = await journaled()
  expect(after.hired).toEqual(before.hired)
  for (const { id } of before.hired) expect(after.settled).toContainEqual({ id, status: 'done' })
})
