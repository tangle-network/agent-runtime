/**
 * #3321: `workerSlots` bounds working agents, and a manager that waits for its own workers keeps
 * its environment past that bound. With `environmentPlaces: 1` a nested team must finish with never
 * more than one worker environment open, also when the answer to a create or a delete is lost and
 * when the supervisor's process dies before it hears one.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import { loadSpawnForest } from '../../src/durable/spawn-journal/spawn-forest'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { compileFixture } from '../helpers/compile-fixture'

let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/environment-cap-child.ts')
}, 60_000)
afterAll(async () => {
  await fixture?.dispose()
})

interface Moment {
  readonly what: string
  readonly role: string
  readonly environmentId: string
  readonly open: number
  readonly counted: number
}

async function team(...scenario: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'environment-cap-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const run = () =>
    new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [fixture.path, directory, ...scenario], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60_000,
          killSignal: 'SIGTERM',
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (chunk) => {
          out += chunk
        })
        child.stderr.on('data', (chunk) => {
          err += chunk
        })
        child.once('error', reject)
        child.once('close', (code, signal) => resolve({ code, signal, out, err }))
      },
    )
  const moments = async (): Promise<Moment[]> => {
    const file = join(directory, 'moments.jsonl')
    if (!existsSync(file)) return []
    return (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  }
  const left = async () =>
    Object.keys(JSON.parse(await readFile(join(directory, 'provider.json'), 'utf8')).environments)
  const journal = async () => {
    const { journal } = createFileRunContext(join(directory, 'run'))
    return (await loadSpawnForest(journal, 'environment-cap')).trees.flatMap((tree) => tree.events)
  }
  return { run, moments, left, journal }
}

const faults = [
  ['no', 'create', 'worker-a'],
  ['lost', 'create', 'worker-a'],
  ['lost', 'create', 'manager'],
  ['lost', 'delete', 'worker-a'],
  ['lost', 'delete', 'manager'],
  ['refused', 'delete', 'worker-a'],
  ['refused', 'delete', 'manager'],
  ['crash', 'create', 'worker-a'],
  ['crash', 'create', 'manager'],
  ['crash', 'delete', 'worker-a'],
  ['crash', 'delete', 'manager'],
] as const

it.concurrent.for(faults)(
  'a nested team finishes with one worker environment open at a time (%s %s of %s)',
  { timeout: 150_000 },
  async ([fault, operation, target], { expect }) => {
    const { run, moments, left } = await team('one', fault, operation, target)
    let ended = await run()
    if (fault === 'crash') {
      expect(ended.signal, ended.err + ended.out).toBe('SIGKILL')
      ended = await run()
    }
    const seen = await moments()
    const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
    expect(ended.code, story).toBe(0)
    const { kind, open, waiting } = JSON.parse(ended.out.trim())
    expect({ kind, open, waiting }, story).toEqual({ kind: 'winner', open: 0, waiting: 0 })
    expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(1)
    // What a host reads is never below what the provider holds.
    for (const moment of seen) expect(moment.counted, story).toBeGreaterThanOrEqual(moment.open)
    // The manager gave its environment back and continued; each worker did its work once.
    expect(
      seen.filter(({ what, role }) => what === 'create' && role === 'manager').length,
      story,
    ).toBeGreaterThan(1)
    for (const worker of ['worker-a', 'worker-b'])
      expect(
        seen.filter(({ what, role }) => what === 'dispatch' && role === worker),
        story,
      ).toHaveLength(1)
    expect(await left(), story).toEqual([])
  },
)

it('a manager whose environment expires continues from its checkpoint at a bound of one', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left, journal } = await team('one', 'expired', 'turn', 'manager')
  const ended = await run()
  const seen = await moments()
  const events = await journal()
  // What a manager that is refused a second place ends on.
  expect(
    events
      .filter(({ kind }) => kind === 'driver-attempt' || kind === 'settled')
      .map((event) => JSON.stringify(event))
      .filter((row) => row.includes('every place is held by')),
  ).toEqual([])
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0, waiting: 0 })
  expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(1)
  for (const moment of seen) expect(moment.counted, story).toBeGreaterThanOrEqual(moment.open)
  const at = seen.findIndex(({ what }) => what === 'expired')
  const { environmentId } = seen[at]!
  const later = seen.slice(at + 1)
  // The expired one is deleted first, and only then is the next one created.
  expect(later[0], story).toMatchObject({ what: 'delete', role: 'manager', environmentId })
  const next = later.find(({ what, role }) => what === 'create' && role === 'manager')
  expect(next, story).toBeDefined()
  expect(events).toContainEqual(
    expect.objectContaining({ kind: 'environment-terminal', environmentId, status: 'expired' }),
  )
  expect(events).toContainEqual(
    expect.objectContaining({ kind: 'environment-teardown', environmentId, destroyed: true }),
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: 'workspace-restored',
      environmentId: next!.environmentId,
      verified: true,
    }),
  )
  for (const worker of ['worker-a', 'worker-b'])
    expect(
      seen.filter(({ what, role }) => what === 'dispatch' && role === worker),
      story,
    ).toHaveLength(1)
  expect(await left(), story).toEqual([])
})

it('at a bound of two, an expired environment gives its place although the current one cannot', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left, journal } = await team('two', 'expired', 'start', 'manager')
  const ended = await run()
  const seen = await moments()
  // What a worker that is refused a place ends on.
  expect(
    (await journal())
      .filter(({ kind }) => kind === 'settled')
      .map((event) => JSON.stringify(event))
      .filter((row) => row.includes('every place is held by')),
  ).toEqual([])
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0, waiting: 0 })
  expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(2)
  for (const moment of seen) expect(moment.counted, story).toBeGreaterThanOrEqual(moment.open)
  const { environmentId } = seen.find(({ what }) => what === 'expired')!
  const at = (found: (moment: Moment) => boolean) => seen.findIndex(found)
  const freed = at((moment) => moment.what === 'delete' && moment.environmentId === environmentId)
  expect(freed, story).toBeGreaterThan(0)
  expect(freed, story).toBeLessThan(
    at(({ what, role }) => what === 'create' && role.startsWith('worker')),
  )
  // The manager keeps the one it continues in, which no checkpoint can replace.
  expect(
    seen.filter(({ what, role }) => what === 'create' && role === 'manager'),
    story,
  ).toHaveLength(2)
  for (const worker of ['worker-a', 'worker-b'])
    expect(
      seen.filter(({ what, role }) => what === 'dispatch' && role === worker),
      story,
    ).toHaveLength(1)
  expect(await left(), story).toEqual([])
})

it('an environment that expires after its turn, while its manager waits, gives its place', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left, journal } = await team('one', 'expired', 'idle', 'manager')
  const ended = await run()
  const seen = await moments()
  const events = await journal()
  expect(
    events
      .filter(({ kind }) => kind === 'settled')
      .map((event) => JSON.stringify(event))
      .filter((row) => row.includes('every place is held by')),
  ).toEqual([])
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0, waiting: 0 })
  expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(1)
  for (const moment of seen) expect(moment.counted, story).toBeGreaterThanOrEqual(moment.open)
  const at = seen.findIndex(({ what }) => what === 'expired')
  const { environmentId } = seen[at]!
  // It is deleted as it is, and only then does a worker start.
  expect(seen.slice(at + 1, at + 3), story).toMatchObject([
    { what: 'delete', role: 'manager', environmentId },
    { what: 'create', role: 'worker-a' },
  ])
  expect(events).toContainEqual(
    expect.objectContaining({ kind: 'environment-terminal', environmentId, status: 'expired' }),
  )
  for (const worker of ['worker-a', 'worker-b'])
    expect(
      seen.filter(({ what, role }) => what === 'dispatch' && role === worker),
      story,
    ).toHaveLength(1)
  expect(await left(), story).toEqual([])
})

it('a restart keeps the environment that a continuation was started for but had not entered', {
  timeout: 150_000,
}, async () => {
  const { run, moments, left, journal } = await team('one', 'crash', 'continuation', 'worker-a')
  expect((await run()).signal).toBe('SIGKILL')
  const before = await journal()
  const next = before.find((event) => event.kind === 'spawned' && event.continues !== undefined)
  if (next?.kind !== 'spawned') throw new Error('the key was not started again')
  const { environmentId, ofWorker } = next.continues!
  expect(before).toContainEqual(
    expect.objectContaining({ kind: 'settled', id: ofWorker, status: 'done' }),
  )
  expect(before).not.toContainEqual(
    expect.objectContaining({ kind: 'execution-admitted', id: next.id }),
  )
  expect(await left()).toContain(environmentId)
  const crashed = (await moments()).length
  const ended = await run()
  const seen = await moments()
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  // The session goes on where it stopped, and only then is its environment deleted.
  expect(
    seen
      .slice(crashed)
      .filter((moment) => moment.environmentId === environmentId)
      .map(({ what }) => what),
    'what became of the environment the continuation needs',
  ).toEqual(['dispatch', 'delete'])
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0, waiting: 0 })
  expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(1)
  expect(await journal()).toContainEqual(
    expect.objectContaining({ kind: 'settled', id: next.id, status: 'done' }),
  )
  expect(await left(), story).toEqual([])
})

it('a restart may delete the environment of a result that is saved but not settled, and loses nothing', {
  timeout: 150_000,
}, async () => {
  const { run, moments, left, journal } = await team('one', 'crash', 'undeleted', 'worker-a')
  expect((await run()).signal).toBe('SIGKILL')
  const environmentId = (await moments()).find(
    ({ what, role }) => what === 'dispatch' && role === 'worker-a',
  )!.environmentId
  expect(await left()).toContain(environmentId)
  const before = await journal()
  const worker = before.find(
    (event) =>
      event.kind === 'execution-admitted' &&
      event.admission.phase === 'environment' &&
      event.admission.environmentId === environmentId,
  )!.id
  const saved = before.find((event) => event.kind === 'execution-result' && event.id === worker)
  if (saved?.kind !== 'execution-result') throw new Error('the worker saved no result')
  const settled = { kind: 'settled', id: worker, status: 'done', outRef: saved.outRef }
  expect(before).not.toContainEqual(expect.objectContaining({ kind: 'settled', id: worker }))
  const ended = await run()
  const seen = await moments()
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0, waiting: 0 })
  expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(1)
  // It is settled by the result it saved, and its work is not done again.
  expect(await journal()).toContainEqual(expect.objectContaining(settled))
  expect(
    seen.filter(({ what, role }) => what === 'dispatch' && role === 'worker-a'),
    story,
  ).toHaveLength(1)
  expect(await left(), story).toEqual([])
})

it('a run without the option keeps a waiting manager open beside its workers', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left } = await team('none', 'no', 'create', 'worker-a')
  const ended = await run()
  const seen = await moments()
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0 })
  expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(3)
  expect(
    seen.filter(({ what, role }) => what === 'create' && role === 'manager'),
    story,
  ).toHaveLength(1)
  expect(await left(), story).toEqual([])
})

it('a close that leaves an agent in doubt keeps its place, and the run ends', {
  timeout: 90_000,
}, async () => {
  const { run, moments } = await team('one', 'unproven', 'delete', 'worker-a')
  const ended = await run()
  const seen = await moments()
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ open: 1, waiting: 0 })
  expect(
    seen.filter(({ role }) => role === 'worker-b'),
    story,
  ).toEqual([])
})

it('with a second place a manager that cannot be checkpointed keeps its own, and its team finishes', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left } = await team('two', 'full', 'create', 'none')
  const ended = await run()
  const seen = await moments()
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0, waiting: 0 })
  expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(2)
  const times = (what: string, role: string) =>
    seen.filter((moment) => moment.what === what && moment.role === role).length
  expect(times('checkpoint-refused', 'manager'), story).toBeGreaterThan(0)
  expect(times('create', 'manager'), story).toBe(1)
  expect([times('dispatch', 'worker-a'), times('dispatch', 'worker-b')], story).toEqual([1, 1])
  expect(await left(), story).toEqual([])
})

it('a manager whose provider cannot restore it hears that its workers could not start, and ends', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left } = await team('one', 'rigid', 'create', 'none')
  const ended = await run()
  const seen = await moments()
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner', open: 0, waiting: 0 })
  expect(
    seen.filter(({ role }) => role.startsWith('worker')),
    story,
  ).toEqual([])
  expect(
    seen.filter(({ what, role }) => what === 'dispatch' && role === 'manager').length,
    story,
  ).toBeGreaterThan(1)
  expect(await left(), story).toEqual([])
})
