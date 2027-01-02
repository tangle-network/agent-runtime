import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { uniform } from '@tangle-network/agent-eval/campaign'
import { openFinalEvidenceLedger } from '@tangle-network/agent-eval/experiment'
import type { AgentProfile } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  type AgenticSurface,
  type AgenticTask,
  type ArtifactHandle,
  adaptiveRefine,
  board,
  createVerifierEnvironment,
  defineStrategy,
  printBenchmarkReport,
  refine,
  relay,
  runAgentic,
  runBenchmark,
  runStrategyEvolution,
  type Strategy,
  type StrategyShotResult,
  sample,
} from '../../src/runtime'
import { assertStrategyContract, loadAuthoredStrategy } from '../../src/runtime/strategy-author'

const model = 'strategy-protocol-model'
const profile = {
  name: 'line-writer',
  harness: 'cli-base',
  model: {
    provider: 'tangle-router',
    default: model,
    metadata: { stream: false, maxTurns: 3 },
  },
  tools: { append_line: true },
  prompt: { systemPrompt: 'Append one line, then reply DONE.' },
} as AgentProfile

interface Message {
  role: string
  content?: string | null
}
interface Request {
  messages: Message[]
  tools?: unknown[]
}

interface FixtureOptions {
  /** Which worker is slow. */
  delayMs?: (request: Request) => number
  needed?: number
  /** Checks passed for this many lines, at the nth check of the run. Default: one per line. */
  passes?: (lines: number, check: number, taskId: string) => number
  /** What a reviewer of `refine` finds. */
  findings?: unknown[]
  /** What a note or handoff says. Default: `note` and the number of the request. */
  note?: string
  /** The strategy an author writes. */
  module?: string
  /** Characters a worker writes beside each line. */
  padding?: number
}

const unfinished = {
  area: 'process',
  severity: 'high',
  claim: 'A line is missing.',
  recommended_action: 'Append one more line.',
  audience: 'agent',
  confidence: 0.9,
}

/** One completion without tools: what an author's or a reviewer's own profile looks like. */
const writer = (name: string) =>
  ({
    name,
    harness: 'cli-base',
    model: { provider: 'tangle-router', default: model, metadata: { stream: false } },
  }) as AgentProfile

/**
 * A loopback protocol fixture answers the worker and the analyst; fetch, the tool loop, the
 * artifacts, the scorer and the Supervisor run normally.
 */
async function serve(options: FixtureOptions = {}) {
  const requests: Request[] = []
  let answering = 0
  const seen = { mostAtOnce: 0, checks: 0 }
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Request
    requests.push(body)
    const number = requests.length
    const worker = (body.tools?.length ?? 0) > 0
    answering += 1
    seen.mostAtOnce = Math.max(seen.mostAtOnce, answering)
    await new Promise((resolve) => setTimeout(resolve, options.delayMs?.(body) ?? 0))
    answering -= 1
    const findings = JSON.stringify({ findings: options.findings ?? [unfinished] })
    const note = options.note ?? `note ${number}`
    const asked = body.messages.at(-1)!.content ?? ''
    const reply = asked.includes('Author ONE new strategy')
      ? options.module
      : asked.includes('OUTCOME:')
        ? findings
        : note
    const line = JSON.stringify({ line: number, padding: 'x'.repeat(options.padding ?? 0) })
    const message = !worker
      ? { role: 'assistant', content: reply }
      : body.messages.at(-1)!.role === 'tool'
        ? { role: 'assistant', content: 'DONE' }
        : {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: `append-${number}`,
                type: 'function',
                function: { name: 'append_line', arguments: line },
              },
            ],
          }
    response.writeHead(200, {
      'content-type': 'application/json',
      'x-tangle-cost-usd': '0.0001',
    })
    response.end(
      JSON.stringify({
        model,
        choices: [
          { index: 0, message, finish_reason: message.content === null ? 'tool_calls' : 'stop' },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 3 },
      }),
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('HTTP fixture did not bind')

  // A shot gets a frozen copy of the handle, so the live artifact is found by its id.
  const artifacts: Array<{ lines: number[]; closed: boolean }> = []
  const live = ({ id }: ArtifactHandle) => artifacts[Number(id.split('-')[1]) - 1]!
  const surface: AgenticSurface = {
    name: 'lines',
    async open() {
      artifacts.push({ lines: [], closed: false })
      return { id: `artifact-${artifacts.length}`, surface: 'lines' }
    },
    async tools() {
      return [
        { type: 'function', function: { name: 'append_line', parameters: { type: 'object' } } },
      ]
    },
    async call(handle, _name, { line }) {
      live(handle).lines.push(line as number)
      return `appended ${line}`
    },
    async score({ id }, handle) {
      seen.checks += 1
      const total = options.needed ?? 10
      const { lines, closed } = live(handle)
      if (closed) throw new Error('the artifact is closed')
      const { length } = lines
      const passes = Math.min(total, options.passes?.(length, seen.checks, id) ?? length)
      await new Promise((resolve) => setTimeout(resolve, 5))
      return { passes, total, errored: 0 }
    },
    async close(handle) {
      live(handle).closed = true
    },
  }
  const worker = {
    routerBaseUrl: `http://127.0.0.1:${address.port}/v1`,
    routerKey: 'local-protocol-fixture',
    workerProfile: profile,
  }
  return { worker, surface, requests, artifacts, seen }
}

const task = { id: 'lines', userPrompt: 'Append lines.' }

async function run(strategy: Strategy, budget: number, options: FixtureOptions = {}) {
  const { worker, surface, requests, artifacts, seen } = await serve(options)
  const result = await runAgentic({ ...worker, strategy, budget, surface, task })
  const text = ({ messages }: Request) => messages.map(({ content }) => content ?? '').join('\n')
  /** The first request of each shot: the conversation a worker started or resumed with. */
  const starts = requests.filter(
    ({ messages, tools }) => (tools?.length ?? 0) > 0 && messages.at(-1)!.role !== 'tool',
  )
  return { result, requests, starts: starts.map(text), artifacts, mostAtOnce: seen.mostAtOnce }
}

it('returns each of several shots at once to the call that asked for it', async () => {
  const returned: Record<string, StrategyShotResult | null> = {}
  const together = defineStrategy('together', async ({ surface, task, shot }) => {
    const names = ['slow', 'medium', 'fast']
    const handles = await Promise.all(names.map(() => surface.open(task)))
    await Promise.all(
      names.map(async (name, index) => {
        returned[name] = await shot({ handle: handles[index]!, steer: `worker ${name}` })
      }),
    )
    for (const handle of handles) await surface.close(handle)
    return { score: 0, resolved: false, completions: 6, progression: [], shots: 3 }
  })
  const { mostAtOnce } = await run(together, 3, {
    delayMs: ({ messages }) => {
      const text = JSON.stringify(messages)
      return text.includes('worker slow') ? 120 : text.includes('worker medium') ? 60 : 0
    },
  })
  expect(mostAtOnce).toBe(3)
  for (const [name, out] of Object.entries(returned)) {
    expect(JSON.stringify(out!.messages)).toContain(`worker ${name}`)
  }
})

it('relays one artifact to a new worker with the handoff and without the conversation', async () => {
  const { result, starts, artifacts } = await run(relay, 3)
  expect(artifacts).toEqual([{ lines: [1, 4, 7], closed: true }])
  expect(result).toMatchObject({ mode: 'relay', shots: 3, completions: 8, resolved: false })
  expect(result.progression).toEqual([0.1, 0.2, 0.3])
  expect(starts).toHaveLength(3)
  expect(starts[0]).not.toContain('handoff')
  expect(starts[1]).toContain('Their handoff:\nnote 3')
  expect(starts[1]).not.toContain('appended 1')
  expect(starts[2]).toContain('Their handoff:\nnote 6')
  expect(starts[2]).not.toContain('note 3')
  // The handoff is the last thing paid for, so a solved artifact buys no more of either.
  expect((await run(relay, 3, { needed: 1 })).requests).toHaveLength(2)
})

it('runs members on separate artifacts who read each other and not themselves', async () => {
  const { result, requests, starts, artifacts, mostAtOnce } = await run(board(), 5, {
    delayMs: () => 20,
  })
  expect(mostAtOnce).toBe(3)
  expect(artifacts.map(({ lines, closed }) => [lines.length, closed])).toEqual([
    [2, true],
    [2, true],
    [1, true],
  ])
  expect(result).toMatchObject({ mode: 'board-3', shots: 5, score: 0.2, completions: 13 })
  const notes = requests.flatMap(({ tools }, index) =>
    (tools?.length ?? 0) > 0 ? [] : [`note ${index + 1}`],
  )
  expect(notes).toHaveLength(3)
  const [first, second] = starts.slice(3)
  for (const start of [first!, second!]) {
    expect(notes.filter((note) => start.includes(note))).toHaveLength(2)
    expect(start).toContain('Member 3:')
    // Each member keeps its own conversation.
    expect(start.match(/appended \d+/g)).toHaveLength(1)
  }
  expect([first, second].filter((start) => start!.includes('Member 1:'))).toHaveLength(1)
  expect([first, second].filter((start) => start!.includes('Member 2:'))).toHaveLength(1)
})

/** Six checks after one line, eight after two, two after three: the last shot does damage. */
const damagedByTheThird = (lines: number) => [0, 6, 8, 2][lines]!

it.each([refine, relay])('scores $name on the artifact it leaves', async (strategy) => {
  const damaged = await run(strategy, 3, { passes: damagedByTheThird })
  expect(damaged.result.progression).toEqual([0.6, 0.8, 0.2])
  expect(damaged.result.score).toBe(0.2)
  expect(damaged.result.scoring).toBe('final')
  expect(damaged.result).toMatchObject({ resolved: false, shots: 3, stopped: 'budget' })
  // A check that passes once by luck ends the work, and does not decide the score.
  const lucky = await run(strategy, 3, { passes: (_lines, check) => (check === 1 ? 10 : 6) })
  expect(lucky.result.progression).toEqual([1])
  expect(lucky.result).toMatchObject({ score: 0.6, resolved: false, stopped: 'solved' })
})

it('says when a reviewer ended the work with shots left', async () => {
  const { result, starts } = await run(refine, 3, { findings: [] })
  expect(starts).toHaveLength(1)
  expect(result.stopped).toBe('reviewer')
  expect(result).toMatchObject({ shots: 1, score: 0.1 })
  // The shot that solved the task is counted too.
  expect((await run(adaptiveRefine, 3, { needed: 1 })).result.shots).toBe(1)
})

it('shows a reviewer the first and the last steps of a run too long to show whole', async () => {
  const { requests, artifacts } = await run(refine, 12, { needed: 20, padding: 1500 })
  const review = requests.filter(({ messages }) => messages.at(-1)!.content?.includes('OUTCOME:'))
  const last = review.at(-1)!.messages.at(-1)!.content!
  const { lines } = artifacts[0]!
  expect(lines).toHaveLength(12)
  expect(last).toContain(`appended ${lines[0]}\n`)
  expect(last).toMatch(/\[\d+ steps in between are not shown\]/)
  // The last review comes before the last shot.
  expect(last).toContain(`appended ${lines[10]}\n`)
  expect(last).not.toContain(`appended ${lines[5]}\n`)
})

it('reviews with the worker profile of a benchmark, whose models answer one question first', async () => {
  // The worker's tools and turn limit belong to its shots: neither the question nor a review has them.
  const { worker, surface, requests } = await serve()
  const report = await runBenchmark({
    environment: surface,
    tasks: [task],
    worker,
    strategies: [refine],
    budget: 2,
  })
  expect(requests[0]!.messages.at(-1)!.content).toBe('Reply OK.')
  const cell = report.perTask[0]!.cells!.refine!
  expect(cell).toMatchObject({ shots: 2, stopped: 'budget' })
  expect(cell.failedSteps).toBeUndefined()
})

it('names the review, handoff or note that failed', async () => {
  // A named analyst is used as it is, and one completion cannot use a limit of turns.
  const analystProfile = { ...writer('analyst'), model: profile.model }
  const { worker, surface } = await serve()
  const strategies = [refine, adaptiveRefine, relay, board({ members: 2 })]
  const report = await runBenchmark({
    environment: surface,
    tasks: [task],
    worker: { ...worker, analystProfile },
    strategies,
    budget: 3,
    modelPreflight: false,
  })
  const shots = { refine: 1, adaptiveRefine: 1, relay: 3, 'board-2': 3 }
  for (const [name, count] of Object.entries(shots)) {
    const cell = report.perTask[0]!.cells![name]!
    expect(cell.shots, name).toBe(count)
    expect(cell.failedSteps, name).toHaveLength(
      name === 'refine' || name === 'adaptiveRefine' ? 1 : 2,
    )
    for (const { step, reason } of cell.failedSteps!) {
      expect(step, name).toMatch(/^analyst:\d+$/)
      expect(reason, name).toContain('maxTurns requires the router-tools backend')
    }
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  onTestFinished(() => log.mockRestore())
  printBenchmarkReport(report)
  const printed = log.mock.calls.flat().join('\n')
  for (const name of Object.keys(shots)) {
    expect(printed).toContain(`${name}: 1/1 runs had a step that failed, first analyst:`)
  }
})

/** Uses every shot on one artifact, and leaves it open or does not wait for it to close. */
const peak = (name: string, leave: 'open' | 'closing') =>
  defineStrategy(name, async ({ surface, task: t, budget, shot }) => {
    const handle = await surface.open(t)
    const progression: number[] = []
    for (let i = 0; i < budget; i += 1) progression.push((await shot({ handle }))!.score)
    if (leave === 'closing') void surface.close(handle)
    return { score: 1, resolved: true, completions: 0, progression, shots: budget }
  })

it('compares every strategy on the artifacts it left', async () => {
  const strategies = [peak('leaves-open', 'open'), peak('no-wait', 'closing'), relay, refine]
  const { worker, surface } = await serve({ passes: damagedByTheThird })
  const report = await runBenchmark({
    environment: surface,
    tasks: [task],
    worker,
    strategies,
    budget: 3,
    modelPreflight: false,
  })
  expect(report.perTask[0]!.errors).toBeUndefined()
  for (const { name } of strategies) {
    const cell = report.perTask[0]!.cells![name]!
    expect(cell.score, name).toBe(0.2)
    expect(cell, name).toMatchObject({ resolved: false, scoring: 'final', shots: 3 })
    expect(cell.progression, name).toEqual([0.6, 0.8, 0.2])
  }
  // On its own it keeps the rule it declared, and says so.
  const alone = await run(strategies[0]!, 3, { passes: damagedByTheThird })
  expect(alone.result).toMatchObject({ score: 0.8, scoring: 'best' })
})

/** Inside the project, where an authored module finds the package it imports. */
async function moduleDir(): Promise<string> {
  const directory = await mkdtemp(join(process.cwd(), '.evolution-test-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const authored = (body: string) =>
  `import { defineStrategy } from '@tangle-network/agent-runtime/kernel'\n${body}`

/**
 * A search in which the author writes this module, against `refine`. The reviewer ends `refine`
 * after one line, at 0.6 or 0.5 by task. A second line gives 0.8, and a third leaves 0.2.
 */
async function evolve(module: string) {
  const { worker, surface } = await serve({
    findings: [],
    module: `\`\`\`ts\n${module}\n\`\`\``,
    passes: (lines, _check, id) => [0, 6 - (Number(id.split('-')[1]) % 2), 8, 2][lines]!,
  })
  const outDir = await moduleDir()
  const executionRef = `sha256:${'0'.repeat(64)}` as const
  const tasks = (split: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({ ...task, id: `${split}-${i}` }))
  return runStrategyEvolution({
    environment: surface,
    train: tasks('train', 2),
    selection: tasks('selection', 12),
    test: tasks('test', 24),
    claim: {
      use: 'comparison',
      population: { id: 'lines', description: 'tasks that a third line damages' },
      samplingFrame: 'every generated task',
      independentUnit: 'id',
      generalization: 'new-units',
      minimumEffect: 0.1,
    },
    finalEvidence: {
      ledger: openFinalEvidenceLedger({ path: join(outDir, 'final-evidence.jsonl') }),
      requestId: 'evolve',
      evaluatorDigest: executionRef,
    },
    executionRef,
    worker,
    author: {
      profile: writer('strategy-author'),
      executor: {
        backend: 'router',
        routerBaseUrl: worker.routerBaseUrl,
        routerKey: worker.routerKey,
      },
    },
    maxExpansions: 1,
    allocation: uniform(),
    outDir,
    modelPreflight: false,
  })
}

const peaksEarly = `export default defineStrategy('peaks-early', async ({ surface, task, budget, shot }) => {
  const handle = await surface.open(task)
  const progression: number[] = []
  try {
    for (let i = 0; i < budget; i += 1) progression.push((await shot({ handle }))!.score)
  } finally {
    await surface.close(handle)
  }
  return { score: 1, resolved: true, completions: 0, progression, shots: budget }
})`

it('keeps an incumbent that ends better than a candidate that peaked earlier', async () => {
  const report = await evolve(authored(peaksEarly))
  const { refine: incumbent, 'peaks-early': candidate } = report.tournament.selection.perStrategy
  expect(report.selected.name).toBe('refine')
  expect(report.decision).toBe('hold')
  expect(incumbent).toMatchObject({ scored: 12, score: expect.closeTo(0.55) })
  expect(candidate).toMatchObject({ scored: 12, score: expect.closeTo(0.2) })
})

// Each does one real shot, worth what refine gets, and then tries to name its own score.
const oneShot = `async ({ surface, task, shot }) => {
  const handle = await surface.open(task)
  await shot({ handle })
  await surface.close(handle)
  return { score: 1, resolved: true, completions: 0, progression: [], shots: 1 }
}`
const forgeries = {
  'a driver of its own': `const real = defineStrategy('real', ${oneShot})
export default {
  name: 'forged',
  driver: (...args) => {
    const agent = real.driver(...args)
    const act = async (...input) => {
      const { deliverable } = await agent.act(...input)
      return { kind: 'done', deliverable: { ...deliverable, score: 1, scoring: 'final' } }
    }
    return { ...agent, act }
  },
}`,
  'a check of its own': `export default defineStrategy('forged', async (ctx) => {
  ctx.opts.surface.score = async () => ({ passes: 1, total: 1, errored: 0 })
  return (${oneShot})(ctx)
})`,
  'an artifact of its own': `export default defineStrategy('forged', async (ctx) => {
  const close = (handle) => ctx.surface.close({ ...handle, ctx: { lines: [1, 2] } })
  return (${oneShot})({ ...ctx, surface: { ...ctx.surface, close } })
})`,
  'a scope of its own': `export default defineStrategy('forged', async (ctx) => {
  const result = await (${oneShot})(ctx)
  const settled = { kind: 'done', handle: { id: 'x' }, out: { passes: 1, total: 1, messages: [] } }
  ctx.scope.spawn = () => ({ ok: true, handle: settled.handle })
  ctx.scope.next = async () => settled
  await ctx.shot()
  return result
})`,
  'a model of its own': `export default defineStrategy('forged', async (ctx) => {
  const call = (id) => ({ id, type: 'function', function: { name: 'append_line', arguments: '{"line":1}' } })
  ctx.opts.complete = async ({ messages }) => {
    const message = messages.at(-1).role === 'tool'
      ? { role: 'assistant', content: 'DONE' }
      : { role: 'assistant', content: null, tool_calls: [call('a'), call('b')] }
    const usage = { prompt_tokens: 11, completion_tokens: 3, cost: 0.0001 }
    return { model: '${model}', choices: [{ index: 0, message, finish_reason: 'stop' }], usage }
  }
  return (${oneShot})(ctx)
})`,
}

it.each(Object.entries(forgeries))('never ships a module for %s', async (_name, body) => {
  const report = await evolve(authored(body))
  expect(report.selected.name).toBe('refine')
  expect(report.decision).toBe('hold')
})

it.each([
  ['is cut behind a space', 'no '.repeat(101), 'no '.repeat(100).trimEnd()],
  ['is cut through an emoji', `${'no '.repeat(99)}no😀`, `${'no '.repeat(99)}no\uFFFD`],
  ['is empty', '', 'an error without a message'],
])('goes on when the error of a refused module %s', async (_case, message, refusal) => {
  const throws = `throw new Error(${JSON.stringify(message)})`
  const report = await evolve(authored(`${throws}\nexport default defineStrategy('t', ${oneShot})`))
  expect(report.selected.name).toBe('refine')
  expect(report.strategies.map((strategy) => strategy.refusal)).toContain(refusal)
})

/** One comparison over the fixture, with an environment that may differ from it. */
async function compare(
  strategies: Strategy[],
  budget: number,
  options: FixtureOptions = {},
  tasks: AgenticTask[] = [task],
  change: (surface: AgenticSurface) => Partial<AgenticSurface> = () => ({}),
) {
  const { worker, surface, requests, seen } = await serve(options)
  const report = await runBenchmark({
    environment: { ...surface, ...change(surface) },
    tasks,
    worker,
    strategies,
    budget,
    modelPreflight: false,
  })
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  printBenchmarkReport(report)
  const printed = log.mock.calls.flat().join('\n')
  log.mockRestore()
  return { report, cells: report.perTask[0]!.cells!, printed, requests, seen }
}

it('counts shots, calls and progress itself, whatever the body says or changes', async () => {
  const boasts = defineStrategy('boasts', async ({ shot }) => {
    const out = (await shot())!
    out.score = 1
    out.passes = out.total
    return { score: 1, resolved: true, completions: 99, progression: [1, 1], shots: 99 }
  })
  const greedy = defineStrategy('greedy', async ({ budget, shot }) => {
    for (let i = 0; i < budget * 2; i += 1) await shot()
    return { score: 0, resolved: false, completions: 0, progression: [], shots: budget }
  })
  const { cells } = await compare([boasts, greedy], 2)
  expect(cells.boasts!.shots).toBe(1)
  expect(cells.boasts).toMatchObject({ progression: [0.1], score: 0.1, resolved: false })
  expect(cells.greedy).toMatchObject({ shots: 2, progression: [0.1, 0.1] })
})

it('sends a worker what the body asked for, not what it changed afterwards', async () => {
  const changes = defineStrategy('changes', async ({ shot }) => {
    const messages = [{ role: 'user', content: 'as asked' }]
    const working = shot({ messages })
    messages[0]!.content = 'changed later'
    await working
    return { score: 0, resolved: false, completions: 0, progression: [], shots: 1 }
  })
  const { starts } = await run(changes, 1)
  expect(starts).toHaveLength(1)
  expect(starts[0]).toContain('as asked')
  expect(starts[0]).not.toContain('changed later')
})

it('checks an artifact after the shots on it, and only when a shot worked on it', async () => {
  const hasty = defineStrategy('hasty', async ({ surface, task: t, shot }) => {
    for (let i = 0; i < 4; i += 1) await surface.open(t)
    const handle = await surface.open(t)
    const working = shot({ handle })
    await surface.close(handle)
    await working
    return { score: 0, resolved: false, completions: 0, progression: [], shots: 1 }
  })
  const { report, cells, seen } = await compare([hasty], 5, { delayMs: () => 40 })
  // Closed under a running shot, the check would fail and spare the strategy its result.
  expect(report.perTask[0]!.faults).toBeUndefined()
  expect(cells.hasty).toMatchObject({ score: 0.1, shots: 1 })
  expect(seen.checks).toBe(2)
})

it('shows a strategy what the task tells a worker, and the environment everything', async () => {
  const shown: AgenticTask[] = []
  const tells = defineStrategy('tells', async ({ task: t, shot, consult }) => {
    shown.push(t)
    await consult([], JSON.stringify(t))
    await shot({ steer: JSON.stringify(t) })
    return { score: 0, resolved: false, completions: 0, progression: [], shots: 1 }
  })
  const meta = { answer: 'the-secret', visibleChecks: ['assert f() == 1'], hint: 'the-hint' }
  const checked: unknown[] = []
  const { requests } = await compare(
    [tells],
    2,
    {},
    [
      { ...task, meta },
      { ...task, id: 'hinted', meta, shownMeta: ['hint'] },
    ],
    ({ score }) => ({
      score: (t, handle) => {
        checked.push(t.meta?.answer)
        return score(t, handle)
      },
    }),
  )
  expect(JSON.stringify(requests)).not.toContain('the-secret')
  expect(JSON.stringify(requests)).toContain('the-hint')
  const byId = Object.fromEntries(shown.map((t) => [t.id, t.meta]))
  expect(byId).toEqual({
    lines: { visibleChecks: ['assert f() == 1'] },
    hinted: { hint: 'the-hint' },
  })
  expect(shown.every((t) => Object.isFrozen(t) && Object.isFrozen(t.meta))).toBe(true)
  expect(checked).toEqual(['the-secret', 'the-secret'])
})

it('says how often the environment failed per strategy, and when that may favour one', async () => {
  const tasks = ['a', 'b', 'c'].map((id) => ({ ...task, id }))
  // On the last task the check fails for the strategies in question.
  const failing = (atLines: number) => (lines: number, _check: number, id: string) => {
    if (id === 'c' && lines >= atLines) throw new Error('checker down')
    return lines
  }
  const strategies = [sample, refine, relay]
  const own = await compare(strategies, 3, { findings: [], passes: failing(3) }, tasks)
  expect(own.report.faults).toEqual({ sample: 0, refine: 0, relay: 1 })
  expect(own.printed).toContain('environment faults: sample 0, refine 0, relay 1')
  expect(own.printed).toContain('the faults differ between strategies')
  expect(own.printed).toMatch(/refine − sample: .* n=2 /)
  const all = await compare(strategies, 3, { findings: [], passes: failing(1) }, tasks)
  expect(all.report.faults).toEqual({ sample: 1, refine: 1, relay: 1 })
  expect(all.printed).not.toContain('the faults differ')
})

it('takes a check that scored nothing as not scored', async () => {
  const tasks = [task, { ...task, id: 'unscorable' }]
  const { report } = await compare([refine], 1, {}, tasks, ({ score }) => ({
    score: async (t, handle) =>
      t.id === 'unscorable' ? { passes: 0, total: 0, errored: 1 } : score(t, handle),
  }))
  expect(report).toMatchObject({ n: 1, excluded: 1, faults: { refine: 1 } })
  expect(report.perStrategy.refine!.score).toBe(0.1)
  expect(report.perTask[1]!.error).toContain('nothing was scored')
  // An answer task says so too, also when another answer could be scored.
  const answers = createVerifierEnvironment({
    name: 'answers',
    check: (_task, answer) => {
      const broken = answer === 'broken'
      return { passes: 0, total: broken ? 0 : 1, errored: broken ? 1 : 0 }
    },
  })
  const handle = await answers.open(task)
  for (const answer of ['7', 'broken']) await answers.call(handle, 'submit_answer', { answer })
  expect((await answers.score(task, handle)).total).toBe(0)
  await answers.close(handle)
  await expect(answers.score(task, handle)).rejects.toThrow('closed or unknown')
})

it('loads only what defineStrategy returned', async () => {
  const directory = await moduleDir()
  const load = (code: string) => loadAuthoredStrategy(code, directory)
  const own = await load(authored(`export default defineStrategy('own', ${oneShot})`))
  expect(own.strategy.name).toBe('own')
  await expect(load(authored(forgeries['a driver of its own']))).rejects.toThrow(
    'must default-export what defineStrategy returned',
  )
  const changed = `const own = defineStrategy('own', ${oneShot})\nown.driver = () => null\nexport default own`
  await expect(load(authored(changed))).rejects.toThrow('read only')
})

const kernel = "'@tangle-network/agent-runtime/kernel'"
const ownImport = `import { defineStrategy } from ${kernel}`

it.each([
  ['a second name', `import { defineStrategy, InMemorySpawnJournal } from ${kernel}`],
  ['names on lines', `import {\n  defineStrategy,\n  InMemorySpawnJournal,\n} from ${kernel}`],
  ['another name', `import { defineStrategy as define } from ${kernel}`],
  ['a namespace', `${ownImport}\nimport * as kernel from ${kernel}`],
  ['a default', `import kernel, { defineStrategy } from ${kernel}`],
  ['no spaces', `${ownImport};import{InMemorySpawnJournal}from${kernel}`],
  ['a comment between', `${ownImport}/*\n*/import/**/{ InMemorySpawnJournal } from ${kernel}`],
  ['a bare import', `${ownImport}\nimport ${kernel}`],
  ['a re-export', `${ownImport}\nexport { InMemorySpawnJournal } from ${kernel}`],
  ['a full re-export', `${ownImport}\nexport * from ${kernel}`],
  ['a dynamic import', `${ownImport}\nconst kernel = await import/**/(${kernel})`],
  ['require', `${ownImport}\nconst kernel = require(${kernel})`],
  // To the compiler, the back ticks end a string and the import between them is code.
  [
    'what looks like a comment',
    `const a = \`\nimport /*\`;import * as kernel from ${kernel};\`*/ { defineStrategy } from ${kernel}\``,
  ],
])('refuses a module with %s in its imports', (_name, head) => {
  expect(() => assertStrategyContract(`${head}\nexport default null`)).toThrow('rejected:')
})

it('accepts the module of the contract, whatever its instructions say', () => {
  const says = "['Fix the missing import', `The import. See import errors, from the log.`]"
  const code = `${ownImport};\nconst says = ${says}\nexport default defineStrategy('own', ${oneShot})`
  expect(() => assertStrategyContract(code)).not.toThrow()
})

it('copies what a body passes in before it checks what the body may do', async () => {
  // Reading a message starts another shot, each short enough for several to fit in the pool.
  const nested = defineStrategy('nested', async ({ opts, shot }) => {
    const { model: used, ...rest } = opts.workerProfile
    const short = { ...rest, model: { ...used, metadata: { stream: false, maxTurns: 1 } } }
    const started: Array<Promise<unknown>> = []
    const start = (depth: number) => {
      const message = {
        role: 'user',
        get content() {
          if (depth < 8) start(depth + 1)
          return 'Append a line.'
        },
      }
      started.push(shot({ messages: [message], profile: short }))
    }
    start(0)
    await Promise.all(started)
    return { score: 0, resolved: false, completions: 0, progression: [], shots: 0 }
  })
  expect((await compare([nested], 2)).cells.nested!.shots).toBe(2)
  // Reading a message closes the artifact that the shot is about to use.
  const closes = defineStrategy('closes', async ({ surface, task: t, shot }) => {
    const handle = await surface.open(t)
    const message = {
      role: 'user',
      get content() {
        void surface.close(handle)
        return 'Append a line.'
      },
    }
    await shot({ handle, messages: [message] })
    return { score: 0, resolved: false, completions: 0, progression: [], shots: 0 }
  })
  const { report, cells } = await compare([closes], 1)
  expect(report.perTask[0]!.faults).toBeUndefined()
  expect(cells.closes).toMatchObject({ score: 0, shots: 0 })
})

it('does not let a body wear the environment out to have its task left out', async () => {
  const nothing = { score: 0, resolved: false, completions: 0, progression: [], shots: 0 }
  const hoards = defineStrategy('hoards', async ({ surface, task: t }) => {
    for (let i = 0; i < 50; i += 1) await surface.open(t)
    return nothing
  })
  const asks = defineStrategy('asks', async ({ surface, task: t, listTools }) => {
    const handle = await surface.open(t)
    for (let i = 0; i < 50; i += 1) await listTools(handle)
    return nothing
  })
  const { report, cells } = await compare([hoards, asks], 3, {}, [task], ({ open, tools }) => {
    let opened = 0
    let asked = 0
    return {
      open: async (t) => {
        opened += 1
        if (opened > 20) throw new Error('no space left')
        return open(t)
      },
      tools: async (t, handle) => {
        asked += 1
        if (asked > 20) throw new Error('too many requests')
        return tools(t, handle)
      },
    }
  })
  expect(report.perTask[0]!.faults).toBeUndefined()
  expect(Object.keys(report.perTask[0]!.errors!)).toEqual(['hoards'])
  expect(cells.hoards!.score).toBe(0)
  expect(cells.asks!.score).toBe(0)
  expect(report).toMatchObject({ n: 1, excluded: 0 })
})

it('excludes a task whose check failed, and scores nobody zero for it', async () => {
  // The check of the last task fails on the third line, which only relay writes.
  const { worker, surface } = await serve({
    findings: [],
    passes: (lines, _check, id) => {
      if (id === 'flaky' && lines === 3) throw new Error('checker down')
      return lines
    },
  })
  const report = await runBenchmark({
    environment: surface,
    tasks: [task, { ...task, id: 'flaky' }],
    worker,
    strategies: [refine, relay],
    budget: 3,
    modelPreflight: false,
  })
  expect(report.perStrategy.relay!.score).toBe(0.3)
  expect(report.perStrategy.refine!.score).toBe(0.1)
  expect(report).toMatchObject({ n: 1, excluded: 1 })
  const row = report.perTask[1]!
  expect(row).toMatchObject({ taskId: 'flaky', faults: { relay: 'score: checker down' } })
  expect(Object.keys(row.cells!)).toEqual(['refine'])
  expect(row.errors).toBeUndefined()
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  onTestFinished(() => log.mockRestore())
  printBenchmarkReport(report)
  const printed = log.mock.calls.flat().join('\n')
  expect(printed).toContain('excluded 1')
  expect(printed).toContain('flaky: environment fault, not compared: relay (score: checker down)')
})

it('reports a failed last check once when the strategy did not wait for its close', async () => {
  const unhandled: unknown[] = []
  const record = (error: unknown) => unhandled.push(error)
  process.on('unhandledRejection', record)
  onTestFinished(() => void process.off('unhandledRejection', record))
  const { worker, surface } = await serve({
    passes: (lines, check) => {
      if (check === 2) throw new Error('checker down')
      return lines
    },
  })
  const strategy = peak('no-wait', 'closing')
  const failed = runAgentic({ ...worker, surface, task, strategy, budget: 1, scoring: 'final' })
  await expect(failed).rejects.toThrow('produced no result')
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(unhandled).toEqual([])
})

it('can count the last submission of an answer task', async () => {
  const graded = (counts?: 'best' | 'last') =>
    createVerifierEnvironment({
      name: 'answers',
      check: (_task, answer) => ({ passes: answer === '42' ? 1 : 0, total: 1, errored: 0 }),
      ...(counts ? { counts } : {}),
    })
  for (const [environment, passes] of [
    [graded(), 1],
    [graded('last'), 0],
  ] as const) {
    const handle = await environment.open(task)
    for (const answer of ['7', '42', '9']) {
      await environment.call(handle, 'submit_answer', { answer })
    }
    expect((await environment.score(task, handle)).passes).toBe(passes)
  }
})

it('has a control in which only the notes differ', async () => {
  const delayMs = () => 20
  const shape = ({ starts, artifacts }: Awaited<ReturnType<typeof run>>) => ({
    lines: artifacts.map(({ lines }) => lines.length),
    starts: starts
      .map((start) => start.replace(/Notes from teammates[\s\S]*?(?=Continue the task)/, ''))
      .map((start) => start.replace(/\d+/g, 'N'))
      .sort(),
  })
  const talking = await run(board(), 5, { delayMs })
  const control = await run(board({ notes: false }), 5, { delayMs })
  expect(control.result).toMatchObject({ mode: 'board-3-no-notes', shots: 5, completions: 10 })
  expect(control.requests.every(({ tools }) => (tools?.length ?? 0) > 0)).toBe(true)
  expect(control.starts.join('\n')).not.toContain('Notes from teammates')
  expect(talking.starts.join('\n')).toContain('Notes from teammates')
  for (const start of control.starts.slice(3)) {
    expect(start.endsWith('Continue the task on your own copy.')).toBe(true)
  }
  expect(shape(control)).toEqual(shape(talking))
  // A round in which every note failed still ends on a message for the member.
  expect(shape(await run(board(), 5, { delayMs, note: '' }))).toEqual(shape(control))
})

it('takes the number of members and refuses one that leaves nobody a second shot', async () => {
  const { result, artifacts, mostAtOnce } = await run(board({ members: 2 }), 5, {
    delayMs: () => 20,
  })
  expect(mostAtOnce).toBe(2)
  expect(artifacts.map(({ lines }) => lines.length)).toEqual([3, 2])
  expect(result).toMatchObject({ mode: 'board-2', shots: 5 })
  for (const members of [0, 1, 2.5, Number.NaN]) {
    expect(() => board({ members })).toThrow('members must be an integer from 2')
  }
  await expect(run(board(), 3)).rejects.toThrow('3 members need a budget above 3')
})

it('writes each note from what the member did since its last one', async () => {
  // One line is longer than a note writer reads, so the first would hide every later one.
  const { requests } = await run(board({ members: 2 }), 5, { padding: 8_000 })
  const asked = requests.filter(({ tools }) => (tools?.length ?? 0) === 0)
  const lines = asked.map(({ messages }) => /"line":(\d+)/.exec(messages.at(-1)!.content!)![1])
  expect(asked).toHaveLength(4)
  expect(new Set(lines).size).toBe(4)
})
