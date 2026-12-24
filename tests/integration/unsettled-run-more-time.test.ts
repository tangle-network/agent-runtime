import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, onTestFinished } from 'vitest'
import { cancelRun } from '../../src/runtime/supervise/run-cancellation'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { Budget } from '../../src/runtime/supervise/types'

/*
 * A run whose process died before it settled, and whose deadline has since passed. A plain resume
 * can only settle it. An operator gives it more time under its own id, and changes nothing else.
 */

const execute = promisify(execFile)
const child = fileURLToPath(new URL('../helpers/unsettled-reopen-child.ts', import.meta.url))
const DEADLINE_MS = 20_000
const noDeadline: Budget = { maxIterations: 100, maxTokens: 10_000, maxUsd: 5 }
const recorded: Budget = { ...noDeadline, deadlineMs: DEADLINE_MS }
const operator = { operator: 'an-operator', reason: 'it needs more time', operationId: 'more-1' }

it('gives an unsettled run past its deadline more time, and changes no other limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'unsettled-run-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const at = (name: string) => join(root, name)
  const phase = async (name: string, input: object) =>
    JSON.parse(
      (
        await execute(process.execPath, [
          '--import',
          'tsx',
          child,
          JSON.stringify({ runDir: at(name), budget: recorded, usd: 1, ...input }),
        ])
      ).stdout,
    )
  const turns = async (name: string) =>
    (await readFile(`${at(name)}.turns`, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  const events = async (name: string) =>
    (await createFileRunContext(at(name)).journal.loadTree('unsettled-run')) ?? []
  const journal = (name: string) => readFile(join(at(name), 'spawn-journal.jsonl'), 'utf8')
  const lift = { reopen: { ...operator, budget: noDeadline } }

  await expect(phase('died', { crash: true })).rejects.toMatchObject({ signal: 'SIGKILL' })
  await expect(phase('spent', { crash: true, usd: 5 })).rejects.toMatchObject({ signal: 'SIGKILL' })
  // A lock belongs to the directory it was taken in, so a copy starts without one.
  const copy = (name: string) =>
    cp(at('died'), at(name), {
      recursive: true,
      filter: (path) => !path.endsWith('supervise.lock'),
    })
  await Promise.all([
    copy('plain'),
    copy('lifted'),
    copy('extended'),
    copy('outlasted'),
    copy('stopped'),
  ])
  await delay(DEADLINE_MS)

  // Its recorded deadline has passed, so a plain resume settles it with no turn.
  expect(await phase('plain', {})).toMatchObject({ kind: 'no-winner', reason: 'deadline' })
  expect(await turns('plain')).toEqual([])

  // Every other limit stays. A refusal writes nothing.
  const before = await journal('died')
  const extended = { ...recorded, deadlineMs: 3_600_000 }
  for (const [budget, refusal] of [
    [{ ...noDeadline, maxUsd: 50 }, /resume budget mismatch/u],
    [{ ...extended, maxUsd: 50 }, /resume budget mismatch/u],
    [{ maxIterations: 100, maxTokens: 10_000 }, /resume budget mismatch/u],
    [{ ...noDeadline, maxTokens: 20_000 }, /resume budget mismatch/u],
    [{ ...recorded, deadlineMs: DEADLINE_MS - 1 }, /only lift or extend its deadline/u],
    [recorded, /only lift or extend its deadline/u],
  ] as const)
    await expect(phase('died', { reopen: { ...operator, budget } })).rejects.toMatchObject({
      stderr: expect.stringMatching(refusal),
    })
  await expect(phase('died', { reopen: operator })).rejects.toMatchObject({
    stderr: expect.stringMatching(/nothing to reopen; resume it/u),
  })
  await expect(phase('died', { budget: noDeadline })).rejects.toMatchObject({
    stderr: expect.stringMatching(/resume budget mismatch/u),
  })
  expect(await journal('died')).toBe(before)

  // The operator's reopen gives the root another turn, and earlier spend still counts.
  expect(await phase('lifted', lift)).toEqual({ kind: 'winner', spent: { input: 200, usd: 2 } })
  const offered = await turns('lifted')
  expect(offered).toHaveLength(1)
  const rows = (await events('lifted')).filter((event) => event.kind === 'reopened')
  expect(rows).toEqual([
    expect.objectContaining({ ...operator, id: 'unsettled-run', budget: noDeadline, seq: 0 }),
  ])
  expect(rows[0]).not.toHaveProperty('prior')
  expect(existsSync(join(at('lifted'), 'settles'))).toBe(false)
  expect((await events('lifted')).find((event) => event.kind === 'spawned')).toMatchObject({
    budget: recorded,
  })
  expect(await phase('extended', { reopen: { ...operator, budget: extended } })).toMatchObject({
    kind: 'winner',
  })

  // The run's own agents cannot: no tool they are offered takes a reopen or an operator, and only
  // spawn_worker takes a deadline, its worker's.
  const keys = (value: unknown): string[] =>
    value !== null && typeof value === 'object'
      ? Object.entries(value).flatMap(([key, entry]) => [key, ...keys(entry)])
      : []
  const listed = JSON.parse(offered[0]!) as { tools: { name: string; inputSchema: unknown }[] }
  expect(listed.tools.map((tool) => tool.name)).toContain('submit_result')
  const taking = (word: RegExp) =>
    listed.tools
      .filter((tool) => [tool.name, ...keys(tool.inputSchema)].some((key) => word.test(key)))
      .map((tool) => tool.name)
  expect(taking(/reopen|operator/iu)).toEqual([])
  expect(taking(/deadline/iu)).toEqual(['spawn_worker'])
  // A worker given longer than its run has left ends with the run, at the run's own deadline.
  const startedAt = Date.parse((await events('outlasted'))[0]!.at)
  const deadlineMs = Date.now() - startedAt + 20_000
  const outlasted = await phase('outlasted', {
    reopen: { ...operator, budget: { ...recorded, deadlineMs } },
    worker: { maxIterations: 4, maxTokens: 1_000, maxUsd: 1, deadlineMs: 3_600_000 },
  })
  expect(outlasted).toMatchObject({ kind: 'no-winner', reason: 'deadline' })
  expect(Date.now()).toBeGreaterThanOrEqual(startedAt + deadlineMs)
  const spawned = (await events('outlasted')).filter((event) => event.kind === 'spawned')
  expect(spawned).toHaveLength(2)
  expect((await events('outlasted')).filter((event) => event.kind === 'reopened')).toHaveLength(1)

  // A stop a person asked for while the run was down still ends it.
  cancelRun(at('stopped'), 'stop-1', { operator: 'a-person', reason: 'stop it' })
  expect(await phase('stopped', lift)).toMatchObject({ kind: 'no-winner', reason: 'cancelled' })
  expect(await turns('stopped')).toEqual([])

  // A run whose money is gone still ends on that.
  const paid = (await turns('spent')).length
  expect(await phase('spent', lift)).toMatchObject({
    kind: 'no-winner',
    reason: 'budget-exhausted',
    spent: { usd: 5 },
  })
  expect(await turns('spent')).toHaveLength(paid)
}, 240_000)
