/**
 * One process of a durable run whose worker asks and whose person answers from what the product's
 * hook showed. It stands on both sides of the crash in `tests/durability/worker-question.test.ts`.
 *
 * Usage: `worker-question-child.ts <dir> <phase>`
 *
 * `shown` dies inside the hook, after it showed the question. `unshown` dies there before it did.
 * `next` asks another question, and then gives the answer to the first one shown. `old` gives an
 * answer to `worker-7:q0`, first for another question and then for the one it names.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { QuestionRecord } from '../../src/mcp/tools/coordination-questions'
import type { ToolLoopChat } from '../../src/runtime/tool-loop'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'
import { superviseForTest } from './runtime-with-test-brain'

const [dir, phase] = process.argv.slice(2)
if (dir === undefined || phase === undefined) throw new Error('expected a directory and a phase')

const shownFile = join(dir, 'shown.jsonl')
const firstShown = () =>
  JSON.parse(readFileSync(shownFile, 'utf8').split('\n')[0] ?? '') as { id: string }

const call = (name: string, args: Record<string, unknown>) => ({
  toolCalls: [{ id: name, name, arguments: JSON.stringify(args) }],
  usage: { input: 10, output: 5 },
})
const ask = (question: string) => () =>
  call('ask_parent', {
    from: 'worker-7',
    level: 'worker',
    question,
    reason: 'only a person may decide it',
    urgency: 'blocks-step',
  })
const decide = (id: () => string, question?: string) => () =>
  call('answer_question', {
    questionId: id(),
    ...(question === undefined ? {} : { question }),
    deferReason: 'Not today.',
  })

const oldId = () => 'worker-7:q0'
const plans: Record<string, Array<() => ReturnType<typeof call>>> = {
  shown: [ask('Drop the staging database?')],
  unshown: [ask('Drop the staging database?')],
  next: [ask('Publish the package?'), decide(() => firstShown().id)],
  old: [decide(oldId, 'Publish the package?'), decide(oldId, 'Drop the staging database?')],
}
const steps = plans[phase]
if (steps === undefined) throw new Error(`unknown phase ${phase}`)

const replies: unknown[] = []
let questions: QuestionRecord[] = []
let turn = 0
const brain: ToolLoopChat = async (messages) => {
  const last = messages.at(-1)
  if (last?.role === 'tool' && turn > 0) replies.push(JSON.parse(String(last.content)))
  const step = steps[turn++]
  if (step !== undefined) return step()
  if (turn === steps.length + 1) return call('list_questions', {})
  questions = (replies.at(-1) as { questions: QuestionRecord[] }).questions
  return { toolCalls: [], content: 'done', usage: { input: 10, output: 5 } }
}

await superviseForTest(
  testAgentProfile('root', {
    harness: 'cli-base',
    tools: runtimeToolDeclarations('ask_parent', 'answer_question', 'list_questions'),
  }),
  'ask before anything that cannot be undone',
  {
    budget: { maxIterations: 40, maxTokens: 50_000 },
    makeWorkerAgent: () => {
      throw new Error('no worker is spawned here')
    },
    brain,
    runDir: dir,
    runId: 'worker-question',
    onCoordinationEvent: (_context, eventId, { event }) => {
      if (event.type !== 'question') return
      if (phase === 'unshown') process.kill(process.pid, 'SIGKILL')
      const { id, question } = event.question
      appendFileSync(shownFile, `${JSON.stringify({ id, question, eventId })}\n`)
      if (phase === 'shown') process.kill(process.pid, 'SIGKILL')
    },
  },
)
process.stdout.write(`${JSON.stringify({ replies, questions })}\n`)
