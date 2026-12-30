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
  return { run, moments, left }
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
