import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import { compileFixture } from '../helpers/compile-fixture'
import { partialProvisionPeer, provisionedWorkerRecord } from '../helpers/partial-provision-peer'

const execute = promisify(execFile)
let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/partial-provision-child.ts')
})
afterAll(async () => {
  await fixture?.dispose()
})

/** A supervisor process killed at `dies`, and the one that takes its run directory over. */
async function killedRun(
  dies: 'recorded' | 'unrecorded' | 'attempted',
  bounds: readonly number[],
  options?: Parameters<typeof partialProvisionPeer>[0],
) {
  const directory = await mkdtemp(join(tmpdir(), 'partial-provision-kill-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const peer = await partialProvisionPeer(options)
  onTestFinished(() => peer.close())
  const runDir = join(directory, 'run')
  const start = (phase: string) =>
    execute(process.execPath, [fixture.path, peer.url, runDir, phase, ...bounds.map(String)], {
      timeout: 90_000,
    })
  await expect(start(dies)).rejects.toMatchObject({ signal: 'SIGKILL' })
  const killed = await provisionedWorkerRecord(runDir)
  expect(killed.settled).toBeUndefined()
  return {
    peer,
    killed,
    takeOver: async () => {
      await start('never')
      return provisionedWorkerRecord(runDir)
    },
  }
}

const retirements = ({ nested }: Awaited<ReturnType<typeof provisionedWorkerRecord>>) =>
  nested.filter((event) => event.kind === 'execution-abandoned')

it.each([
  { bound: 'one attempt', bounds: [1], stop: 'terminal-error' },
  { bound: 'an authored cause ceiling of one', bounds: [4, 1], stop: 'repeated-failure' },
])(
  'a takeover after the retirement was recorded creates nothing more, under $bound',
  async ({ bounds, stop }) => {
    const { peer, killed, takeOver } = await killedRun('recorded', bounds)
    expect(retirements(killed)).toMatchObject([
      {
        pendingCause: 'request-rejected',
        outcome: 'stopped',
        final: { stop, refusal: { code: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED', status: 502 } },
      },
    ])
    expect(killed.attempts).toEqual([])
    expect(peer.outcomes).toEqual(['created'])

    const { nested, settled } = await takeOver()
    expect(peer.outcomes).toEqual(['created'])
    expect(peer.deletes).toEqual(['sandbox-1'])
    expect(peer.standing()).toEqual([])
    expect(nested.filter((event) => event.kind === 'execution-input')).toHaveLength(1)
    expect(settled, JSON.stringify(nested)).toMatchObject({
      status: 'down',
      infra: true,
      failure: {
        code: 'request-rejected',
        owner: 'platform',
        providerCode: 'PROFILE_FILES_MATERIALIZE_INTERRUPTED',
        providerStatus: 502,
      },
    })
  },
  240_000,
)

it('a takeover before the retirement was recorded resends the spent key and makes no box', async () => {
  const { peer, killed, takeOver } = await killedRun('unrecorded', [1])
  expect(retirements(killed)).toEqual([])

  const record = await takeOver()
  expect(new Set(peer.creates).size).toBe(1)
  expect(peer.outcomes, JSON.stringify(record.nested)).toEqual(['created', 'refused'])
  expect(peer.standing()).toEqual([])
  expect(retirements(record)).toMatchObject([
    { final: { stop: 'terminal-error', refusal: { code: 'CREATION_RESULT_UNAVAILABLE' } } },
  ])
  expect(record.settled, JSON.stringify(record.nested)).toMatchObject({
    status: 'down',
    failure: {
      code: 'request-rejected',
      providerCode: 'CREATION_RESULT_UNAVAILABLE',
      providerStatus: 409,
    },
  })
}, 240_000)

it('a takeover of a box whose delete failed replays that box and retires nothing', async () => {
  const { peer, killed, takeOver } = await killedRun('attempted', [1], { deleteFails: true })
  expect(peer.outcomes).toEqual(['created'])
  expect(retirements(killed)).toEqual([])

  const record = await takeOver()
  expect(new Set(peer.creates).size).toBe(1)
  expect(new Set(peer.outcomes.slice(1)), JSON.stringify(record.nested)).toEqual(
    new Set(['idempotent_replay']),
  )
  expect(peer.standing()).toEqual(['sandbox-1'])
  expect(retirements(record)).toEqual([])
}, 240_000)
