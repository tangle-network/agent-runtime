/**
 * #3321: `workerSlots` bounds working agents, and a manager that waits for its own workers keeps
 * its environment past that bound. With `environmentPlaces: 1` a nested team must finish with never
 * more than one worker environment open, also when the answer to a create or a delete is lost and
 * when the supervisor's process dies before it hears one.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
  /** `told`: what the root read as `environmentWait`. */
  readonly wait?: { readonly waiting: number; readonly for: readonly string[] }
}

/** In concurrent tests only a test's own `onTestFinished` is certain to belong to it. */
async function team(scenario: readonly string[], finished = onTestFinished) {
  const directory = await mkdtemp(join(tmpdir(), 'environment-cap-'))
  finished(() => rm(directory, { recursive: true, force: true }))
  const run = (timeout = 60_000) =>
    new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [fixture.path, directory, ...scenario], {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout,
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
  return { directory, run, moments, left, journal }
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
  async ([fault, operation, target], { expect, onTestFinished }) => {
    const { run, moments, left } = await team(['one', fault, operation, target], onTestFinished)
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
    // The manager gave its environment back and continued. Each worker did its work once, except one
    // whose create got no answer: Runtime does not ask again, so that worker fails (#3341).
    expect(
      seen.filter(({ what, role }) => what === 'create' && role === 'manager').length,
      story,
    ).toBeGreaterThan(1)
    for (const worker of ['worker-a', 'worker-b'])
      expect(
        seen.filter(({ what, role }) => what === 'dispatch' && role === worker),
        story,
      ).toHaveLength(fault === 'lost' && operation === 'create' && worker === target ? 0 : 1)
    expect(await left(), story).toEqual([])
  },
)

it('a manager whose environment expires continues from its checkpoint at a bound of one', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left, journal } = await team(['one', 'expired', 'turn', 'manager'])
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
  const { run, moments, left, journal } = await team(['two', 'expired', 'start', 'manager'])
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

const endings = [
  ['no checkpoint was asked for', 'idle'],
  ['its checkpoint is refused at the snapshot limit', 'limit'],
  ['its checkpoint is refused at the limit and a lookup has no answer', 'unsure'],
  ['the answer to its checkpoint is lost', 'unanswered'],
] as const

it.for(endings)(
  'an environment that expires after its turn, while its manager waits, gives its place (%s)',
  { timeout: 180_000 },
  async ([, operation], { expect }) => {
    const { run, moments, left, journal } = await team(['one', 'expired', operation, 'manager'])
    // Long enough for a place that is given up to say so.
    const ended = await run(150_000)
    const all = await moments()
    const told = all.filter(({ what }) => what === 'told')
    const seen = all.filter(({ what }) => what !== 'told' && what !== 'lookup-unknown')
    const events = await journal()
    expect(
      events
        .filter(({ kind }) => kind === 'settled')
        .map((event) => JSON.stringify(event))
        .filter((row) => row.includes('every place is held by')),
    ).toEqual([])
    const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
    expect(ended.code, story).toBe(0)
    expect(JSON.parse(ended.out.trim()), story).toMatchObject({
      kind: 'winner',
      open: 0,
      waiting: 0,
    })
    expect(Math.max(...seen.map((moment) => moment.open)), story).toBe(1)
    for (const moment of seen) expect(moment.counted, story).toBeGreaterThanOrEqual(moment.open)
    const at = seen.findIndex(({ what }) => what === 'expired')
    const { environmentId } = seen[at]!
    // Until the request counts as never made the place is waited for, and the lead can read why.
    if (operation === 'unanswered') {
      expect(told, `what the lead is told about the wait\n${story}`).toHaveLength(1)
      expect(told[0]!.wait!.for.join(), story).toMatch(
        new RegExp(`environment ${environmentId} has no answer .* until \\d{4}-.*never made`),
      )
    }
    // The refusal alone does not say that no checkpoint was made.
    if (operation === 'unsure') {
      const next = all.findIndex(({ what }) => what === 'expired') + 1
      expect(
        all.slice(next, next + 3).map(({ what }) => what),
        `the environment stays until a lookup answers\n${story}`,
      ).toEqual(['lookup-unknown', 'lookup-unknown', 'delete'])
    }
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
  },
)

it('a restart keeps the environment that a continuation was started for but had not entered', {
  timeout: 150_000,
}, async () => {
  const { run, moments, left, journal } = await team(['one', 'crash', 'continuation', 'worker-a'])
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

it('a restart gives the environment back when a continuation that had not entered it is cancelled', {
  timeout: 240_000,
}, async () => {
  const { run, moments, left, journal } = await team(['one', 'crash', 'cancelled', 'worker-a'])
  expect((await run()).signal).toBe('SIGKILL')
  const next = (await journal()).find(
    (event) => event.kind === 'spawned' && event.continues !== undefined,
  )
  if (next?.kind !== 'spawned') throw new Error('the key was not started again')
  const { environmentId, ofWorker } = next.continues!
  expect(await left()).toContain(environmentId)
  const crashed = (await moments()).length
  const ended = await run(150_000)
  const seen = await moments()
  const events = await journal()
  // What the worker that waits for the place ends on.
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
  // The continuation did nothing, and the environment went with the worker it was to continue.
  expect(
    events.filter(({ kind, id }) => kind === 'execution-admitted' && id === next.id),
    story,
  ).toEqual([])
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: 'environment-teardown',
      id: ofWorker,
      environmentId,
      destroyed: true,
    }),
  )
  expect(
    seen.slice(crashed).filter(({ role }) => role !== 'root'),
    story,
  ).toMatchObject([
    { what: 'delete', role: 'worker-a', environmentId },
    { what: 'create', role: 'worker-b' },
    { what: 'dispatch', role: 'worker-b' },
    { what: 'delete', role: 'worker-b' },
  ])
  expect(await left(), story).toEqual([])
})

it.for(['saved', 'unsaved'] as const)(
  'without a bound, a continuation cancelled before it entered an environment leaves it to the worker before (%s work)',
  { timeout: 240_000 },
  async (work, { expect }) => {
    const { directory, run, moments, left, journal } = await team([
      'none',
      'crash',
      'cancelled',
      'worker-a',
    ])
    expect((await run()).signal).toBe('SIGKILL')
    const next = (await journal()).find(
      (event) => event.kind === 'spawned' && event.continues !== undefined,
    )
    if (next?.kind !== 'spawned') throw new Error('the key was not started again')
    const { environmentId, ofWorker } = next.continues!
    if (work === 'unsaved') {
      // The worker before had to save its files, and no receipt says that it did.
      const file = join(directory, 'run', 'spawn-journal.jsonl')
      const input = `{"kind":"execution-input","id":"${ofWorker}",`
      const saved = await readFile(file, 'utf8')
      expect(saved.split(input)).toHaveLength(2)
      await writeFile(file, saved.replace(input, `${input}"workspaceRetention":true,`))
    }
    const crashed = (await moments()).length
    const ended = await run(150_000)
    const seen = await moments()
    const events = await journal()
    const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}\n${events.map(({ kind, id, at }) => `${at} ${kind} ${id}`).join('\n')}`
    expect(ended.code, story).toBe(0)
    expect(JSON.parse(ended.out.trim()), story).toMatchObject({ kind: 'winner' })
    expect(
      events.filter(({ kind, id }) => kind === 'execution-admitted' && id === next.id),
      story,
    ).toEqual([])
    const deleted = seen.slice(crashed).filter((moment) => moment.what === 'delete')
    const gone = deleted.filter((moment) => moment.environmentId === environmentId)
    const receipts = events.filter(
      (event) => event.kind === 'environment-teardown' && event.environmentId === environmentId,
    )
    expect(gone, story).toHaveLength(work === 'saved' ? 1 : 0)
    expect(receipts, story).toMatchObject(
      work === 'saved' ? [{ id: ofWorker, destroyed: true }] : [],
    )
    expect(await left(), story).toEqual(work === 'saved' ? [] : [environmentId])
    // It held nothing of its own, so nothing of it is in doubt.
    expect(events).toContainEqual(
      expect.objectContaining({ kind: 'cancelled', id: next.id, retainedExecution: 'released' }),
    )
  },
)

it('a restart may delete the environment of a result that is saved but not settled, and loses nothing', {
  timeout: 150_000,
}, async () => {
  const { run, moments, left, journal } = await team(['one', 'crash', 'undeleted', 'worker-a'])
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

it('a restart deletes the environment of a saved result also when nobody waits for its place', {
  timeout: 150_000,
}, async () => {
  const { run, moments, left, journal } = await team(['none', 'crash', 'undeleted', 'worker-a'])
  expect((await run()).signal).toBe('SIGKILL')
  const before = await journal()
  const environmentId = (await moments()).find(
    ({ what, role }) => what === 'dispatch' && role === 'worker-a',
  )!.environmentId
  const worker = before.find(
    (event) =>
      event.kind === 'execution-admitted' &&
      event.admission.phase === 'environment' &&
      event.admission.environmentId === environmentId,
  )!.id
  expect(before).toContainEqual(expect.objectContaining({ kind: 'execution-result', id: worker }))
  expect(before).not.toContainEqual(expect.objectContaining({ kind: 'settled', id: worker }))
  expect(await left()).toContain(environmentId)
  const ended = await run()
  const seen = await moments()
  const story = `${ended.err}${ended.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(ended.code, story).toBe(0)
  const { kind, result } = JSON.parse(ended.out.trim())
  expect(kind, story).toBe('winner')
  expect(await left(), `the saved worker's environment is ${environmentId}\n${story}`).toEqual([])
  expect(result.teardownUnconfirmed ?? [], story).not.toContainEqual(
    expect.objectContaining({ id: worker }),
  )
  expect(
    seen.filter(({ what, role }) => what === 'dispatch' && role === 'worker-a'),
    story,
  ).toHaveLength(1)
  expect(await journal()).toContainEqual(
    expect.objectContaining({
      kind: 'environment-teardown',
      id: worker,
      environmentId,
      destroyed: true,
    }),
  )
})

it('a restart deletes the environment held after a budget stop, and only once it owns the run', {
  timeout: 200_000,
}, async () => {
  const { directory, run, moments, left, journal } = await team([
    'none',
    'crash',
    'held',
    'worker-a',
  ])
  const first = run()
  await expect
    .poll(async () => (await moments()).some(({ what }) => what === 'held'), { timeout: 50_000 })
    .toBe(true)
  const { environmentId } = (await moments()).find(
    ({ what, role }) => what === 'dispatch' && role === 'worker-a',
  )!
  const before = await journal()
  const ended = before.find((event) => event.kind === 'settled' && event.status === 'done')
  expect(ended).toMatchObject({ budgetViolation: {} })
  expect(before).not.toContainEqual(expect.objectContaining({ kind: 'teardown-confirmed' }))
  // Another process cannot have the run while this one lives, and leaves its environment alone.
  const second = await run()
  expect(second.code, second.out).toBe(1)
  expect(second.err).toContain('is held by pid')
  expect(await left()).toContain(environmentId)
  await writeFile(join(directory, 'die'), '')
  expect((await first).signal).toBe('SIGKILL')
  expect(await left()).toContain(environmentId)
  const third = await run()
  const seen = await moments()
  const story = `${third.err}${third.out}\n${seen.map((moment) => JSON.stringify(moment)).join('\n')}`
  expect(third.code, story).toBe(0)
  expect(await left(), `the held environment is ${environmentId}\n${story}`).toEqual([])
  expect(await journal()).toContainEqual(
    expect.objectContaining({
      kind: 'environment-teardown',
      id: ended!.id,
      environmentId,
      destroyed: true,
    }),
  )
  expect(
    seen.filter(({ what, role }) => what === 'dispatch' && role === 'worker-a'),
    story,
  ).toHaveLength(1)
})

it('a run without the option keeps a waiting manager open beside its workers', {
  timeout: 90_000,
}, async () => {
  const { run, moments, left } = await team(['none', 'no', 'create', 'worker-a'])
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
  const { run, moments } = await team(['one', 'unproven', 'delete', 'worker-a'])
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
  const { run, moments, left } = await team(['two', 'full', 'create', 'none'])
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
  const { run, moments, left } = await team(['one', 'rigid', 'create', 'none'])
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
