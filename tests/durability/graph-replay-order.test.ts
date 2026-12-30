// A resumed flow repeats the order its journal recorded: real processes, run directories and
// journals, killed with SIGKILL. No model.

import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { readRunState } from '../../src/durable/run-state'
import { answerGate } from '../../src/runtime/supervise/graph-decisions'
import { gatesDecided, runOwnerFlow, stepsRun } from '../integration/fixtures/owner-decision-flow'
import {
  agent,
  asked,
  directive,
  gateRows,
  journaled,
  place,
  startFlow,
  until,
} from '../integration/fixtures/owner-decision-helpers'

const hold = (directory: string, step: string) => writeFile(join(directory, `hold-${step}`), '')
const release = (directory: string, step: string) => rm(join(directory, `hold-${step}`))
const settled = async (directory: string, step: string): Promise<boolean> => {
  const events = await journaled(directory)
  const ids = events.flatMap((e) => (e.kind === 'spawned' && e.label === step ? [e.id] : []))
  return events.some((e) => e.kind === 'settled' && ids.includes(e.id))
}
/** The step's result was routed: its row is there. */
const finished = async (directory: string, step: string): Promise<boolean> =>
  (await journaled(directory)).some((e) => e.kind === 'edge' && e.edge.to === `finish:${step}`)
const started = (directory: string, step: string) => () => stepsRun(directory).includes(step)

const ship = { kind: 'choose', choice: 'ship', by: 'owner' } as const
const owner = { runId: 'owner-decision', gate: 'owner', visit: 1 }

/** One branch asks the owner and the other runs `side` in a row. The step after the gate reads the
 *  last of them as evidence, and `tell` shows what it was handed. */
const besideGate = (side: string[]): string => `
nodes:
${['build', 'brief', ...side, 'ship', 'tell'].map(agent).join('\n')}
gates:
  - { id: owner, question: 'Ship it?', choices: [ship, hold] }
entry: [build]
edges:
  - { kind: routes, from: build, to: [brief, ${side[0]}], ${directive} }
  - { kind: routes, from: brief, to: owner, ${directive} }
${side
  .slice(1)
  .map((to, index) => `  - { kind: routes, from: ${side[index]}, to: ${to}, ${directive} }`)
  .join('\n')}
  - { kind: routes, from: ${side.at(-1)}, to: owner, when: { pointer: /blocked, equals: true }, ${directive} }
  - { kind: routes, from: ${side.at(-1)}, to: { finish: ${side.at(-1)} }, ${directive} }
  - { kind: routes, from: owner, to: ship, when: { pointer: /choice, equals: ship }, evidence: [${side.at(-1)}], ${directive} }
  - { kind: routes, from: owner, to: { stop: held }, when: { pointer: /choice, equals: hold }, ${directive} }
  - { kind: routes, from: ship, to: tell, ${directive} }
budget: { maxIterations: 200 }
check: { node: tell, pointer: /task/from/node, equals: ship }
`

/** The same shape without a gate: `next` follows `left` and reads `right`, which settled first. */
const twoBranches = `
nodes:
${['build', 'left', 'right', 'next', 'tell'].map(agent).join('\n')}
entry: [build]
edges:
  - { kind: routes, from: build, to: [left, right], ${directive} }
  - { kind: routes, from: right, to: left, when: { pointer: /blocked, equals: true }, ${directive} }
  - { kind: routes, from: right, to: { finish: right }, ${directive} }
  - { kind: routes, from: left, to: next, evidence: [right], ${directive} }
  - { kind: routes, from: next, to: tell, ${directive} }
budget: { maxIterations: 200 }
check: { node: tell, pointer: /task/from/node, equals: next }
`

/** Two gates open together. The step after `legal` reads what `budget` decided. */
const twoGates = `
nodes:
${['build', 'a', 'b', 'ship', 'tell'].map(agent).join('\n')}
gates:
  - { id: budget, question: 'Within budget?', choices: [ok, ask-legal] }
  - { id: legal, question: 'Ship it?', choices: [ship, hold] }
entry: [build]
edges:
  - { kind: routes, from: build, to: [a, b], ${directive} }
  - { kind: routes, from: a, to: budget, ${directive} }
  - { kind: routes, from: b, to: legal, ${directive} }
  - { kind: routes, from: budget, to: { finish: budget }, when: { pointer: /choice, equals: ok }, ${directive} }
  - { kind: routes, from: budget, to: legal, when: { pointer: /choice, equals: ask-legal }, ${directive} }
  - { kind: routes, from: legal, to: ship, when: { pointer: /choice, equals: ship }, evidence: [budget], ${directive} }
  - { kind: routes, from: legal, to: { stop: held }, when: { pointer: /choice, equals: hold }, ${directive} }
  - { kind: routes, from: ship, to: tell, ${directive} }
budget: { maxIterations: 200 }
check: { node: tell, pointer: /task/from/node, equals: ship }
`

/** Answer one of the two gates, and wait until the flow follows it: its row may still be held. */
async function decide(directory: string, gate: string, choice: string): Promise<void> {
  await answerGate(join(directory, 'run'), { ...owner, gate }, { ...ship, choice })
  await until(`the flow follows ${gate}`, () => gatesDecided(directory).includes(gate))
}
const choicesJournaled = async (directory: string) =>
  (await gateRows(directory)).map((row) => ('choice' in row ? row.choice : row.stop))

/** Resume the killed run in this process: it wins, runs only `tell` again, and `tell` is handed what
 *  the first process gave the step before it. */
async function resumesWith(
  directory: string,
  evidence: string[],
  options: Parameters<typeof runOwnerFlow>[1] = {},
) {
  const before = stepsRun(directory)
  await release(directory, 'tell')
  const { result } = await runOwnerFlow(directory, options)
  expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
  expect(stepsRun(directory)).toEqual([...before, 'tell'])
  const { tell } = (
    result.result as unknown as {
      out: { tell: { task: { from: { result: { task: { evidence: object } } } } } }
    }
  ).out
  expect(Object.keys(tell.task.from.result.task.evidence)).toEqual(evidence)
}

async function untilTellRuns(directory: string, sibling: string): Promise<void> {
  await until('the sibling was routed and the last step runs', async () => {
    return (await finished(directory, sibling)) && started(directory, 'tell')()
  })
}

it('follows a journaled decision before a sibling that settled after it', async () => {
  const directory = await place(besideGate(['docs']))
  await hold(directory, 'docs')
  await hold(directory, 'tell')
  const flow = startFlow(directory)
  await until('the gate is asked', () => asked(directory).length === 1)
  await answerGate(join(directory, 'run'), owner, ship)
  await until('the approved step settled', () => settled(directory, 'ship'))
  await release(directory, 'docs')
  await untilTellRuns(directory, 'docs')
  expect(await flow.kill()).toBe('SIGKILL')
  await resumesWith(directory, [])
  expect(await gateRows(directory)).toEqual([{ choice: 'ship', by: 'owner' }])
}, 120_000)

it('follows a journaled decision after every sibling result that came before it', async () => {
  const side = Array.from({ length: 8 }, (_, index) => `side-${index}`)
  const directory = await place(besideGate(side))
  await hold(directory, 'tell')
  const flow = startFlow(directory)
  await until('the other branch ended beside the open gate', async () => {
    return asked(directory).length === 1 && (await finished(directory, 'side-7'))
  })
  await answerGate(join(directory, 'run'), owner, ship)
  await untilTellRuns(directory, 'side-7')
  expect(await flow.kill()).toBe('SIGKILL')
  await resumesWith(directory, ['side-7'])
}, 120_000)

it('follows an answer written while no process ran after everything the journal holds', async () => {
  const side = Array.from({ length: 8 }, (_, index) => `side-${index}`)
  const directory = await place(besideGate(side))
  await hold(directory, 'tell')
  const first = startFlow(directory)
  await until('the other branch ended beside the open gate', async () => {
    return asked(directory).length === 1 && (await finished(directory, 'side-7'))
  })
  await first.kill()
  await answerGate(join(directory, 'run'), owner, ship)
  const second = startFlow(directory)
  await until('the last step runs', started(directory, 'tell'))
  await second.kill()
  await resumesWith(directory, ['side-7'])
}, 120_000)

it('settles the branches of a fork in the order they first settled, not in graph order', async () => {
  const directory = await place(twoBranches)
  await hold(directory, 'left')
  await hold(directory, 'tell')
  const flow = startFlow(directory)
  await until('the second branch settled first', () => finished(directory, 'right'))
  await release(directory, 'left')
  await untilTellRuns(directory, 'right')
  expect(await flow.kill()).toBe('SIGKILL')
  await resumesWith(directory, ['right'])
}, 120_000)

it('repeats the order of two decisions whose rows were written in the other order', async () => {
  const directory = await place(twoGates)
  await hold(directory, 'row-budget')
  await hold(directory, 'tell')
  const flow = startFlow(directory)
  await until('both gates are asked', () => asked(directory).length === 2)
  await decide(directory, 'budget', 'ok')
  await decide(directory, 'legal', 'ship')
  await until('the later decision is journaled first', async () => {
    return (await choicesJournaled(directory)).length === 1
  })
  expect(await choicesJournaled(directory)).toEqual(['ship'])
  // The step that reads the first decision waits for its row.
  expect(stepsRun(directory)).not.toContain('ship')
  await release(directory, 'row-budget')
  await untilTellRuns(directory, 'budget')
  expect(await flow.kill()).toBe('SIGKILL')
  expect(await choicesJournaled(directory)).toEqual(['ship', 'ok'])
  await resumesWith(directory, ['budget'])
}, 120_000)

it('lets a later decision through while the hook hangs on an earlier one', async () => {
  const directory = await place(twoGates)
  await hold(directory, 'row-legal')
  const flow = startFlow(directory)
  await until('both gates are asked', () => asked(directory).length === 2)
  await decide(directory, 'legal', 'ship')
  await decide(directory, 'budget', 'ok')
  await until('the later decision is journaled and routed', () => finished(directory, 'budget'))
  expect(await choicesJournaled(directory)).toEqual(['ok'])
  expect(await flow.kill()).toBe('SIGKILL')
  // The answer whose row was never written is followed from the run directory.
  const before = stepsRun(directory)
  expect(before).not.toContain('ship')
  await release(directory, 'row-legal')
  const { result } = await runOwnerFlow(directory)
  expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
  expect(stepsRun(directory)).toEqual([...before, 'ship', 'tell'])
  expect(await choicesJournaled(directory)).toEqual(['ok', 'ship'])
}, 120_000)

it('lists an open gate when a nested graph wrote the last row of the journal', async () => {
  const directory = await place(`
nodes:
${['build', 'brief', 'collect', 'ship'].map(agent).join('\n')}
gates:
  - { id: owner, question: 'Ship it?', choices: [ship, hold] }
entry:
  - { node: build, task: { items: [one] } }
edges:
  - { kind: routes, from: build, to: brief, ${directive} }
  - kind: maps
    from: build
    pointer: /task/items
    join: collect
    maxItems: 1
    concurrency: 1
    onItemFailure: all-or-refuse
    ${directive}
    graph:
      nodes:
      ${agent('inner')}
      entry: [inner]
      edges: []
  - { kind: routes, from: brief, to: owner, ${directive} }
  - { kind: routes, from: owner, to: ship, when: { pointer: /choice, equals: ship }, ${directive} }
  - { kind: routes, from: owner, to: { stop: held }, when: { pointer: /choice, equals: hold }, ${directive} }
budget: { maxIterations: 200 }
check: { node: ship, pointer: /task/from/node, equals: owner }
`)
  const run = join(directory, 'run')
  await hold(directory, 'inner')
  const flow = startFlow(directory)
  await until('the gate is asked beside the nested graph', () => {
    return asked(directory).length === 1 && started(directory, 'inner')()
  })
  const [open] = asked(directory)
  expect((await readRunState(run))?.awaitingGates).toEqual([open])
  await flow.kill()
  // A kill may come right after any row. Here it came after one of the nested graph's own tree.
  const journal = join(run, 'spawn-journal.jsonl')
  const rows = (await readFile(journal, 'utf8')).trimEnd().split('\n')
  const nested = rows.findLastIndex((row) => JSON.parse(row).root.startsWith('owner-decision/'))
  expect(nested).toBeGreaterThan(0)
  await writeFile(journal, `${rows.slice(0, nested + 1).join('\n')}\n`)
  expect((await readRunState(run))?.awaitingGates).toEqual([open])
  // A run that ended without its lock file names no holder either.
  await rm(join(run, 'supervise.lock'))
  const down = await readRunState(run)
  expect(down?.awaitingGates).toEqual([open])
  expect(down?.runId).toBe('owner-decision')
  // Another run settles in the directory. The question stays, and says that it is not that run's.
  await release(directory, 'inner')
  await runOwnerFlow(directory, {
    runId: 'second',
    decideGate: async () => ({ ...ship, choice: 'hold' }),
  })
  expect(await readRunState(run)).toMatchObject({
    runId: 'second',
    phase: 'settled',
    awaitingGates: [{ runId: 'owner-decision' }],
  })
}, 120_000)

// A checkout of a released Runtime 17, with this file's fixture and `node_modules` in place.
const runtime17 = process.env.RUNTIME_17_SOURCE ?? ''

it.skipIf(runtime17 === '')('resumes a gate journal that Runtime 17 wrote', async () => {
  const directory = await place(besideGate(['docs']))
  await hold(directory, 'docs')
  await hold(directory, 'tell')
  const flow = startFlow(directory, { source: runtime17, choice: 'ship' })
  await until('the approved step settled', () => settled(directory, 'ship'))
  await release(directory, 'docs')
  await untilTellRuns(directory, 'docs')
  await flow.kill()
  await resumesWith(directory, [])
}, 120_000)

it.skipIf(runtime17 === '')('resumes a run that Runtime 17 refused on its resume', async () => {
  const directory = await place(twoBranches)
  await hold(directory, 'left')
  await hold(directory, 'tell')
  const flow = startFlow(directory, { source: runtime17 })
  await until('the second branch settled first', () => finished(directory, 'right'))
  await release(directory, 'left')
  await untilTellRuns(directory, 'right')
  await flow.kill()
  // Runtime 17 replays `left` first, finds other evidence than it journaled, and ends the run.
  expect(await startFlow(directory, { source: runtime17 }).exited).toBe(0)
  const refused = (await journaled(directory)).filter((e) => e.kind === 'edge' && e.reason)
  expect(refused.map((e) => e.kind === 'edge' && e.reason)).toEqual([
    expect.stringContaining('this key is already recorded for a different profile or task'),
  ])
  await resumesWith(directory, ['right'], {
    reopen: { operator: 'test', reason: 'refused by a replay in graph order', operationId: 'one' },
  })
}, 120_000)
