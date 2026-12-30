// A gate answered after its process was killed: a real process, run directory and files. No model.

import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { readRunState } from '../../src/durable/run-state'
import { answerGate } from '../../src/runtime/supervise/graph-decisions'
import { runOwnerFlow, stepsRun } from '../integration/fixtures/owner-decision-flow'
import {
  asked,
  flowYaml,
  gateRows,
  journaled,
  place,
  until,
} from '../integration/fixtures/owner-decision-helpers'

it('runs the branches that do not need the answer, and follows one written while no process ran', async () => {
  const directory = await place(flowYaml())
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      fileURLToPath(new URL('../integration/fixtures/owner-decision-flow.ts', import.meta.url)),
      'hold',
      directory,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  )
  const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)))
  onTestFinished(() => void child.kill('SIGKILL'))
  // `index` waits for `docs`, so it runs only if the open gate does not hold the other branch.
  await until('the other branch settled beside the open gate', async () => {
    const events = await journaled(directory)
    const index = events.find((event) => event.kind === 'spawned' && event.label === 'index')
    return (
      asked(directory).length === 1 &&
      events.some((event) => event.kind === 'settled' && event.id === index?.id)
    )
  })
  const [open] = asked(directory)
  expect(open).toMatchObject({
    request: { gate: 'owner', visit: 1, question: 'Ship it?', choices: ['ship', 'hold'] },
  })
  expect(Object.keys(open?.request.evidence ?? {}).sort()).toEqual(['brief', 'build'])
  expect((await readRunState(join(directory, 'run')))?.awaitingGates).toEqual([open])
  const before = stepsRun(directory).sort()
  expect(before).toEqual(['brief', 'build', 'docs', 'index'])
  child.kill('SIGKILL')
  expect(await exited).toBe('SIGKILL')

  const visit = { runId: 'owner-decision', gate: 'owner', visit: 1 }
  const run = join(directory, 'run')
  await expect(
    answerGate(run, visit, { kind: 'choose', choice: 'maybe', by: 'owner' }),
  ).rejects.toThrow('choice is not one of ship, hold')
  await expect(
    answerGate(run, { ...visit, visit: 2 }, { kind: 'choose', choice: 'ship', by: 'owner' }),
  ).rejects.toThrow('has not asked')
  const yes = {
    kind: 'choose',
    choice: 'ship',
    by: 'owner',
    note: 'Ship, and tell support first.',
  } as const
  // Two channels deliver answers at once: one stands, and both senders learn which.
  const answers = await Promise.all([
    answerGate(run, visit, yes),
    answerGate(run, visit, { kind: 'choose', choice: 'hold', by: 'someone else' }),
  ])
  expect(answers.filter(({ accepted }) => accepted)).toHaveLength(1)
  expect(answers[0].answer).toEqual(answers[1].answer)
  expect(answers[0].answer.decision).toEqual(yes)
  expect((await answerGate(run, visit, yes)).accepted).toBe(true)

  let notified = 0
  const { result } = await runOwnerFlow(directory, async () => {
    notified += 1
    return undefined
  })
  expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
  // The recorded answer is followed without asking anyone again, and no settled step ran twice.
  expect(notified).toBe(0)
  expect(stepsRun(directory).sort()).toEqual([...before, 'ship', 'tell'].sort())
  const said = { choice: 'ship', by: 'owner', note: 'Ship, and tell support first.' }
  if (result.result.kind === 'winner')
    expect(result.result.out).toMatchObject({ tell: { task: { evidence: { owner: said } } } })
  expect(await gateRows(directory)).toEqual([said])
  expect((await readRunState(run))?.awaitingGates).toBeUndefined()
}, 120_000)
