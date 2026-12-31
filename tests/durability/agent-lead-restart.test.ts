/**
 * The program that hosts a swarm dies at each point of the swarm's life, and another continues it
 * on the same run folder. The lead and its workers are agents in boxes of a Sandbox service that
 * outlives every host. No model runs.
 *
 * `AGENT_LEAD_RUN_LOCK=off` is the red control: the host then enters through `supervise`, which
 * takes no lock on the folder, and the cases of two hosts on one folder must fail.
 */
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { RUN_DIRECTORY_LOCK_FILE } from '../../src/durable/run-lock'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { compileFixture } from '../helpers/compile-fixture'
import type { AgentLeadHostInput, HostStop } from '../helpers/durability/agent-lead-host'
import { rowNames } from '../helpers/durability/row-names'
import { within } from '../helpers/observable-state'
import type { CloudState, NoteScenario } from '../integration/fixtures/worker-notes-protocol'

vi.setConfig({ testTimeout: 180_000 })
const RUN_ID = 'swarm'
const RESULT = { answer: 'assembled', parts: ['hull from box-2', 'bracket from box-3'] }
const runLock = process.env.AGENT_LEAD_RUN_LOCK !== 'off'

let host: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  host = await compileFixture('tests/helpers/durability/agent-lead-host.ts')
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

async function swarm(scenario: NoteScenario) {
  const directory = await mkdtemp(join(tmpdir(), 'agent-lead-restart-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const service = join(import.meta.dirname, '../integration/fixtures/worker-notes-cloud.ts')
  const cloud = watch(
    spawn(process.execPath, ['--import', 'tsx', service, scenario], {
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  )
  onTestFinished(() => void cloud.child.kill('SIGKILL'))
  await expect.poll(() => cloud.lines[0]).toBeDefined()
  const url = cloud.lines[0]!
  const runDir = join(directory, 'run')
  const context = createFileRunContext(runDir)
  const start = (name: string, stop?: HostStop, inside: string[] = []) => {
    const input: AgentLeadHostInput = {
      runId: RUN_ID,
      host: name,
      cloud: url,
      runDir,
      runLock,
      ...(stop ? { stop } : {}),
    }
    const command = [...inside, process.execPath, host.path, JSON.stringify(input)]
    const child = spawn(command[0]!, command.slice(1), {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      // A signal to its process group reaches everything in a container.
      detached: true,
    })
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
  return {
    runDir,
    context,
    start,
    state: async () => (await (await fetch(`${url}/fixture/state`)).json()) as CloudState,
    release: () => fetch(`${url}/fixture/release`),
    /** The rows on record. A host may be writing the last one. */
    rows: async () => rowNames((await context.journal.loadTree(RUN_ID).catch(() => [])) ?? []),
  }
}
type Swarm = Awaited<ReturnType<typeof swarm>>

/** What one host asked of the boxes, as `kind name`. */
const asked = async (run: Swarm, host: string, ...kinds: string[]) =>
  (await run.state()).requests
    .filter((request) => request.host === host && kinds.includes(request.kind))
    .map(({ kind, name }) => `${kind} ${name}`)
const WRITES = ['create', 'dispatch', 'steer', 'cancel', 'delete']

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

  const rows = await run.rows()
  for (const worker of ['hull', 'bracket'])
    for (const kind of ['spawned', 'execution-result', 'settled'])
      expect(rows.filter((row) => row === `${worker}:${kind}`)).toHaveLength(1)
  const { records } = await run.context.coordinationLog!.load(RUN_ID)
  expect(records.filter(({ event }) => event.type === 'submission')).toHaveLength(1)
}

/** The lead is in its turn, and both workers run and are on record. */
async function middleOfTheTurn(run: Swarm) {
  await expect.poll(async () => (await run.state()).waiting).toBe(true)
  await expect
    .poll(run.rows)
    .toEqual(
      expect.arrayContaining([
        'hull:execution-admitted-dispatched',
        'bracket:execution-admitted-dispatched',
      ]),
    )
}
const reattached = (run: Swarm, host: string) =>
  expect
    .poll(() => asked(run, host, 'read'))
    .toEqual(expect.arrayContaining(['read root', 'read hull', 'read bracket']))

it('runs an agent lead and its workers', async () => {
  const run = await swarm('two-workers')
  await run.release()
  const only = run.start('1')
  await expectOnce(run, await only.result())
  console.info('host memory, short turn', mib(only.peak()))
})

it.each([
  // Before the lead's first turn.
  ['lead:spawned', 'after'],
  ['lead:execution-admitted-intent', 'after'],
  ['lead:execution-admitted-environment', 'before'],
  ['lead:execution-admitted-environment', 'after'],
  // Its turn has started and is not on record.
  ['lead:execution-admitted-dispatched', 'before'],
  // The worker is planned and has no box; it has one and the row is lost; it has begun.
  ['hull:spawned', 'before'],
  ['hull:execution-admitted-intent', 'after'],
  ['hull:execution-admitted-environment', 'before'],
  ['hull:execution-admitted-dispatched', 'before'],
  // The worker has finished.
  ['hull:execution-result', 'before'],
  ['hull:execution-result', 'after'],
  ['hull:settled', 'before'],
  ['hull:settled', 'after'],
  // The hand-in, the end of the lead's turn, the release of its box, and the recorded result.
  ['coordination:submission', 'before'],
  ['coordination:submission', 'after'],
  ['lead:execution-result', 'before'],
  ['lead:execution-result', 'after'],
  ['lead:environment-teardown', 'before'],
  ['lead:environment-teardown', 'after'],
  ['result', 'after'],
] as const)('continues once after a kill at %s (%s)', async (row, when) => {
  const run = await swarm('two-workers')
  await run.release()
  const first = run.start('1', { row, when, signal: 'SIGKILL' })
  expect(await within(first.closed, 90_000, 'the first host'), first.errors()).toEqual({
    code: null,
    signal: 'SIGKILL',
  })
  await expectOnce(run, await run.start('2').result())
})

it("reattaches to the lead's running turn after a kill in the middle of it", async () => {
  const run = await swarm('two-workers')
  const first = run.start('1')
  await middleOfTheTurn(run)
  first.child.kill('SIGKILL')
  await first.closed
  const second = run.start('2')
  await reattached(run, '2')
  await run.release()
  await expectOnce(run, await second.result())
  expect(await asked(run, '2', 'create', 'dispatch')).toEqual([])
})

const isFrozen = (pid: number) =>
  execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).startsWith('T')

it.each([
  ['in the middle of the turn', undefined],
  [
    'between a worker it recorded and its box',
    { row: 'hull:execution-admitted-intent', when: 'after', signal: 'SIGSTOP' },
  ],
] as const)('a second host refuses a folder whose host is frozen %s', async (_, stop) => {
  const run = await swarm('two-workers')
  const first = run.start('1', stop)
  if (!stop) {
    await middleOfTheTurn(run)
    first.child.kill('SIGSTOP')
  }
  await expect.poll(() => isFrozen(first.child.pid!)).toBe(true)
  const second = run.start('2')
  let ended = false
  void second.closed.then(() => {
    ended = true
  })
  await expect
    .poll(async () => ended || (await asked(run, '2', 'read', ...WRITES)).length > 0)
    .toBe(true)
  expect(await asked(run, '2', 'read', ...WRITES)).toEqual([])
  expect(await second.closed).toEqual({ code: 1, signal: null })
  expect(second.errors()).toContain(`is held by pid ${first.child.pid}`)
  expect((await run.state()).coordinatorStarts).toBe(1)

  first.child.kill('SIGCONT')
  await run.release()
  await expectOnce(run, await first.result())
})

it('a frozen host whose lock was removed by hand changes nothing when it wakes', async () => {
  const run = await swarm('two-workers')
  const first = run.start('1')
  await middleOfTheTurn(run)
  first.child.kill('SIGSTOP')
  await expect.poll(() => isFrozen(first.child.pid!)).toBe(true)
  await rm(join(run.runDir, RUN_DIRECTORY_LOCK_FILE), { force: true })
  const second = run.start('2')
  await reattached(run, '2')
  const before = await asked(run, '1', ...WRITES)

  first.child.kill('SIGCONT')
  await run.release()
  await expectOnce(run, await second.result())
  await within(first.closed, 60_000, 'the woken host')
  expect(await asked(run, '1', ...WRITES), first.errors()).toEqual(before)
})

// The shell becomes a program that never waits for the host it started.
const NEVER_REAPED = ['sh', '-c', '"$@" & echo $!; exec sleep 300', 'sh']
it.skipIf(process.platform !== 'linux')(
  'continues while the killed host is a zombie that nothing has reaped',
  async () => {
    const run = await swarm('two-workers')
    const first = run.start('1', undefined, NEVER_REAPED)
    await middleOfTheTurn(run)
    const pid = Number(first.lines[0])
    process.kill(pid, 'SIGKILL')
    await expect
      .poll(() => execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }))
      .toMatch(/^Z/)
    const second = run.start('2')
    await run.release()
    await expectOnce(run, await second.result())
  },
)

/** A process namespace and a hostname of its own, on the same files: what a container gives a host. */
const container = (hostname: string) =>
  `bwrap --dev-bind / / --unshare-user --unshare-uts --hostname ${hostname} --unshare-pid --proc /proc --die-with-parent --`.split(
    ' ',
  )
const canContain = spawnSync('bwrap', [...container('probe').slice(1), 'true']).status === 0
describe.skipIf(!canContain).each([
  ['the same hostname', 'box'],
  ['another hostname', 'box-again'],
])('a host in a new container with %s', (_, hostname) => {
  it('continues the run of a container that is gone', async () => {
    const run = await swarm('two-workers')
    const first = run.start('1', undefined, container('box'))
    await middleOfTheTurn(run)
    first.child.kill('SIGKILL')
    await first.closed
    const second = run.start('2', undefined, container(hostname))
    await run.release()
    await expectOnce(run, await second.result())
    expect(await asked(run, '2', 'create', 'dispatch')).toEqual([])
  })

  it('continues it once the lock that container left is removed by hand', async () => {
    const run = await swarm('two-workers')
    const first = run.start('1', undefined, container('box'))
    await middleOfTheTurn(run)
    first.child.kill('SIGKILL')
    await first.closed
    await rm(join(run.runDir, RUN_DIRECTORY_LOCK_FILE), { force: true })
    const second = run.start('2', undefined, container(hostname))
    await run.release()
    await expectOnce(run, await second.result())
    expect(await asked(run, '2', 'create', 'dispatch')).toEqual([])
  })

  it.each(['running', 'frozen'])('refuses the folder of a %s container', async (condition) => {
    const run = await swarm('two-workers')
    const first = run.start('1', undefined, container('box'))
    await middleOfTheTurn(run)
    if (condition === 'frozen') process.kill(-first.child.pid!, 'SIGSTOP')
    const second = run.start('2', undefined, container(hostname))
    expect(await within(second.closed, 60_000, 'the second host')).toEqual({
      code: 1,
      signal: null,
    })
    expect(second.errors()).toContain('is held by pid')
    expect(await asked(run, '2', 'read', ...WRITES)).toEqual([])

    process.kill(-first.child.pid!, 'SIGCONT')
    await run.release()
    await expectOnce(run, await first.result())
  })
})

const mib = ({ rss, heapUsed }: { rss: number; heapUsed: number }) => ({
  rssMiB: Math.round(rss / 2 ** 20),
  heapMiB: Math.round(heapUsed / 2 ** 20),
})
// Nothing here bounds the figures; they size the box a host needs.
it('continues a turn of 20,000 events with an 8 MiB worker result', async () => {
  const run = await swarm('long-turn')
  const first = run.start('1')
  await expect.poll(async () => (await run.state()).waiting, { timeout: 90_000 }).toBe(true)
  first.child.kill('SIGKILL')
  await first.closed
  const second = run.start('2')
  await expect.poll(() => asked(run, '2', 'read')).toContain('read root')
  await run.release()
  // The artifact is the result as JSON, with the 8 MiB text in it.
  const { kind, out } = await second.result()
  expect(kind).toBe('winner')
  expect((out as { parts: number[] }).parts[0]).toBeGreaterThan(8 * 2 ** 20)
  const { prompts, runs } = await run.state()
  expect(prompts).toHaveLength(1)
  expect(runs).toHaveLength(2)
  console.info('host memory, long turn', {
    killed: mib(first.peak()),
    resumed: mib(second.peak()),
    journalMiB: Math.round((await stat(join(run.runDir, 'spawn-journal.jsonl'))).size / 2 ** 20),
  })
})
