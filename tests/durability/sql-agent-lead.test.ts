/**
 * An agent lead whose run lives in the SQL store: the host process dies at each point of the
 * swarm's life and another continues it. The lead and its workers run in boxes of a Sandbox service
 * that outlives both processes, and the store answers over HTTP. No model runs.
 *
 * `SQL_LEAD_OWNERSHIP_CHECK=off` is the red control: the host then writes to its boxes without
 * asking whether it still owns the run, and the cases that freeze it must fail.
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import { createFencedSqlRunContext } from '../../src/runtime/supervise/sql-run-context'
import { compileFixture } from '../helpers/compile-fixture'
import type { SqlAgentLeadInput } from '../helpers/durability/sql-agent-lead-child'
import { openSql, TEST_LEASE } from '../helpers/durability/sql-adapter'
import { serveSql } from '../helpers/durability/sql-http'
import { within } from '../helpers/observable-state'
import type { CloudState, NoteScenario } from '../integration/fixtures/worker-notes-protocol'

vi.setConfig({ testTimeout: 180_000 })
const RUN_ID = 'swarm'
const RESULT = { answer: 'assembled', parts: ['hull from box-2', 'bracket from box-3'] }
const ownershipCheck = process.env.SQL_LEAD_OWNERSHIP_CHECK !== 'off'

let host: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  host = await compileFixture('tests/helpers/durability/sql-agent-lead-child.ts')
})
afterAll(() => host?.dispose())

function watch(child: ChildProcess) {
  let errors = ''
  child.stderr!.on('data', (chunk) => {
    errors += chunk
  })
  const lines: string[] = []
  createInterface({ input: child.stdout! }).on('line', (line) => lines.push(line))
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  )
  return { child, lines, closed, errors: () => errors }
}

/** Stop the first host with `signal` when it publishes `row`, before or after the store has it. */
interface Stop {
  readonly row: string
  readonly when: 'before' | 'after'
  readonly signal: 'SIGKILL' | 'SIGSTOP'
}

async function swarm(scenario: NoteScenario, stop?: Stop, records: 'sql' | 'file' = 'sql') {
  const directory = await mkdtemp(join(tmpdir(), 'sql-agent-lead-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const cloud = watch(
    spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        join(import.meta.dirname, '../integration/fixtures/worker-notes-cloud.ts'),
        scenario,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  )
  onTestFinished(() => void cloud.child.kill('SIGKILL'))
  await expect.poll(() => cloud.lines[0], { message: cloud.errors() }).toBeDefined()
  const url = cloud.lines[0]!
  const database = join(directory, 'run.sqlite')
  const hosts = new Map<string, ChildProcess>()
  let stopped = false
  const sql = await serveSql(database, (when, rows, name) => {
    if (stopped || name !== '1' || when !== stop?.when || !rows.includes(stop.row)) return true
    stopped = true
    hosts.get(name)!.kill(stop.signal)
    return stop.signal === 'SIGSTOP'
  })
  onTestFinished(() => sql.close())
  const start = (name: string) => {
    const input: SqlAgentLeadInput = {
      runId: RUN_ID,
      host: name,
      cloud: url,
      records: records === 'sql' ? { sql: sql.url } : { runDir: join(directory, 'run') },
      ownershipCheck,
    }
    const child = spawn(process.execPath, [host.path, JSON.stringify(input)], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    hosts.set(name, child)
    onTestFinished(() => void child.kill('SIGKILL'))
    const watched = watch(child)
    let peak = { rss: 0, heapUsed: 0 }
    child.on('message', (message: { peak: typeof peak }) => {
      peak = message.peak
    })
    return {
      ...watched,
      peak: () => peak,
      async result() {
        const exit = await within(watched.closed, 120_000, `host ${name}`)
        expect(exit, watched.errors()).toEqual({ code: 0, signal: null })
        return JSON.parse(watched.lines.at(-1)!) as { kind: string; out: unknown }
      },
    }
  }
  const state = async () => (await (await fetch(`${url}/fixture/state`)).json()) as CloudState
  return {
    sql,
    database,
    start,
    state,
    stopped: () => stopped,
    release: () => fetch(`${url}/fixture/release`),
  }
}
type Swarm = Awaited<ReturnType<typeof swarm>>

const asked = (state: CloudState, host: string, kind: string) =>
  state.requests
    .filter((request) => request.host === host && request.kind === kind)
    .map(({ name }) => name)

/** The same result as an undisturbed run, from one lead turn and one box and one turn per worker. */
async function expectOnce(run: Swarm, result: { kind: string; out: unknown }) {
  expect(result).toMatchObject({ kind: 'winner', out: RESULT })
  const state = await run.state()
  const names = (kind: string) =>
    state.requests.filter((request) => request.kind === kind && request.fresh).map((r) => r.name)
  expect(names('create')).toEqual(['root', 'hull', 'bracket'])
  expect(names('dispatch')).toEqual(['root', 'hull', 'bracket'])
  expect(state.prompts).toHaveLength(1)
  expect(state.cancels.filter((name) => name !== 'root')).toEqual([])
  expect(state.failures).toEqual([])
  // Every box is gone, those a dead host had made and not recorded included.
  expect(names('delete').sort()).toEqual(['bracket', 'hull', 'root'])

  const store = openSql(run.database)
  try {
    const context = await createFencedSqlRunContext(store.adapter, RUN_ID, TEST_LEASE)
    const events = (await context.journal.loadTree(RUN_ID)) ?? []
    const workers = events.filter((event) => event.kind === 'spawned' && event.parent !== undefined)
    expect(workers.map((event) => event.kind === 'spawned' && event.label)).toEqual([
      'hull',
      'bracket',
    ])
    for (const { id } of workers) {
      const own = events.filter((event) => 'id' in event && event.id === id)
      expect(own.filter((event) => event.kind === 'settled')).toMatchObject([{ status: 'done' }])
      expect(own.filter((event) => event.kind === 'execution-result')).toHaveLength(1)
    }
    const { records } = await context.coordinationLog!.load(RUN_ID)
    expect(records.filter(({ event }) => event.type === 'submission')).toHaveLength(1)
  } finally {
    store.database.close()
  }
}

/** The lead is in its turn, and both workers run and are on record. */
async function middleOfTheTurn(run: Swarm) {
  await expect.poll(async () => (await run.state()).waiting).toBe(true)
  await expect.poll(() => run.sql.published).toContain('hull:execution-admitted-dispatched')
  await expect.poll(() => run.sql.published).toContain('bracket:execution-admitted-dispatched')
}
const reads = async (run: Swarm, host: string) => [
  ...new Set(asked(await run.state(), host, 'read')),
]

it('runs an agent lead and its workers on the SQL store', async () => {
  const run = await swarm('two-workers')
  await run.release()
  await expectOnce(run, await run.start('1').result())
})

it.each([
  // Before the lead's first turn.
  ['lead:execution-admitted-intent', 'after'],
  ['lead:execution-admitted-environment', 'before'],
  ['lead:execution-admitted-environment', 'after'],
  // Its turn has started and is not on record.
  ['lead:execution-admitted-dispatched', 'before'],
  // The worker is intended and has no box; it has one and the row is lost; it has begun.
  ['hull:execution-admitted-intent', 'after'],
  ['hull:execution-admitted-environment', 'before'],
  ['hull:execution-admitted-dispatched', 'before'],
  // The worker has finished.
  ['hull:execution-result', 'before'],
  ['hull:execution-result', 'after'],
  ['hull:settled', 'before'],
  ['hull:settled', 'after'],
  // The hand-in.
  ['coordination:submission', 'before'],
  ['coordination:submission', 'after'],
  ['lead:execution-result', 'before'],
  ['lead:execution-result', 'after'],
] as const)('continues once after a kill at %s (%s)', async (row, when) => {
  const run = await swarm('two-workers', { row, when, signal: 'SIGKILL' })
  await run.release()
  const first = run.start('1')
  expect(await first.closed, first.errors()).toEqual({ code: null, signal: 'SIGKILL' })
  await expectOnce(run, await run.start('2').result())
})

it("reattaches to the lead's running turn after a kill in the middle of it", async () => {
  const run = await swarm('two-workers')
  const first = run.start('1')
  await middleOfTheTurn(run)
  first.child.kill('SIGKILL')
  await first.closed
  const second = run.start('2')
  await expect.poll(() => reads(run, '2')).toEqual(expect.arrayContaining(['root', 'hull']))
  await run.release()
  await expectOnce(run, await second.result())
  // The second host started no turn and made no box.
  const state = await run.state()
  expect([...asked(state, '2', 'dispatch'), ...asked(state, '2', 'create')]).toEqual([])
})

it.each([
  ['in the middle of the turn', undefined],
  [
    'between a worker it recorded and its box',
    { row: 'hull:execution-admitted-intent', when: 'after', signal: 'SIGSTOP' },
  ],
] as const)('a host frozen %s changes nothing when it wakes to a successor', async (_, stop) => {
  const run = await swarm('two-workers', stop)
  const first = run.start('1')
  if (stop) await expect.poll(run.stopped).toBe(true)
  else {
    await middleOfTheTurn(run)
    first.child.kill('SIGSTOP')
  }
  const second = run.start('2')
  await middleOfTheTurn(run)
  await expect
    .poll(() => reads(run, '2'))
    .toEqual(expect.arrayContaining(['root', 'hull', 'bracket']))
  const before = { asked: (await run.state()).requests.length, rows: run.sql.changedBy('1') }

  first.child.kill('SIGCONT')
  const exit = await within(first.closed, 90_000, 'the woken host')
  const woken = (await run.state()).requests
    .slice(before.asked)
    .filter(({ host, kind }) => host === '1' && kind !== 'read')
  expect(woken, first.errors()).toEqual([])
  expect(run.sql.changedBy('1')).toBe(before.rows)
  // It reports no result of its own.
  expect(exit.code, first.lines.join('\n')).toBe(1)

  await run.release()
  await expectOnce(run, await second.result())
})

// Nothing here bounds the figures; they answer whether the store holds a long turn in memory.
it.each(['sql', 'file'] as const)(
  'continues a turn of 20,000 events with an 8 MiB worker result (%s)',
  async (records) => {
    const run = await swarm('long-turn', undefined, records)
    const first = run.start('1')
    await expect.poll(async () => (await run.state()).waiting, { timeout: 90_000 }).toBe(true)
    first.child.kill('SIGKILL')
    await first.closed
    const second = run.start('2')
    await expect.poll(() => reads(run, '2')).toContain('root')
    await run.release()
    expect(await second.result()).toMatchObject({ kind: 'winner', out: { answer: 'assembled' } })
    const state = await run.state()
    expect(state.prompts).toHaveLength(1)
    expect(state.runs).toHaveLength(2)
    const mib = ({ rss, heapUsed }: { rss: number; heapUsed: number }) => ({
      rss: Math.round(rss / 2 ** 20),
      heapUsed: Math.round(heapUsed / 2 ** 20),
    })
    console.info(`host memory, long turn, ${records}`, {
      killed: mib(first.peak()),
      resumed: mib(second.peak()),
      sqlCalls: run.sql.traffic.calls,
      sqlMiB: Math.round(run.sql.traffic.bytes / 2 ** 20),
      rows: run.sql.published.length,
    })
  },
)

it('records the memory of a host with a short turn', async () => {
  const run = await swarm('two-workers')
  await run.release()
  const only = run.start('1')
  await only.result()
  console.info('host memory, short turn, sql', {
    rssMiB: Math.round(only.peak().rss / 2 ** 20),
    heapMiB: Math.round(only.peak().heapUsed / 2 ** 20),
    sqlCalls: run.sql.traffic.calls,
    rows: run.sql.published.length,
  })
})
