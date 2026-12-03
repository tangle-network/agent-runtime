import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'

const execute = promisify(execFile)
const helper = fileURLToPath(
  new URL('../helpers/reopened-driver-allowance-child.ts', import.meta.url),
)

it('preserves a stopped allowance across a crash and reopens only the cause the operator authorized', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'reopened-allowance-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const phase = (name: string) =>
    execute(process.execPath, ['--import', 'tsx', helper, directory, name])
  const dispatches = async () =>
    (await readFile(join(directory, 'dispatches.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

  await expect(phase('crash')).rejects.toMatchObject({ signal: 'SIGKILL' })
  const first = await dispatches()
  expect(first.map((row) => row.code)).toEqual([
    'provider_quota_exhausted',
    'rate_limit_error',
    'rate_limit_error',
  ])
  await phase('recover')
  expect(await dispatches()).toEqual(first)

  await phase('operator-1')
  await phase('operator-2')
  expect((await dispatches()).slice(first.length)).toEqual([
    { phase: 'operator-1', code: 'rate_limit_error' },
    { phase: 'operator-1', code: 'rate_limit_error' },
    { phase: 'operator-2', code: 'provider_quota_exhausted' },
  ])
  const journal = createFileRunContext(join(directory, 'run')).journal
  const events = (await journal.loadTree('reopened-allowance')) ?? []
  const reopens = events.flatMap((event) =>
    event.kind === 'reopened' ? [[event.operationId, event.operator]] : [],
  )
  expect(reopens).toEqual([
    ['operator-1', 'test-operator'],
    ['operator-2', 'test-operator'],
  ])
  const stops = events.flatMap((event) =>
    event.kind === 'driver-attempt' && event.record.stop === 'repeated-failure'
      ? [[event.record.cause, event.record.causeFailures]]
      : [],
  )
  expect(stops).toEqual([
    ['rate-limit', 2],
    ['rate-limit', 2],
    ['subscription-usage-limit', 2],
  ])
}, 120_000)
