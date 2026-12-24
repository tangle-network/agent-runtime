import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import { withdrawRunCancel } from '../../src/durable/run-cancel-withdrawal'
import { acquireRunDirectoryLock } from '../../src/durable/run-lock'
import {
  cancelRun,
  readRunCancellation,
  readRunCancelRequest,
} from '../../src/runtime/supervise/run-cancellation'
import { compileFixture } from '../helpers/compile-fixture'

const execute = promisify(execFile)
let fixture: Awaited<ReturnType<typeof compileFixture>>
beforeAll(async () => {
  fixture = await compileFixture('tests/helpers/withdrawn-stop-child.ts')
})
afterAll(async () => {
  await fixture?.dispose()
})

/** A run whose supervisor was killed after its lead's first turn, with a stop filed afterwards. */
async function stoppedAfterDeath() {
  const directory = await mkdtemp(join(tmpdir(), 'withdrawn-stop-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const runDir = join(directory, 'run')
  await expect(execute(process.execPath, [fixture.path, directory, 'killed'])).rejects.toMatchObject(
    { signal: 'SIGKILL' },
  )
  cancelRun(runDir, 'stop-1', { source: 'watchdog', operator: 'watchdog', reason: 'silent for 1h' })
  return {
    runDir,
    turns: async () =>
      (await readFile(join(directory, 'dispatches.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    next: async () =>
      JSON.parse((await execute(process.execPath, [fixture.path, directory, 'next'])).stdout),
  }
}

const by = { operator: 'operator', reason: 'nobody was left to apply it' }

it('a withdrawn stop leaves the run to continue in the same conversation', async () => {
  const run = await stoppedAfterDeath()
  const request = readRunCancelRequest(run.runDir)
  const [first] = await run.turns()

  await expect(withdrawRunCancel(run.runDir, 'another-stop', by)).rejects.toThrow("is 'stop-1'")
  const held = await acquireRunDirectoryLock(run.runDir, 'live-supervisor')
  await expect(withdrawRunCancel(run.runDir, 'stop-1', by)).rejects.toMatchObject({
    name: 'RunDirectoryLockedError',
  })
  await held.release()
  expect(readRunCancelRequest(run.runDir)).toEqual(request)

  const withdrawal = await withdrawRunCancel(run.runDir, 'stop-1', by)
  expect(withdrawal).toMatchObject({ ...by, request })
  expect(await withdrawRunCancel(run.runDir, 'stop-1', by)).toEqual(withdrawal)
  expect(readRunCancelRequest(run.runDir)).toBeUndefined()
  const [kept] = await readdir(join(run.runDir, 'cancellations/withdrawn/stop-1'))
  const aside = join(run.runDir, 'cancellations/withdrawn/stop-1', kept!, 'run.request.json')
  expect(JSON.parse(await readFile(aside, 'utf8'))).toEqual(request)

  expect(await run.next()).toMatchObject({ kind: 'winner' })
  const turns = await run.turns()
  expect(turns).toHaveLength(2)
  expect(turns[1]).toMatchObject({
    environmentId: first.environmentId,
    sessionId: first.sessionId,
  })
  expect(turns[1].executionId).not.toBe(first.executionId)
}, 120_000)

it('a stop nobody withdrew still ends the run at its next start, and stays', async () => {
  const run = await stoppedAfterDeath()
  expect(await run.next()).toMatchObject({ kind: 'no-winner' })
  expect(await run.turns()).toHaveLength(1)
  expect(readRunCancellation(run.runDir, 'stop-1')).toMatchObject({ effect: 'cancelled' })
  await expect(withdrawRunCancel(run.runDir, 'stop-1', by)).rejects.toThrow('has settled')
}, 120_000)
