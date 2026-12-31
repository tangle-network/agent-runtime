// A flow gate as a durable question to a person: real run directories and files. No model.

import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { InMemorySpawnJournal } from '../../src/durable/in-memory-spawn-stores'
import { superviseGraphPursuit } from '../../src/durable/supervise-pursuit'
import type { OtelSpan } from '../../src/otel-export'
import { FileCorpus } from '../../src/runtime/personify/corpus'
import { runGraph } from '../../src/runtime/supervise/graph'
import {
  answerGate,
  loopLessons,
  readGateDecisions,
} from '../../src/runtime/supervise/graph-decisions'
import { loadGraphFile } from '../../src/runtime/supervise/graph-file'
import { graphFromStored } from '../../src/runtime/supervise/graph-registry'
import { createInMemoryRunContext } from '../../src/runtime/supervise/run-context'
import { echoAgents } from './fixtures/owner-decision-flow'
import {
  agent,
  asked,
  directive,
  flowYaml,
  gateRows,
  place,
  until,
} from './fixtures/owner-decision-helpers'

const load = async (yaml: string) =>
  graphFromStored((await loadGraphFile('flow.yaml', { source: yaml })).graph)

it('takes the default at its first deadline, however often the run restarts, and refuses a late answer', async () => {
  const directory = await place(flowYaml(', default: { choice: hold, afterMs: 3600000 }'))
  const run = join(directory, 'run')
  const stopped = new AbortController()
  const { graph } = await loadGraphFile(join(directory, 'flow.yaml'))
  const options = {
    pursuitId: 'owner-decision',
    runDir: run,
    runId: 'owner-decision',
    driverRetry: { enabled: false },
    makeLeafAgent: echoAgents((name, task) => ({ name, task })),
  }
  const first = superviseGraphPursuit(graphFromStored(graph), {
    ...options,
    signal: stopped.signal,
  })
  await until('the gate is asked', () => asked(directory).length === 1)
  stopped.abort()
  await first
  const visit = { runId: 'owner-decision', gate: 'owner', visit: 1 }
  const hold = { kind: 'choose', choice: 'hold', by: 'owner' } as const
  // The run ended, so nobody is told that an answer took effect. Reopening it asks again.
  const between = await answerGate(run, visit, hold)
  expect(between).toEqual({
    accepted: false,
    runId: 'owner-decision',
    closedAt: expect.any(String),
  })
  const askedAt = Date.parse(asked(directory)[0]?.askedAt ?? '')
  await new Promise((resolve) => setTimeout(resolve, 2_000))

  // The default changes while nobody answers: the person is shown the one that will be taken.
  await writeFile(
    join(directory, 'flow.yaml'),
    flowYaml(', default: { choice: ship, afterMs: 3000 }'),
  )
  const changed = await loadGraphFile(join(directory, 'flow.yaml'))
  const { result } = await superviseGraphPursuit(graphFromStored(changed.graph), {
    ...options,
    reopen: { operator: 'test', reason: 'continue', operationId: 'reopen-1' },
  })
  expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
  const [{ request, answer } = { request: undefined, answer: undefined }] = asked(directory)
  expect(request?.default).toEqual({
    choice: 'ship',
    at: new Date(askedAt + 3_000).toISOString(),
  })
  const taken = { choice: 'ship', by: 'default', defaulted: true }
  expect(answer?.decision).toEqual({ kind: 'choose', ...taken })
  // Restarting the clock at the reopen would have taken at least 5 s.
  expect(Date.parse(answer?.at ?? '') - askedAt).toBeLessThan(5_000)
  expect(await gateRows(directory)).toEqual([taken])
  const late = await answerGate(run, visit, hold)
  expect(late.accepted).toBe(false)
  expect(late.answer).toEqual(answer)
}, 60_000)

it('refuses, before any work, a gate nobody can answer and a default the run would never reach', async () => {
  const makeLeafAgent = echoAgents(() => {
    throw new Error('no node may run')
  })
  const open = await load(flowYaml())
  expect(() => runGraph(open, { makeLeafAgent })).toThrow('nobody could answer it')
  const never = await load(
    flowYaml(', default: { choice: hold, afterMs: 9000 }', ', deadlineMs: 5000'),
  )
  expect(() => runGraph(never, { makeLeafAgent })).toThrow('past the run')
  await expect(
    loadGraphFile('flow.yaml', { source: flowYaml(', default: { choice: maybe, afterMs: 10 }') }),
  ).rejects.toThrow('needs a default of')
})

it('runs the incident loop: proof before fix, repair until the test passes, the owner’s note reaches the next diagnosis, and no release of an unproven fix', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'incident-loop-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const corpus = new FileCorpus(join(directory, 'lessons.jsonl'))
  const { graph } = await loadGraphFile(
    fileURLToPath(new URL('../../examples/graphs/incident-loop.graph.yaml', import.meta.url)),
    { params: { test: 'grep -q fixed app', release: 'cp app live', live: 'grep -q fixed live' } },
  )
  const cycle = async (runId: string, choice?: 'release' | 'hold', note?: string) => {
    const workspacePath = join(directory, runId, 'work')
    const runDir = join(directory, runId, 'run')
    await mkdir(workspacePath, { recursive: true })
    await writeFile(join(workspacePath, 'app'), 'broken\n')
    const lessons = (await corpus.query({ area: 'incident', limit: 10 })).map(({ claim }) => claim)
    const trigger = { alert: 'checkout 500s', lessons }
    const tasks: Array<[string, unknown]> = []
    const spans: OtelSpan[] = []
    let fixes = 0
    const running = superviseGraphPursuit(graphFromStored(graph, { trigger }), {
      pursuitId: 'incident',
      runDir,
      runId,
      trigger,
      backend: { backend: 'cli-in-place', workspacePath },
      driverRetry: { enabled: false },
      otel: {
        exporter: {
          exportSpan: (span) => void spans.push(span),
          flush: async () => undefined,
          shutdown: async () => undefined,
          stats: () => ({ written: spans.length, dropped: 0, pending: 0 }),
        },
      },
      makeLeafAgent: echoAgents((name, task) => {
        tasks.push([name, task])
        if (name !== 'fix')
          return { name, outcome: 'closed', lessons: [`${runId}: check the config first`] }
        fixes += 1
        // The first fix is wrong, so the check sends the same node back. Without a choice to make,
        // every fix is.
        const change = fixes === 1 || choice === undefined ? 'still broken\n' : 'fixed\n'
        return appendFile(join(workspacePath, 'app'), change).then(() => ({ change }))
      }),
    })
    if (choice !== undefined) {
      await until('the owner is asked', () => readGateDecisions(runDir).length === 1)
      const [open] = readGateDecisions(runDir)
      expect(open?.request.evidence).toMatchObject({ verify: { pass: true } })
      await answerGate(
        runDir,
        { runId, gate: 'decide', visit: 1 },
        { kind: 'choose', choice, by: 'owner', note },
      )
    }
    const { result } = await running
    expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
    const { reflect } = (result.result as { out: { reflect: { lessons: string[] } } }).out
    const settledAt = new Date().toISOString()
    for (const record of loopLessons({
      loop: 'incident',
      runId,
      settledAt,
      asked: readGateDecisions(runDir),
      learned: reflect.lessons,
    }))
      expect(await corpus.append(record)).toEqual({ succeeded: true })
    return { tasks, spans, workspacePath, runDir }
  }

  const first = await cycle('one', 'hold', 'Never release on a Friday.')
  expect(first.tasks.map(([name]) => name)).toEqual([
    'diagnose',
    'reproduce',
    'fix',
    'fix',
    'brief',
    'reflect',
  ])
  expect(first.tasks[0]?.[1]).toEqual({ alert: 'checkout 500s', lessons: [] })
  // The second fix read the output of the check it failed; reflect read the owner's note.
  expect(first.tasks[3]?.[1]).toMatchObject({ evidence: { verify: { pass: false } } })
  expect(first.tasks.at(-1)?.[1]).toMatchObject({
    evidence: { decide: { choice: 'hold', by: 'owner', note: 'Never release on a Friday.' } },
  })
  await expect(readFile(join(first.workspacePath, 'live'), 'utf8')).rejects.toThrow('ENOENT')

  const second = await cycle('two', 'release', 'Good, release.')
  expect(second.tasks[0]?.[1]).toEqual({
    alert: 'checkout 500s',
    lessons: [
      'Asked "Release this fix?", owner chose "hold": Never release on a Friday.',
      'one: check the config first',
    ],
  })
  expect(await readFile(join(second.workspacePath, 'live'), 'utf8')).toContain('fixed')

  // One trace holds a span for every step and one for the owner's decision, without their words.
  const named = second.spans.flatMap(({ attributes }) =>
    attributes.flatMap(({ key, value }) =>
      key === 'tangle.supervise.node.label' ? [value.stringValue] : [],
    ),
  )
  expect(named.sort()).toEqual(
    ['brief', 'diagnose', 'fix', 'fix', 'live', 'proven', 'reflect', 'release', 'reproduce'].concat(
      ['verify', 'verify'],
    ),
  )
  const decisions = second.spans.filter(({ name }) => name === 'agent.decision')
  expect(decisions).toHaveLength(1)
  expect(new Set(second.spans.map(({ traceId }) => traceId)).size).toBe(1)
  expect(JSON.stringify(decisions)).toContain('"release"')
  expect(JSON.stringify(second.spans)).not.toContain('Good, release.')

  // A fix that never passes its test is not offered for release.
  const third = await cycle('three')
  expect(third.tasks.map(([name]) => name).slice(-3)).toEqual(['fix', 'brief', 'reflect'])
  expect(readGateDecisions(third.runDir)).toEqual([])
  await expect(readFile(join(third.workspacePath, 'live'), 'utf8')).rejects.toThrow('ENOENT')
}, 120_000)

/** One gate after one step; `ship` runs only on the owner's word. */
const shipYaml = (rest = ''): string => `
nodes:
${['build', 'ship'].map(agent).join('\n')}
gates:
  - { id: owner, question: 'Ship it?', choices: [ship, hold] }
entry: [build]
edges:
  - { kind: routes, from: build, to: owner, ${directive} }
  - { kind: routes, from: owner, to: ship, when: { pointer: /choice, equals: ship }, ${directive} }
  - { kind: routes, from: owner, to: { stop: held }, when: { pointer: /choice, equals: hold }, ${directive} }
budget: { maxIterations: 60${rest} }
check: { node: ship, pointer: /name, equals: ship }
`

it('never takes one run’s answer for another run’s, or an answer to a run that has ended', async () => {
  const runDir = await place('')
  const visit = { gate: 'owner', visit: 1 }
  const ship = { kind: 'choose', choice: 'ship', by: 'owner' } as const
  const steps: string[] = []
  const makeLeafAgent = echoAgents((name) => {
    steps.push(name)
    return { name }
  })
  const monday = runGraph(await load(shipYaml()), { runDir, runId: 'monday', makeLeafAgent })
  await until('monday asks', () => readGateDecisions(runDir).length === 1)
  expect((await answerGate(runDir, { runId: 'monday', ...visit }, ship)).accepted).toBe(true)
  expect((await monday).result.kind).toBe('winner')
  expect(steps.splice(0)).toEqual(['build', 'ship'])

  const askedOf: string[] = []
  const tuesday = await runGraph(await load(shipYaml()), {
    runDir,
    runId: 'tuesday',
    makeLeafAgent,
    decideGate: async ({ gate }) => {
      askedOf.push(gate)
      return { kind: 'choose', choice: 'hold', by: 'owner' }
    },
  })
  expect(askedOf).toEqual(['owner'])
  expect(tuesday.stopped?.reason).toBe('held')
  expect(steps.splice(0)).toEqual(['build'])

  const runId = 'wednesday'
  const ended = await runGraph(await load(shipYaml(', deadlineMs: 1500')), {
    runDir,
    runId,
    makeLeafAgent,
  })
  expect(ended.result.kind).toBe('no-winner')
  const late = await answerGate(runDir, { runId, ...visit }, ship)
  expect(late).toEqual({ accepted: false, runId, closedAt: expect.any(String) })
  const asked = readGateDecisions(runDir)
  expect(asked.map(({ runId: by, answer }) => [by, answer?.decision.kind])).toEqual([
    ['monday', 'choose'],
    ['tuesday', 'choose'],
    ['wednesday', undefined],
  ])
  const settledAt = new Date().toISOString()
  expect(loopLessons({ loop: 'ship', runId, settledAt, asked })).toEqual([])
  expect(loopLessons({ loop: 'ship', runId: 'tuesday', settledAt, asked })).toHaveLength(1)
}, 60_000)

it('prompts the caller for one gate at a time, and closes a prompt that another channel answered', async () => {
  const runDir = await place('')
  const runId = 'two-gates'
  const graph = await load(`
nodes:
${['build', 'left', 'right', 'done'].map(agent).join('\n')}
gates:
  - { id: first, question: 'Left?', choices: [go, no] }
  - { id: second, question: 'Right?', choices: [go, no] }
entry: [build]
edges:
  - { kind: routes, from: build, to: [left, right], ${directive} }
  - { kind: routes, from: left, to: first, ${directive} }
  - { kind: routes, from: right, to: second, ${directive} }
  - { kind: routes, from: first, to: { finish: left }, when: { pointer: /choice, equals: go }, ${directive} }
  - { kind: routes, from: first, to: { stop: held }, when: { pointer: /choice, equals: no }, ${directive} }
  - { kind: routes, from: second, to: done, when: { pointer: /choice, equals: go }, ${directive} }
  - { kind: routes, from: second, to: { stop: held }, when: { pointer: /choice, equals: no }, ${directive} }
budget: { maxIterations: 60 }
check: { node: done, pointer: /name, equals: done }
`)
  const prompts: Array<{ gate: string; type: (choice: string) => void }> = []
  const open = new Set<string>()
  const closed: string[] = []
  const running = runGraph(graph, {
    runDir,
    runId,
    makeLeafAgent: echoAgents((name) => ({ name })),
    decideGate: ({ gate }, signal) =>
      new Promise((resolve) => {
        open.add(gate)
        expect(open.size).toBe(1)
        prompts.push({
          gate,
          type: (choice) => {
            open.delete(gate)
            resolve({ kind: 'choose', choice, by: 'terminal' })
          },
        })
        signal.addEventListener('abort', () => {
          if (open.delete(gate)) closed.push(gate)
        })
      }),
  })
  await until('both gates are asked', () => readGateDecisions(runDir).length === 2)
  await until('one prompt is open', () => prompts.length === 1)
  const shown = prompts[0]?.gate as string
  await answerGate(
    runDir,
    { runId, gate: shown, visit: 1 },
    { kind: 'choose', choice: 'go', by: 'phone' },
  )
  await until('the other gate prompts', () => prompts.length === 2)
  expect(closed).toEqual([shown])
  prompts[1]?.type('go')
  const { result } = await running
  expect(result.kind).toBe('winner')
  expect(
    readGateDecisions(runDir)
      .map(({ answer }) => answer?.decision.by)
      .sort(),
  ).toEqual(['phone', 'terminal'])
}, 60_000)

it('starts nothing for an answer once another branch has stopped the flow', async () => {
  const steps: string[] = []
  let letDocsEnd: () => void = () => undefined
  const docsMayEnd = new Promise<void>((resolve) => {
    letDocsEnd = resolve
  })
  let sayStopped: () => void = () => undefined
  const flowStopped = new Promise<void>((resolve) => {
    sayStopped = resolve
  })
  const { result, stopped, ledger } = await runGraph(
    await load(`
nodes:
${['build', 'brief', 'docs', 'ship'].map(agent).join('\n')}
gates:
  - { id: owner, question: 'Ship it?', choices: [ship, hold] }
entry: [build]
edges:
  - { kind: routes, from: build, to: [brief, docs], ${directive} }
  - { kind: routes, from: docs, to: { stop: unsafe }, ${directive} }
  - { kind: routes, from: brief, to: owner, ${directive} }
  - { kind: routes, from: owner, to: ship, when: { pointer: /choice, equals: ship }, ${directive} }
  - { kind: routes, from: owner, to: { stop: held }, when: { pointer: /choice, equals: hold }, ${directive} }
budget: { maxIterations: 60 }
check: { node: ship, pointer: /name, equals: ship }
`),
    {
      decideGate: async () => ({ kind: 'choose', choice: 'ship', by: 'owner' }),
      // The decision row is slow to commit, and the other branch stops the flow meanwhile.
      onCoordinationEvent: async (_context, _id, { event }) => {
        if (event.type !== 'route') return
        if (event.route.kind === 'stopped') sayStopped()
        if (event.route.kind !== 'traversal' || event.route.gate === undefined) return
        letDocsEnd()
        await flowStopped
      },
      makeLeafAgent: echoAgents(async (name) => {
        steps.push(name)
        if (name === 'docs') await docsMayEnd
        return { name }
      }),
    },
  )
  expect(result.kind).toBe('no-winner')
  expect(stopped?.reason).toBe('unsafe')
  expect(steps).not.toContain('ship')
  expect(ledger.map(({ to }) => to)).not.toContain('ship')
}, 30_000)

it('keeps a default due when a second route first reached the gate, on a journal with no run directory', async () => {
  const graph = await load(`
nodes:
${['build', 'ship'].map(agent).join('\n')}
gates:
  - { id: owner, question: 'Ship it?', choices: [ship, again], default: { choice: ship, afterMs: 60000 } }
entry: [build]
edges:
  - { kind: routes, from: build, to: owner, when: { counter: settles, equals: 1 }, ${directive} }
  - { kind: routes, from: build, to: owner, ${directive} }
  - { kind: routes, from: owner, to: build, when: { pointer: /choice, equals: again }, maxTraversals: 2, ${directive} }
  - { kind: routes, from: owner, to: ship, when: { pointer: /choice, equals: ship }, ${directive} }
budget: { maxIterations: 60 }
check: { node: ship, pointer: /name, equals: ship }
`)
  const runId = 'second-route'
  const { journal, blobs } = createInMemoryRunContext()
  const dueAt: Array<[number, string | undefined]> = []
  // What a process killed while the second visit waited leaves behind.
  const killed = new InMemorySpawnJournal()
  await killed.beginTree(runId, new Date().toISOString())
  const makeLeafAgent = echoAgents((name) => ({ name }))
  const live = await runGraph(graph, {
    runId,
    journal,
    blobs,
    makeLeafAgent,
    decideGate: async ({ visit, default: fallback }) => {
      dueAt.push([visit, fallback?.at])
      if (visit === 1) return { kind: 'choose', choice: 'again', by: 'owner' }
      for (const event of (await journal.loadTree(runId)) ?? [])
        await killed.appendEvent(runId, event)
      return { kind: 'choose', choice: 'ship', by: 'owner' }
    },
  })
  expect(live.result.kind).toBe('winner')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const resumed = await runGraph(graph, {
    runId,
    journal: killed,
    blobs,
    resume: true,
    makeLeafAgent,
    decideGate: async ({ visit, default: fallback }) => {
      dueAt.push([visit, fallback?.at])
      return { kind: 'choose', choice: 'ship', by: 'owner' }
    },
  })
  expect(resumed.result.kind).toBe('winner')
  expect(dueAt.map(([visit]) => visit)).toEqual([1, 2, 2])
  expect(dueAt[2]).toEqual(dueAt[1])
}, 30_000)

it('lets a worker an answer started route back to itself while its own start is still being written', async () => {
  const steps: string[] = []
  let sayAgain: () => void = () => undefined
  const again = new Promise<void>((resolve) => {
    sayAgain = resolve
  })
  let builds = 0
  const { result, stopped } = await runGraph(
    await load(`
nodes:
${['brief', 'build', 'review', 'done'].map(agent).join('\n')}
gates:
  - { id: owner, question: 'Build it?', choices: [go, no] }
entry: [brief]
edges:
  - { kind: routes, from: brief, to: owner, ${directive} }
  - { kind: routes, from: owner, to: build, when: { pointer: /choice, equals: go }, ${directive} }
  - { kind: routes, from: owner, to: { stop: held }, when: { pointer: /choice, equals: no }, ${directive} }
  - { kind: routes, from: build, to: review, ${directive} }
  - { kind: routes, from: review, to: build, when: { counter: settles, equals: 1 }, maxTraversals: 1, ${directive} }
  - { kind: routes, from: review, to: done, ${directive} }
budget: { maxIterations: 60 }
check: { node: done, pointer: /name, equals: done }
`),
    {
      decideGate: async () => ({ kind: 'choose', choice: 'go', by: 'owner' }),
      // The row of the first build is slow to commit: it waits for whatever the repair becomes.
      onCoordinationEvent: async (_context, _id, { event }) => {
        if (event.type !== 'route') return
        if (event.route.kind === 'unrouted') sayAgain()
        if (event.route.kind !== 'traversal' || event.route.to !== 'build') return
        builds += 1
        if (builds === 1) await again
        else sayAgain()
      },
      makeLeafAgent: echoAgents((name) => {
        steps.push(name)
        return { name }
      }),
    },
  )
  expect(result.kind, JSON.stringify(stopped)).toBe('winner')
  expect(steps).toEqual(['brief', 'build', 'review', 'build', 'review', 'done'])
}, 30_000)
