/**
 * A worker's question over the death of its process. The process is killed between the product's
 * hook, which shows the question to a person, and the coordination log, which a resumed run reads.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
import type {
  QuestionEscalationRecord,
  QuestionRecord,
} from '../../src/mcp/tools/coordination-questions'
import { compileFixture } from '../helpers/compile-fixture'
import { runFixtureProcess } from '../helpers/fixture-process'

const child = await compileFixture('tests/helpers/worker-question-child.ts')
afterAll(() => child.dispose())

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'worker-question-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const start = (phase: string) =>
  runFixtureProcess({
    args: [child.path, dir, phase],
    cwd: process.cwd(),
    signal: AbortSignal.timeout(60_000),
  })

async function killed(phase: 'shown' | 'unshown' | 'refused') {
  const { exitCode, stdout, stderr } = await start(phase)
  // A killed process has no exit code, and it never printed its report.
  expect({ exitCode, stdout }, stderr).toEqual({ exitCode: null, stdout: '' })
}

async function resumed(phase: 'next' | 'old' | 'refused-again' | 'held' | 'late') {
  const { exitCode, stdout, stderr } = await start(phase)
  expect(exitCode, stderr).toBe(0)
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as {
    replies: Record<string, unknown>[]
    questions: QuestionRecord[]
    rowsAfterEnd: number
  }
}

const rows = async <Row>(name: string): Promise<Row[]> => {
  const file = join(dir, name)
  if (!existsSync(file)) return []
  return (await readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row)
}
const shown = () => rows<{ id: string; question: string; eventId: string }>('shown.jsonl')
const logged = async () =>
  (
    await rows<{
      event: {
        type: string
        question: QuestionRecord
        call: { refused?: string }
        escalation: QuestionEscalationRecord
      }
    }>('coordination-log.jsonl')
  ).map(({ event }) => event)

it('gives an answer to the question that was shown, after a kill between hook and log', async () => {
  await killed('shown')
  const { questions } = await resumed('next')

  const decided = questions.filter(({ status }) => status === 'deferred')
  expect(decided.map(({ question }) => question)).toEqual(['Drop the staging database?'])
  expect(questions.map(({ question }) => question)).toEqual([
    'Drop the staging database?',
    'Publish the package?',
  ])
  expect(new Set(questions.map(({ id }) => id)).size).toBe(2)
  // The hook gets the undecided question again under the same event id, and the log holds it once.
  const prompts = await shown()
  expect(prompts.map(({ question }) => question)).toEqual([
    'Drop the staging database?',
    'Drop the staging database?',
    'Publish the package?',
  ])
  expect(prompts[1]).toEqual(prompts[0])
  expect((await logged()).filter(({ type }) => type === 'question')).toHaveLength(2)
}, 150_000)

it('shows a question after the restart when the process died before its hook did', async () => {
  await killed('unshown')
  expect(await shown()).toEqual([])
  await resumed('next')

  expect((await shown()).map(({ question }) => question)).toEqual([
    'Drop the staging database?',
    'Publish the package?',
  ])
}, 150_000)

it('answers an open question of an older log, and refuses the answer to another', async () => {
  await killed('shown')
  // The log as Runtime 17.0.3 wrote it, with a counted id.
  const log = join(dir, 'coordination-log.jsonl')
  const id = (await shown())[0]?.id ?? ''
  await writeFile(log, (await readFile(log, 'utf8')).replaceAll(id, 'worker-7:q0'))
  const { replies, questions } = await resumed('old')

  expect(replies[0]).toMatchObject({
    error: 'question-mismatch',
    question: { id: 'worker-7:q0', question: 'Drop the staging database?', status: 'escalated' },
  })
  expect(replies[1]).toMatchObject({ question: { id: 'worker-7:q0', status: 'deferred' } })
  expect(questions).toHaveLength(1)
  const calls = (await logged()).filter(({ type }) => type === 'tool-timing')
  const refusals = calls.flatMap(({ call }) => call.refused ?? [])
  expect(refusals).toEqual(['question-mismatch'])
}, 150_000)

it('runs to its end while the hook throws on a question, live and on the resume', async () => {
  await killed('refused')
  const { questions } = await resumed('refused-again')

  // Nobody was shown it, so it stays undecided, the manager sees it, and the log says why, although
  // the hook throws on that row too.
  expect(questions.map(({ question, status }) => [question, status])).toEqual([
    ['Drop the staging database?', 'escalated'],
  ])
  const untold = (await logged()).filter(({ type }) => type === 'escalation')
  expect(untold.map(({ escalation }) => escalation)).toMatchObject([
    {
      questionId: questions[0]?.id,
      delivered: false,
      reason: expect.stringContaining('the phone is unreachable'),
    },
  ])
}, 150_000)

it('starts a resumed run while its hook waits for the answer', async () => {
  await killed('shown')
  const { questions } = await resumed('held')
  expect(questions.map(({ question, status }) => [question, status])).toEqual([
    ['Drop the staging database?', 'deferred'],
  ])
}, 150_000)

it('leaves a finished run alone when a hook fails after it', async () => {
  await killed('shown')
  const { questions, rowsAfterEnd } = await resumed('late')
  expect(questions).toHaveLength(1)
  expect(rowsAfterEnd).toBe(0)
}, 150_000)
