/**
 * The program that hosts a swarm dies at each point of the swarm's life, and another continues it
 * on the same run folder. The lead is Runtime's own model loop inside that program, so its
 * conversation dies with it. Its workers are agents in boxes of a Sandbox service that outlives
 * every host, made through `createTangleProvider`. The model is a script that knows only the
 * conversation it is sent.
 *
 * In every case no worker is made twice, none is lost, and finished work is still there.
 */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { RUN_DIRECTORY_LOCK_FILE } from '../../src/durable/run-lock'
import { SETTLE_RECORD_FILE } from '../../src/durable/settle-record'
import {
  asked,
  container,
  type HostResult,
  isFrozen,
  RUN_ID,
  type Swarm,
  swarm,
  WRITES,
} from '../helpers/durability/swarm-run'
import { within } from '../helpers/observable-state'

vi.setConfig({ testTimeout: 180_000 })

const contentOf = (out: unknown) => (out as { content?: unknown } | undefined)?.content

/** The answer of a settled worker, read from the run folder. */
async function keptAnswer(run: Swarm, worker: string) {
  let id: string | undefined
  let outRef: string | undefined
  for (const event of (await run.context.journal.loadTree(RUN_ID)) ?? []) {
    if (event.kind === 'spawned' && event.label === worker) id = event.id
    if (event.kind === 'settled' && event.id === id) outRef = event.outRef
  }
  return outRef === undefined ? undefined : contentOf(await run.context.blobs.get(outRef))
}

async function expectOnce(run: Swarm, result: HostResult) {
  const state = await run.state()
  const names = (kind: string) =>
    state.requests
      .filter((request) => request.kind === kind && request.fresh)
      .map((request) => request.name)
      .sort()
  const seen = {
    created: names('create'),
    dispatched: names('dispatch'),
    deleted: names('delete'),
    createdAfterDelete: state.createdAfterDelete,
    cancelled: state.cancels,
    failures: state.failures,
  }
  // Soft, so that a box left behind does not hide whether the work survived.
  expect.soft(seen).toEqual({
    created: ['bracket', 'hull'],
    dispatched: ['bracket', 'hull'],
    deleted: ['bracket', 'hull'],
    createdAfterDelete: [],
    cancelled: [],
    failures: [],
  })
  const { kind, reason, error } = result
  expect({ kind, reason, error, leadAnswered: state.modelAnswer }).toEqual({
    kind: 'winner',
    leadAnswered: expect.stringMatching(/^hull from box-\d, bracket from box-\d$/),
  })
  const rows = await run.rows()
  for (const worker of ['hull', 'bracket'])
    for (const kind of ['spawned', 'execution-result', 'settled'])
      expect(rows.filter((row) => row === `${worker}:${kind}`)).toHaveLength(1)
  // The work itself, in the run folder: both workers' answers, and one of them as the run's result.
  const kept = [await keptAnswer(run, 'hull'), await keptAnswer(run, 'bracket')]
  expect(kept.join(', ')).toBe(state.modelAnswer)
  expect(kept).toContain(contentOf(result.out))
  const file = JSON.parse(await readFile(join(run.runDir, SETTLE_RECORD_FILE), 'utf8'))
  expect([file.kind, contentOf(file.out)]).toEqual([kind, contentOf(result.out)])
}

/** Both workers run and are on record, and the lead waits for them. */
const bothRun = (run: Swarm) =>
  expect
    .poll(run.rows)
    .toEqual(
      expect.arrayContaining([
        'hull:execution-admitted-dispatched',
        'bracket:execution-admitted-dispatched',
      ]),
    )

describe.each([
  ['names each worker with a key', 'model-lead-keys', undefined],
  ['names each worker with a key, under a dollar limit', 'model-lead-keys', 10],
  ['gives its workers no key, under a dollar limit', 'model-lead-no-keys', 10],
] as const)('a lead that %s', (_, scenario, maxUsd) => {
  const start = () => swarm(scenario, { lead: 'model', ...(maxUsd ? { maxUsd } : {}) })

  it('finishes undisturbed', async () => {
    const run = await start()
    await run.release()
    await expectOnce(run, await run.start('1').result())
  })

  it.each([
    ['lead:spawned', 'after'],
    // The worker is planned and has no box; it has one and the row is lost; it has begun.
    ['hull:spawned', 'before'],
    ['hull:spawned', 'after'],
    ['hull:execution-admitted-intent', 'after'],
    ['hull:execution-admitted-environment', 'before'],
    ['hull:execution-admitted-environment', 'after'],
    ['hull:execution-admitted-dispatched', 'before'],
    ['hull:execution-admitted-dispatched', 'after'],
    // The worker has finished.
    ['hull:execution-result', 'before'],
    ['hull:execution-result', 'after'],
    ['hull:settled', 'before'],
    ['hull:settled', 'after'],
    ['result', 'after'],
  ] as const)('continues once after a kill at %s (%s)', async (row, when) => {
    const run = await start()
    await run.release()
    const first = run.start('1', { row, when, signal: 'SIGKILL' })
    expect(await within(first.closed, 90_000, 'the first host'), first.errors()).toEqual({
      code: null,
      signal: 'SIGKILL',
    })
    await expectOnce(run, await run.start('2').result())
  })

  it('reattaches to both running workers', async () => {
    const run = await start()
    const first = run.start('1')
    await bothRun(run)
    first.child.kill('SIGKILL')
    await first.closed
    const second = run.start('2')
    await expect
      .poll(() => asked(run, '2', 'read'))
      .toEqual(expect.arrayContaining(['read hull', 'read bracket']))
    await run.release()
    await expectOnce(run, await second.result())
    expect(await asked(run, '2', 'create', 'dispatch')).toEqual([])
  })

  // The first call asks for the hull, the second for the bracket.
  it.each([1, 2, 3])('continues after a kill during model call %i', async (call) => {
    const run = await start()
    await run.holdModelCall(call)
    const first = run.start('1')
    await expect.poll(async () => (await run.state()).waiting).toBe(true)
    first.child.kill('SIGKILL')
    await first.closed
    const second = run.start('2')
    await run.release()
    await expectOnce(run, await second.result())
  })

  it('keeps the result of a finished worker while the other still runs', async () => {
    const run = await start()
    const first = run.start('1')
    await bothRun(run)
    await run.release('hull')
    await expect.poll(run.rows).toContain('hull:settled')
    first.child.kill('SIGKILL')
    await first.closed
    const second = run.start('2')
    await expect.poll(() => asked(run, '2', 'read')).toContain('read bracket')
    await run.release()
    await expectOnce(run, await second.result())
    expect(await asked(run, '2', 'create', 'dispatch')).toEqual([])
  })
})

it('ends under a dollar limit with prices that Sandbox does not mark as billed', async () => {
  const run = await swarm('model-lead-unmarked-price', { lead: 'model', maxUsd: 10 })
  await run.release()
  await expectOnce(run, await run.start('1').result())
})

const keyed = () => swarm('model-lead-keys', { lead: 'model', maxUsd: 10 })

it('refuses a second host while the first is frozen, which then finishes', async () => {
  const run = await keyed()
  const first = run.start('1')
  await bothRun(run)
  first.child.kill('SIGSTOP')
  await expect.poll(() => isFrozen(first.child.pid!)).toBe(true)
  const second = run.start('2')
  expect(await within(second.closed, 60_000, 'the second host')).toEqual({ code: 1, signal: null })
  expect(second.errors()).toContain(`is held by pid ${first.child.pid}`)
  expect(await asked(run, '2', 'read', ...WRITES)).toEqual([])
  first.child.kill('SIGCONT')
  await run.release()
  await expectOnce(run, await first.result())
})

describe.each([
  ['the same hostname', 'box'],
  ['another hostname', 'box-again'],
])('a host in a new container with %s', (_, hostname) => {
  it.each([
    ['continues the run of a container that is gone', false],
    ['continues it once the lock that container left is removed by hand', true],
  ])('%s', async (_, removeLock) => {
    const run = await keyed()
    const first = run.start('1', undefined, container('box'))
    await bothRun(run)
    first.child.kill('SIGKILL')
    await first.closed
    if (removeLock) await rm(join(run.runDir, RUN_DIRECTORY_LOCK_FILE), { force: true })
    const second = run.start('2', undefined, container(hostname))
    await run.release()
    await expectOnce(run, await second.result())
    expect(await asked(run, '2', 'create', 'dispatch')).toEqual([])
  })
})
