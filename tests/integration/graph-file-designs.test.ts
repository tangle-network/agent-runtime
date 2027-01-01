/**
 * The organizations a stored graph file expresses with no TypeScript: a lone agent best of N, a
 * team of four, and explore-then-prove. Each example under `examples/graphs` is loaded from its
 * file and run through `loadGraphFile`, `graphFromStored` and `runGraph`.
 *
 * Agent nodes settle scripted JSON at Runtime's public leaf seam, so the test decides what each
 * agent answers and Runtime decides everything else: the replicas, the joins, the conditions, the
 * counters, the seeded draw, the budgets and the commands of the check nodes, which run for real.
 */

import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mulberry32 } from '@tangle-network/agent-eval'
import { agentProfileSeatSchema } from '@tangle-network/agent-interface'
import {
  type AgentProfile,
  type AgentSpec,
  contentAddress,
  type DriveHarness,
  type EdgeTraversal,
  type ExecutorResult,
  type GraphTopology,
  graphFromStored,
  loadGraphFile,
  routeDrawIndex,
  runGraph,
  validateStoredGraph,
  type WorkerSpawnContext,
} from '@tangle-network/agent-runtime/kernel'
import { expect, it, onTestFinished } from 'vitest'

const example = (name: string): string =>
  fileURLToPath(new URL(`../../examples/graphs/${name}.graph.yaml`, import.meta.url))

/** One agent node's execution: the task it was handed and the budget its spawn reserved. */
interface Step {
  readonly name: string
  readonly task: unknown
  readonly budget: WorkerSpawnContext['budget'] | undefined
}

/** Scripted agents: each agent node settles what `script` returns for its task. */
function scripted(script: (name: string, task: unknown) => unknown, steps: Step[]) {
  return (profile: AgentProfile, context?: WorkerSpawnContext) => {
    const name = profile.name ?? 'unnamed'
    let artifact: ExecutorResult<unknown> | undefined
    const executorSpec: AgentSpec = {
      profile,
      harness: null,
      executor: {
        runtime: 'scripted-design',
        async execute(task) {
          steps.push({ name, task, budget: context?.budget })
          const out = script(name, task)
          artifact = {
            out,
            outRef: contentAddress(out),
            verdict: { valid: true, score: 1 },
            spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
          }
          return artifact
        },
        async teardown() {
          return { destroyed: true }
        },
        resultArtifact() {
          if (!artifact) throw new Error(`${name} has not executed`)
          return artifact
        },
      },
    }
    return { name, act: async () => '', executorSpec }
  }
}

/** A fresh workspace and run directory: check nodes run their commands in the first and keep
 *  their receipts in the second. */
async function place(directory: string, run: string) {
  const workspacePath = join(directory, run, 'work')
  await mkdir(workspacePath, { recursive: true })
  return {
    backend: { backend: 'cli-in-place' as const, workspacePath },
    runDir: join(directory, run, 'run'),
    runId: run,
    driverRetry: { enabled: false },
  }
}

interface Receipt {
  readonly nodeName: string
  readonly binding: string
  readonly valid: boolean
  readonly json?: Record<string, unknown>
}

async function receipts(runDir: string): Promise<Receipt[]> {
  const text = await readFile(join(runDir, 'command-checks.jsonl'), 'utf8')
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Receipt)
}

/** A durable run's journal and coordination log so far, one short line per record. */
async function recorded(runDir: string): Promise<{ journal: string[]; coordination: string[] }> {
  const rows = async (file: string): Promise<unknown[]> =>
    (await readFile(join(runDir, file), 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as unknown)
  const brief = (value: unknown): string =>
    JSON.stringify(value, (key, field) =>
      ['task', 'profile', 'out', 'result', 'budget', 'evidence'].includes(key) ? undefined : field,
    ).slice(0, 320)
  const journal = (await rows('spawn-journal.jsonl')).flatMap((row) => {
    const record = row as { kind?: string; event?: unknown; events?: unknown[] }
    const events = record.kind === 'event' ? [record.event] : (record.events ?? [])
    return events
      .filter((event) => ['spawned', 'settled', 'edge'].includes((event as { kind: string }).kind))
      .map(brief)
  })
  const coordination = (await rows('coordination-log.jsonl')).map((row) =>
    brief((row as { event?: unknown }).event),
  )
  return { journal, coordination }
}

/** A run that does not settle fails with its last records, not with a bare timeout. */
async function settles<T>(
  runDir: string,
  steps: ReadonlyArray<Step>,
  work: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stuck = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      recorded(runDir).then(({ journal, coordination }) => {
        const seen = {
          steps: steps.map((step) => step.name),
          journal: journal.slice(-60),
          coordination: coordination.slice(-60),
        }
        reject(new Error(`the run did not settle: ${JSON.stringify(seen)}`))
      }, reject)
    }, 90_000)
  })
  try {
    return await Promise.race([work, stuck])
  } finally {
    clearTimeout(timer)
  }
}

const seatOf = (name: string): number => Number(name.slice(name.lastIndexOf('-') + 1))
const outOf = (result: { result: { kind: string; out?: unknown } }): unknown =>
  result.result.kind === 'winner' ? result.result.out : undefined
const sorted = (values: Iterable<number>): number[] => [...values].sort((a, b) => a - b)
/** What a registry stores is what the loader compiled: plain data that validates to its digest. */
const storedDigest = (graph: unknown): string =>
  validateStoredGraph(JSON.parse(JSON.stringify(graph))).digest

it('runs a lone agent and a lone agent best of N from their stored files, one digest per design', async () => {
  const task = 'name the prime after 89'
  const file = example('lone-best-of-n')
  const loaded = await loadGraphFile(file, { params: { n: 5 } })
  expect(loaded.graph.nodes.map((node) => node.id)).toEqual([
    'attempt-1',
    'attempt-2',
    'attempt-3',
    'attempt-4',
    'attempt-5',
    'pick',
  ])
  // A design is a program with a digest: the same file and parameters compile to one digest, and
  // another N is another design. The task is run data: it binds per run and moves no digest.
  const again = await loadGraphFile(file, { params: { n: 5 } })
  expect(again.graph.digest).toBe(loaded.graph.digest)
  expect(storedDigest(loaded.graph)).toBe(loaded.graph.digest)
  expect(JSON.stringify(loaded.graph)).not.toContain(task)
  const one = await loadGraphFile(file, { params: { n: 1, accept: 0.95 } })
  expect(one.graph.digest).not.toBe(loaded.graph.digest)
  expect(one.graph.nodes.map((node) => node.id)).toEqual(['attempt-1', 'pick'])
  // N attempts hold their reservations at once, so a count the pool cannot hold is refused when
  // the file loads, not at a spawn after compute is spent.
  await expect(loadGraphFile(file, { params: { n: 11 } })).rejects.toThrow(
    'graph entries reserve budget.maxIterations 132 at once',
  )

  const script = (name: string, input: unknown) => {
    const from = input as {
      task?: string
      attempt?: number
      of?: number
      evidence?: Record<string, { answer: string }>
    }
    if (name === 'solve') return { answer: from.task === task ? '97' : 'unknown' }
    if (name !== 'pick') {
      const right = from.attempt === 3
      return { answer: right ? '97' : `guess-${from.attempt}`, confidence: 0.5 }
    }
    const kept = Object.entries(from.evidence ?? {}).find(([, out]) => out.answer === '97')
    return kept ? { best: kept[0], answer: kept[1].answer, score: 0.9 } : { score: 0 }
  }
  const steps: Step[] = []
  const result = await runGraph(graphFromStored(loaded.graph, { trigger: { task } }), {
    runId: 'lone-best-of-5',
    driverRetry: { enabled: false },
    trigger: { task },
    makeLeafAgent: scripted(script, steps),
  })
  expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
  expect(outOf(result)).toEqual({ pick: { best: 'attempt-3', answer: '97', score: 0.9 } })
  // Every copy ran once, on its own task, and no copy read another.
  const attempts = steps.filter((step) => step.name.startsWith('attempt-'))
  expect(attempts.map((step) => step.name).sort()).toEqual(
    loaded.graph.nodes.slice(0, 5).map((node) => node.id),
  )
  for (const step of attempts) {
    expect(step.task).toEqual({ task, attempt: seatOf(step.name), of: 5 })
    // The node's own budget is its reservation; the judge takes the per-worker default.
    expect(step.budget?.maxIterations).toBe(12)
  }
  const pick = steps.find((step) => step.name === 'pick')
  expect(pick?.budget?.maxIterations).toBe(8)
  const read = (pick?.task as { evidence?: object } | undefined)?.evidence ?? {}
  expect(Object.keys(read).sort()).toEqual(attempts.map((step) => step.name).sort())

  // With n: 1 this file is one attempt and a judge, which can still refuse the answer: that is
  // this design, not the lone agent. Here the judge refuses it and the run ends with none.
  const oneSteps: Step[] = []
  const stopped = await runGraph(graphFromStored(one.graph, { trigger: { task } }), {
    runId: 'lone-best-of-1',
    driverRetry: { enabled: false },
    trigger: { task },
    makeLeafAgent: scripted(script, oneSteps),
  })
  expect(oneSteps.map((step) => step.name)).toEqual(['attempt-1', 'pick'])
  expect(stopped.result.kind).toBe('no-winner')
  expect(stopped.stopped?.reason).toBe('below-bar')

  // The lone agent is its own file: one node whose own answer is the run's answer.
  const lone = await loadGraphFile(example('lone'))
  expect(lone.graph.nodes.map((node) => node.id)).toEqual(['solve'])
  expect(storedDigest(lone.graph)).toBe(lone.graph.digest)
  const loneSteps: Step[] = []
  const alone = await runGraph(graphFromStored(lone.graph, { trigger: { task } }), {
    runId: 'lone',
    driverRetry: { enabled: false },
    trigger: { task },
    makeLeafAgent: scripted(script, loneSteps),
  })
  expect(alone.result.kind, JSON.stringify(alone.stopped)).toBe('winner')
  expect(outOf(alone)).toEqual({ solve: { answer: '97' } })
  expect(loneSteps.map((step) => [step.name, step.task, step.budget?.maxIterations])).toEqual([
    ['solve', { task }, 12],
  ])
  // A run without its task is refused before anything runs.
  expect(() => graphFromStored(lone.graph)).toThrow('missing trigger.task')
}, 120_000)

it('runs a team of four from its stored file: a command counts agreement and a counter ends the rounds', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-team-of-four-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = example('team-of-four')
  const first = ['A', 'B', 'C', 'A']
  // Member 2 moves to the leading answer once it has read the count; nobody else moves.
  const script = (name: string, input: unknown) => {
    const from = input as {
      question?: string
      evidence?: Record<string, { answer?: string; json?: { answer: string } }>
    }
    if (from.question !== undefined) return { answer: first[seatOf(name) - 1], reason: 'alone' }
    const answer =
      seatOf(name) === 2 ? from.evidence?.count?.json?.answer : from.evidence?.[name]?.answer
    return { answer, reason: 'after reading the team' }
  }
  const trigger = { question: 'which option?' }
  const run = async (params: Record<string, unknown>, runId: string) => {
    const loaded = await loadGraphFile(file, { params })
    const steps: Step[] = []
    const graph = graphFromStored(loaded.graph, { trigger })
    const options = {
      ...(await place(directory, runId)),
      trigger,
      makeLeafAgent: scripted(script, steps),
    }
    return { loaded, steps, graph, options, result: await runGraph(graph, options) }
  }
  const loops = (ledger: ReadonlyArray<EdgeTraversal>) =>
    ledger.filter((row) => row.from === 'count' && row.to.startsWith('member-'))

  // Two of four agree at first, three after one round of reading each other: a quorum.
  const quorum = await run({}, 'team-quorum')
  expect(quorum.loaded.graph.nodes.map((node) => node.id)).toEqual([
    'member-1',
    'member-2',
    'member-3',
    'member-4',
    'count',
  ])
  expect(storedDigest(quorum.loaded.graph)).toBe(quorum.loaded.graph.digest)
  expect(quorum.result.result.kind, JSON.stringify(quorum.result.stopped)).toBe('winner')
  expect(outOf(quorum.result)).toMatchObject({
    count: { pass: true, json: { answer: 'A', agree: 3, answers: 2 } },
  })
  expect(quorum.steps).toHaveLength(8)
  for (const step of quorum.steps) expect(step.budget?.maxIterations).toBe(10)
  // The second round resumed every member with the others' answers and the count as evidence.
  const revised = quorum.steps.slice(4)
  expect(revised.map((step) => step.name).sort()).toEqual(
    quorum.loaded.graph.nodes.slice(0, 4).map((node) => node.id),
  )
  for (const step of revised) {
    expect(step.task).toMatchObject({
      from: { node: 'count' },
      evidence: {
        'member-1': { answer: 'A' },
        'member-2': { answer: 'B' },
        'member-3': { answer: 'C' },
        'member-4': { answer: 'A' },
        count: { json: { answer: 'A', agree: 2, answers: 3 } },
      },
    })
  }
  expect(loops(quorum.result.ledger).map((row) => row.continuity)).toEqual([
    'resume',
    'resume',
    'resume',
    'resume',
  ])
  expect((await receipts(quorum.options.runDir)).map((row) => row.json?.agree)).toEqual([2, 3])
  // A replay of the settled run walks the same route and runs nothing again.
  const replay = await runGraph(quorum.graph, { ...quorum.options, resume: true })
  expect(outOf(replay)).toEqual(outOf(quorum.result))
  expect(quorum.steps).toHaveLength(8)
  expect(await receipts(quorum.options.runDir)).toHaveLength(2)

  // One round and a quorum of four: the counter refuses a second loop, so the plurality stands.
  const plurality = await run({ rounds: 1, quorum: 4 }, 'team-plurality')
  expect(plurality.result.result.kind, JSON.stringify(plurality.result.stopped)).toBe('winner')
  expect(outOf(plurality.result)).toMatchObject({ count: { json: { answer: 'A', agree: 3 } } })
  expect(plurality.steps).toHaveLength(8)
  expect(loops(plurality.result.ledger)).toHaveLength(4)
  expect(plurality.result.ledger.some((row) => row.edge.endsWith('finish:plurality'))).toBe(true)
}, 120_000)

it('runs explore-then-prove from its stored file: a panel per candidate and a seeded draw on the loop back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-explore-then-prove-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = example('explore-then-prove')
  interface Candidate {
    readonly id: string
    readonly statement: string
  }
  // Round one proposes c1, c2 and c3 (explorer 3 also repeats c1). Nothing is proved: both provers
  // refute c1, one prover's proof of c2 fails the judge, and a prover settles c3 malformed: its
  // `holds` is the string `malformed` names, where a well-formed proof holds a boolean. Round two
  // refines the drawn candidate, and the second variant is provable when `provable` says so.
  const scriptFor =
    (provable: boolean, malformed: string | null = 'unsure') =>
    (name: string, input: unknown) => {
      if (name.startsWith('explorer-')) {
        const seat = seatOf(name)
        const lead = (input as { draw?: { item: Candidate } }).draw?.item.id
        if (lead !== undefined) {
          return {
            candidates: [{ id: `${lead}.${seat}`, statement: `variant ${seat} of ${lead}` }],
          }
        }
        const own = { id: `c${seat}`, statement: `lemma ${seat}` }
        return { candidates: seat === 3 ? [own, { id: 'c1', statement: 'lemma 1, again' }] : [own] }
      }
      if (name.startsWith('prover-')) {
        const { id } = input as Candidate
        if (malformed !== null && id === 'c3' && name === 'prover-2') return { holds: malformed }
        const holds = (provable && id.endsWith('.2')) || (id === 'c2' && name === 'prover-1')
        return { holds, argument: holds ? 'by induction' : 'counterexample at n = 2' }
      }
      const { evidence } = input as { evidence: Record<string, { holds?: unknown }> }
      const proved = evidence['prover-1']?.holds === true && evidence['prover-2']?.holds === true
      return { proved, reason: proved ? 'both proofs check' : 'one proof has a gap' }
    }
  const claim = 'the sum is even'
  const run = async (
    seed: number,
    runId: string,
    provable = true,
    malformed: string | null = 'unsure',
    params: Record<string, unknown> = {},
  ) => {
    const loaded = await loadGraphFile(file, { params })
    const steps: Step[] = []
    const trigger = { claim, seed }
    const graph = graphFromStored(loaded.graph, { trigger })
    const options = {
      ...(await place(directory, runId)),
      trigger,
      makeLeafAgent: scripted(scriptFor(provable, malformed), steps),
    }
    const result = await settles(options.runDir, steps, runGraph(graph, options))
    return { loaded, steps, graph, options, result }
  }
  const round1 = [
    { id: 'c1', statement: 'lemma 1' },
    { id: 'c2', statement: 'lemma 2' },
    { id: 'c3', statement: 'lemma 3' },
  ]
  const drawsOf = (ledger: ReadonlyArray<EdgeTraversal>) =>
    ledger.filter((row) => row.draw !== undefined)

  const proved = await run(7, 'explore-seed-7')
  // The file's macros are gone from the stored graph: three explorers, and the panel a maps edge
  // runs per candidate is the named graph with its two provers, its check node and its judge.
  expect(proved.loaded.graph.nodes.map((node) => node.id)).toEqual([
    'explorer-1',
    'explorer-2',
    'explorer-3',
    'collect',
    'tally',
  ])
  const panel = proved.loaded.graph.edges.find((edge) => edge.kind === 'maps')
  expect(panel?.kind === 'maps' && panel.graph?.nodes.map((node) => node.id)).toEqual([
    'prover-1',
    'prover-2',
    'form',
    'judge',
  ])
  expect(storedDigest(proved.loaded.graph)).toBe(proved.loaded.graph.digest)
  expect(proved.result.result.kind, JSON.stringify(proved.result.stopped)).toBe('winner')

  // The loop back fired once, as a fork of three, and every row carries the same journaled draw.
  const draws = drawsOf(proved.result.ledger)
  expect(draws.map((row) => row.to).sort()).toEqual(['explorer-1', 'explorer-2', 'explorer-3'])
  const drawn = draws[0] as EdgeTraversal & { draw: NonNullable<EdgeTraversal['draw']> }
  for (const row of draws) expect(row.draw).toEqual(drawn.draw)
  // The row alone verifies the draw: the index is a pure function of seed, edge and firing.
  expect(drawn.draw).toEqual({
    seed: 7,
    firing: 1,
    count: 3,
    index: routeDrawIndex({ seed: 7, edge: drawn.edge, firing: 1 }, 3),
  })
  const lead = round1[drawn.draw.index] as Candidate
  const refined = proved.steps.filter(
    (step) => step.name.startsWith('explorer-') && (step.task as { draw?: unknown }).draw,
  )
  expect(refined).toHaveLength(3)
  for (const step of refined) {
    // Every explorer was handed the drawn candidate, and the tally that listed it as open.
    expect(step.task).toMatchObject({
      from: { node: 'tally' },
      evidence: { tally: { json: { proved: 0, winners: [], open: round1 } } },
      draw: { ...drawn.draw, item: lead },
    })
    expect(step.budget?.maxIterations).toBe(10)
  }
  expect(outOf(proved.result)).toMatchObject({
    tally: {
      pass: true,
      json: {
        proved: 1,
        winners: [{ id: `${lead.id}.2`, statement: `variant 2 of ${lead.id}` }],
        open: [{ id: `${lead.id}.1` }, { id: `${lead.id}.3` }],
      },
    },
  })

  // Each prover holds its node budget, and the judge the item graph's own per-worker default.
  const provers = proved.steps.filter((step) => step.name.startsWith('prover-'))
  expect(provers).toHaveLength(12)
  for (const step of provers) expect(step.budget?.maxIterations).toBe(6)
  const judges = proved.steps.filter((step) => step.name === 'judge')
  // A judge ruled only where a prover said the candidate holds: c2, then the provable variant.
  expect(judges).toHaveLength(2)
  for (const step of judges) expect(step.budget?.maxIterations).toBe(4)

  // The check nodes ran as commands: the join twice, the tally twice, and the nested form check
  // once per candidate per round, each under its own receipt.
  const rows = await receipts(proved.options.runDir)
  const named = (name: string) => rows.filter((row) => row.nodeName === name)
  const listed = (row: Receipt) => (row.json?.candidates as unknown[] | undefined)?.length
  expect(named('collect').map(listed)).toEqual([3, 3])
  expect(named('tally').map((row) => row.json?.proved)).toEqual([0, 1])
  const forms = named('form')
  expect(forms).toHaveLength(6)
  expect(new Set(forms.map((row) => row.binding)).size).toBe(6)
  // The malformed proof of c3 failed its command, so its panel never reached a judge.
  expect(forms.filter((row) => !row.valid)).toHaveLength(1)
  expect(sorted(forms.map((row) => Number(row.json?.holds)))).toEqual([0, 0, 0, 0, 1, 2])

  // Another seed is another draw, by the same function.
  const other = Array.from({ length: 64 }, (_, seed) => seed).find(
    (seed) => routeDrawIndex({ seed, edge: drawn.edge, firing: 1 }, 3) !== drawn.draw.index,
  ) as number
  const reseeded = await run(other, 'explore-reseeded')
  const redrawn = drawsOf(reseeded.result.ledger)[0]?.draw
  expect(redrawn).toEqual({
    seed: other,
    firing: 1,
    count: 3,
    index: routeDrawIndex({ seed: other, edge: drawn.edge, firing: 1 }, 3),
  })
  expect(redrawn?.index).not.toBe(drawn.draw.index)
  expect(outOf(reseeded.result)).toMatchObject({
    tally: { json: { winners: [{ id: `${round1[redrawn?.index ?? 0]?.id}.2` }] } },
  })
  // The seed and the claim are the run's, not the design's: both runs are one design, one digest.
  expect(reseeded.loaded.graph.digest).toBe(proved.loaded.graph.digest)
  expect(JSON.stringify(proved.loaded.graph)).not.toContain(claim)

  // One loop allowed and nothing provable: the cap skips the second loop and the run stops.
  const spent = await run(7, 'explore-spent', false, 'unsure', { rounds: 1 })
  expect(spent.result.result.kind).toBe('no-winner')
  expect(spent.result.stopped?.reason).toBe('nothing-proved')
  expect(drawsOf(spent.result.ledger).filter((row) => row.outcome === 'delivered')).toHaveLength(3)
  expect(
    (await receipts(spent.options.runDir)).filter((row) => row.nodeName === 'tally'),
  ).toHaveLength(2)

  // A replay of a settled run draws the same element and runs no agent and no command again.
  // In this run every panel settled, so every step replays from the journal.
  const clean = await run(7, 'explore-clean', true, null)
  const cleanSteps = clean.steps.length
  const cleanReceipts = await receipts(clean.options.runDir)
  const replayed = await settles(
    clean.options.runDir,
    clean.steps,
    runGraph(clean.graph, { ...clean.options, resume: true }),
  )
  expect(outOf(replayed)).toEqual(outOf(clean.result))
  expect(drawsOf(replayed.ledger).map((row) => row.draw)).toEqual(
    drawsOf(clean.result.ledger).map((row) => row.draw),
  )
  expect(clean.steps).toHaveLength(cleanSteps)
  expect(await receipts(clean.options.runDir)).toEqual(cleanReceipts)

  // In the first run the panel on c3 stopped. Its map's join is journaled, and the join's key fixes
  // every item's outcome, so a resume replays that panel's failure from the journal and runs no
  // agent and no command again, even when the agents would now answer otherwise.
  const executed = proved.steps.length
  for (const makeLeafAgent of [
    scripted(scriptFor(true), proved.steps),
    scripted(scriptFor(true, 'undecided'), proved.steps),
  ]) {
    const replay = await settles(
      proved.options.runDir,
      proved.steps,
      runGraph(proved.graph, { ...proved.options, makeLeafAgent, resume: true }),
    )
    expect(outOf(replay)).toEqual(outOf(proved.result))
    expect(drawsOf(replay.ledger).map((row) => row.draw)).toEqual(
      drawsOf(proved.result.ledger).map((row) => row.draw),
    )
    expect(proved.steps).toHaveLength(executed)
    expect(await receipts(proved.options.runDir)).toEqual(rows)
  }
  // The seed is part of the run's task: resuming the run under another seed is refused, never a
  // second draw journaled beside the first.
  const moved = { claim, seed: other }
  await expect(
    runGraph(graphFromStored(proved.loaded.graph, { trigger: moved }), {
      ...proved.options,
      trigger: moved,
      resume: true,
    }),
  ).rejects.toThrow(/taskDigest|different task/)
  expect(proved.steps).toHaveLength(executed)
}, 240_000)

it('puts every agent node on the seat the host names, at any depth, by its id or its replica group', async () => {
  const file = example('explore-then-prove')
  const seat = (model: string) =>
    agentProfileSeatSchema.parse({
      harness: 'cli-base',
      provider: 'offline',
      model,
      selector: { kind: 'all-eligible' },
    })
  const seats = new Map([
    ['real', seat('offline/real-seat')],
    ['judge-seat', seat('offline/judge-seat')],
    ['prover-seat', seat('offline/prover-seat')],
  ])
  const resolveSeat = (name?: string) => seats.get(name ?? '')
  // The model of every agent node, the panel's included, by node id.
  const models = (graph: GraphTopology): Record<string, string | undefined> => {
    const found: Record<string, string | undefined> = {}
    const walk = (topology: GraphTopology): void => {
      for (const node of topology.nodes)
        if (node.check === undefined) found[node.id] = node.profile.model?.default
      for (const edge of topology.edges) if (edge.kind === 'maps' && edge.graph) walk(edge.graph)
    }
    walk(graph)
    return found
  }
  const local = 'offline/local-process'
  const authored = await loadGraphFile(file)
  expect(models(authored.graph)).toEqual({
    'explorer-1': local,
    'explorer-2': local,
    'explorer-3': local,
    'prover-1': local,
    'prover-2': local,
    judge: local,
  })
  // One seat for the run moves every agent node: the panel a maps edge runs moves with the
  // explorers, so no part of a design stays on the file's own model.
  const everywhere = await loadGraphFile(file, { seat: 'real', resolveSeat })
  expect(new Set(Object.values(models(everywhere.graph)))).toEqual(new Set(['offline/real-seat']))
  expect(everywhere.graph.digest).not.toBe(authored.graph.digest)
  // Per node: a node of the panel by its id, a replica group by the id it was written with, and a
  // replica's own id ahead of its group.
  const panel = await loadGraphFile(file, {
    nodeSeats: {
      judge: 'judge-seat',
      prover: 'prover-seat',
      explorer: 'real',
      'explorer-2': 'judge-seat',
    },
    resolveSeat,
  })
  expect(models(panel.graph)).toEqual({
    'explorer-1': 'offline/real-seat',
    'explorer-2': 'offline/judge-seat',
    'explorer-3': 'offline/real-seat',
    'prover-1': 'offline/prover-seat',
    'prover-2': 'offline/prover-seat',
    judge: 'offline/judge-seat',
  })
  // A check node runs a command and takes no seat; a name the file does not hold is a mistake.
  for (const name of ['form', 'tally', 'nobody']) {
    const loading = loadGraphFile(file, { nodeSeats: { [name]: 'real' }, resolveSeat })
    await expect(loading).rejects.toThrow(`seat override references unknown node ${name}`)
  }
}, 60_000)

it('counts settles where no cap decides, and a threshold never holds over a value that is no number', async () => {
  const profile = {
    harness: 'cli-base',
    model: { provider: 'offline', default: 'offline/local-process' },
  }
  const directive = { surface: 'delegates/worker-brief', version: 1 }
  // `draft` loops through `review` until `draft` itself has settled three times. The loop's cap is
  // eight, so the counter of another node decides, not the cap. `review` routes to `publish` only
  // when its score is a number of at least 1; a score written as text never clears that bar.
  const source = {
    graph: 'counted-drafts',
    nodes: [
      { id: 'draft', profile },
      { id: 'review', profile },
      { id: 'publish', profile },
    ],
    entry: [{ node: 'draft', task: {} }],
    edges: [
      { kind: 'routes', from: 'draft', to: 'review', directive },
      {
        kind: 'routes',
        from: 'review',
        to: 'publish',
        when: { pointer: '/score', gte: 1 },
        directive,
      },
      {
        kind: 'routes',
        from: 'review',
        to: 'draft',
        when: { counter: 'settles', node: 'draft', lt: 3 },
        evidence: ['draft'],
        continuity: 'fresh',
        maxTraversals: 8,
        directive,
      },
      { kind: 'routes', from: 'review', to: { stop: 'drafts-spent' }, directive },
    ],
    budget: { maxIterations: 40 },
    check: { node: 'publish', pointer: '/by', exists: true },
  }
  const loaded = await loadGraphFile('counted.graph.json', { source: JSON.stringify(source) })
  const steps: Step[] = []
  // Every score is the text "1": present, but no number, so the threshold never holds.
  const result = await runGraph(graphFromStored(loaded.graph), {
    runId: 'counted-drafts',
    driverRetry: { enabled: false },
    makeLeafAgent: scripted((name) => ({ by: name, score: '1' }), steps),
  })
  expect(steps.map((step) => step.name)).toEqual([
    'draft',
    'review',
    'draft',
    'review',
    'draft',
    'review',
  ])
  expect(result.result.kind).toBe('no-winner')
  expect(result.stopped?.reason).toBe('drafts-spent')
  // The same graph with a numeric score publishes after the first review.
  const scored: Step[] = []
  const published = await runGraph(graphFromStored(loaded.graph), {
    runId: 'counted-drafts-scored',
    driverRetry: { enabled: false },
    makeLeafAgent: scripted((name) => ({ by: name, score: 1 }), scored),
  })
  expect(published.result.kind, JSON.stringify(published.stopped)).toBe('winner')
  expect(scored.map((step) => step.name)).toEqual(['draft', 'review', 'publish'])
}, 60_000)

it('inlines a named graph where a call vertex names it, and refuses what a file cannot express', async () => {
  const profile = {
    harness: 'cli-base',
    model: { provider: 'offline', default: 'offline/local-process' },
  }
  const directive = { surface: 'delegates/worker-brief', version: 1 }
  const review = {
    describe: 'A critic, then an editor who reads the critic.',
    nodes: [
      { id: 'critic', profile },
      { id: 'editor', profile },
    ],
    entry: ['critic'],
    edges: [{ kind: 'routes', from: 'critic', to: 'editor', directive, evidence: ['critic'] }],
  }
  const source = {
    graph: 'draft-reviewed-twice',
    graphs: { review },
    nodes: [
      { id: 'draft', profile },
      { id: 'first', call: 'review' },
      { id: 'second', call: 'review' },
    ],
    entry: [{ node: 'draft', task: { topic: 'tides' } }],
    edges: [
      { kind: 'routes', from: 'draft', to: 'first', directive },
      { kind: 'routes', from: 'first', to: 'second', directive, evidence: ['draft'] },
    ],
    budget: { maxIterations: 40 },
    check: { node: 'second', pointer: '/by', equals: 'second.editor' },
  }
  const load = (value: unknown, params?: Record<string, unknown>) =>
    loadGraphFile('inline.graph.json', {
      source: JSON.stringify(value),
      ...(params === undefined ? {} : { params }),
    })
  const loaded = await load(source)
  // One definition, two uses: each call's nodes carry the vertex id, and the stored graph holds
  // only plain nodes and edges, so its digest covers both copies.
  expect(loaded.graph.nodes.map((node) => node.id)).toEqual([
    'draft',
    'first.critic',
    'first.editor',
    'second.critic',
    'second.editor',
  ])
  expect(JSON.stringify(loaded.graph)).not.toContain('"call"')
  const outputSchema = { type: 'object', required: ['by'], properties: { by: { type: 'string' } } }
  const conditional = (fields: unknown) => ({
    ...source,
    params: { typed: { type: 'boolean', default: false } },
    graphs: {
      review: {
        ...review,
        nodes: [{ id: 'critic', profile, profileWhen: { typed: fields } }, review.nodes[1]],
      },
    },
  })
  const portable = conditional({ outputSchema })
  expect((await load(portable)).graph.digest).toBe(loaded.graph.digest)
  const typed = await load(portable, { typed: 'true' })
  expect(typed.graph.digest).not.toBe(loaded.graph.digest)
  expect(typed.graph.nodes.filter((node) => node.id.endsWith('.critic'))).toMatchObject([
    { profile: { outputSchema } },
    { profile: { outputSchema } },
  ])
  await expect(load({ ...portable, params: {} })).rejects.toThrow('boolean parameter typed')
  await expect(load(conditional({ model: {} }), { typed: true })).rejects.toThrow(
    'would replace profile.model',
  )
  await expect(load(conditional({ outputSchema: null }), { typed: true })).rejects.toThrow(
    'invalid profile',
  )

  const steps: Step[] = []
  const result = await runGraph(graphFromStored(loaded.graph), {
    runId: 'draft-reviewed-twice',
    driverRetry: { enabled: false },
    makeLeafAgent: scripted((name) => ({ by: name }), steps),
  })
  expect(result.result.kind, JSON.stringify(result.stopped)).toBe('winner')
  expect(outOf(result)).toEqual({ 'second.editor': { by: 'second.editor' } })
  expect(steps.map((step) => step.name)).toEqual(loaded.graph.nodes.map((node) => node.id))
  // An edge into a call vertex starts the called graph's entry; an edge out of it leaves its exit.
  expect(steps[3]?.task).toEqual({
    from: { node: 'first.editor', result: { by: 'first.editor' } },
    evidence: { draft: { by: 'draft' } },
  })

  const withNodes = (nodes: unknown[]) => ({ ...source, nodes })
  const withEdges = (edges: unknown[]) => ({ ...source, edges })
  await expect(
    load({
      ...source,
      graphs: { review: { ...review, nodes: [...review.nodes, { id: 'again', call: 'review' }] } },
    }),
  ).rejects.toThrow('a subgraph cannot contain itself')
  await expect(
    load(withNodes([source.nodes[0], { id: 'first', call: 'audit' }, source.nodes[2]])),
  ).rejects.toThrow('which the file does not define')
  await expect(
    load(withNodes([source.nodes[0], { id: 'first', call: 'review', profile }, source.nodes[2]])),
  ).rejects.toThrow('a call vertex is { id, call }')
  // Replicas come from a parameter, and a count that is no positive integer is refused by name.
  const copies = {
    ...source,
    params: { copies: { type: 'number', default: 2 } },
    nodes: [{ id: 'draft', profile, replicas: `\${params.copies}` }, ...source.nodes.slice(1)],
  }
  expect((await load(copies)).graph.nodes.slice(0, 2).map((node) => node.id)).toEqual([
    'draft-1',
    'draft-2',
  ])
  await expect(load(copies, { copies: 1.5 })).rejects.toThrow('replicas must be a positive integer')
  await expect(load(copies, { copies: 0 })).rejects.toThrow('replicas must be a positive integer')
  // A condition reads one node: naming a node that stands for two is refused with both ids.
  await expect(
    load({
      ...copies,
      edges: [
        {
          kind: 'routes',
          from: 'draft',
          to: 'first',
          directive,
        },
        {
          kind: 'routes',
          from: 'first',
          to: 'second',
          directive,
          evidence: ['draft'],
          when: { node: 'draft', pointer: '/by', exists: true },
        },
        { kind: 'routes', from: 'first', to: { stop: 'no-draft' }, directive },
      ],
    }),
  ).rejects.toThrow('it needs one node (one of draft-1, draft-2)')
  // A conversation fork is not a continuity value; the refusal says what blocks it.
  await expect(
    load(withEdges([source.edges[0], { ...source.edges[1], continuity: 'fork' }])),
  ).rejects.toThrow(
    /continuity 'fork'.*branching\.fork false.*workspace checkpoint fork.*accepted receipt/,
  )
  // A counter has nothing to count once the run is over, so the final check takes none.
  await expect(
    load({ ...source, check: { node: 'second', counter: 'settles', gte: 1 } }),
  ).rejects.toThrow()
  // Peer mail is served by a harness-driven root, which a flow graph does not have.
  await expect(load({ ...source, peerMail: { limits: { maxSentPerWorker: 4 } } })).rejects.toThrow(
    'harness-driven root',
  )
  // A named graph is checked as a subgraph when the file loads, whether or not an edge uses it, and
  // a key no subgraph has is refused by name rather than dropped where the graph is inlined.
  await expect(
    load({ ...source, graphs: { review: { ...review, budget: { maxIterations: 4 } } } }),
  ).rejects.toThrow('graphs.review carries budget')
  await expect(
    load({ ...source, graphs: { review, unused: { nodes: [], edges: [] } } }),
  ).rejects.toThrow('graphs.unused is not a subgraph')
  // A gate is no agent: a draw on an edge into one would have nobody to hand its element to.
  await expect(
    load({
      ...source,
      gates: [{ id: 'approve', question: 'Review it again?', choices: ['yes', 'no'] }],
      edges: [
        source.edges[0],
        {
          kind: 'routes',
          from: 'first',
          to: 'approve',
          directive,
          draw: { pointer: '/notes', seed: 1 },
        },
        {
          kind: 'routes',
          from: 'approve',
          to: 'second',
          directive,
          when: { pointer: '/choice', equals: 'yes' },
        },
        { kind: 'routes', from: 'approve', to: { stop: 'declined' }, directive },
      ],
    }),
  ).rejects.toThrow('a gate is no agent')
  // A command check judges the run's own nodes, so a check node in an item graph beside one is
  // refused, as a check node at the top level is.
  await expect(
    load({
      graph: 'probe-each',
      nodes: [
        { id: 'list', profile },
        { id: 'gather', profile },
      ],
      entry: [{ node: 'list', task: {} }],
      edges: [
        {
          kind: 'maps',
          from: 'list',
          pointer: '/items',
          graph: {
            nodes: [{ id: 'probe', check: { command: 'true' } }],
            entry: ['probe'],
            edges: [],
          },
          join: 'gather',
          directive,
          maxItems: 4,
          concurrency: 1,
          onItemFailure: 'settled-subset',
        },
      ],
      budget: { maxIterations: 20 },
      check: { command: { command: 'true', timeoutMs: 5_000 } },
    }),
  ).rejects.toThrow('a command check judges the run only')
}, 120_000)

it('serves peer mail under the limits a stored file names, and unlimited when it names none', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-file-peer-mail-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const worker = { harness: 'cli-base', model: { provider: 'fixture', default: 'fixture/process' } }
  const directive = { surface: 'delegates/worker-brief', version: 1 }
  const definition = (peerMail: unknown) => ({
    graph: 'mail-pair',
    nodes: [
      {
        id: 'lead',
        profile: {
          harness: 'opencode',
          model: { provider: 'fixture', default: 'fixture/native' },
          tools: {
            agent_runtime_coordination_spawn_worker: true,
            agent_runtime_coordination_submit_result: true,
          },
        },
      },
      { id: 'reader', profile: worker },
      { id: 'writer', profile: worker },
    ],
    edges: ['reader', 'writer'].map((to) => ({
      kind: 'delegates',
      from: 'lead',
      to,
      directive,
      maxTraversals: 1,
    })),
    budget: { maxIterations: 12, maxTokens: 10000 },
    peerMail,
    check: { node: 'writer', pointer: '/sends', exists: true },
    // A root with a check is sent back by its policy, which is file data too.
    continuation: {
      maxBarren: 2,
      failures: 'verbatim',
      panel: 'off',
      bar: 'on',
      profile: {
        id: 'mail-pair-root',
        opening: 'The graph check refused the submission.',
        plan: 'Read the settled writer and submit its result.',
        rules: 'Never change the check.',
        headings: {
          failures: 'Failures',
          protected: 'Passing',
          changed: 'Changes',
          findings: 'Findings',
          bar: 'Bar',
          plan: 'Next',
          rules: 'Rules',
        },
      },
    },
  })
  const call = async (
    url: string,
    name: string,
    args: Record<string, unknown>,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Record<string, unknown>> => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const reply = (await response.json()) as {
      result?: { structuredContent?: Record<string, unknown> }
    }
    return reply.result?.structuredContent ?? { reply }
  }
  const run = async (peerMail: unknown, runId: string, sends: number) => {
    const loaded = await loadGraphFile(join(directory, `${runId}.graph.json`), {
      source: JSON.stringify(definition(peerMail)),
    })
    const replies: Array<Record<string, unknown>> = []
    let received = 0
    let turns = 0
    let finish = (): void => {}
    const sent = new Promise<void>((resolve) => {
      finish = resolve
    })
    // The writer mails the reader through the endpoint its own spawn was minted; the reader stays
    // live until the writer is done, so every reply is the limits' decision and nothing else.
    const makeLeafAgent = (profile: AgentProfile, context?: WorkerSpawnContext) => {
      const name = profile.name ?? 'unnamed'
      let artifact: ExecutorResult<unknown> | undefined
      const executorSpec: AgentSpec = {
        profile,
        harness: null,
        executor: {
          runtime: 'scripted-mail',
          deliver() {
            received += 1
            return true
          },
          async execute() {
            if (name === 'writer') {
              const url = context?.peerMailUrl
              if (!url) throw new Error('the writer was minted no peer-mail endpoint')
              let to: string | undefined
              for (let attempt = 0; to === undefined && attempt < 400; attempt += 1) {
                const readout = await call(url, 'read_mail', {})
                const peers = readout.peers as
                  | Array<{ workerId: string; label: string }>
                  | undefined
                to = peers?.find((peer) => peer.label === 'reader')?.workerId
                if (to === undefined) await new Promise((resolve) => setTimeout(resolve, 10))
              }
              if (to === undefined) throw new Error('the reader never went live')
              for (let n = 0; n < sends; n += 1) {
                replies.push(
                  await call(url, 'send_mail', {
                    to,
                    subject: `finding ${n}`,
                    body: 'b'.repeat(6_000),
                  }),
                )
              }
              finish()
            } else await sent
            const out = name === 'writer' ? { sends } : { read: true }
            artifact = {
              out,
              outRef: contentAddress(out),
              verdict: { valid: true, score: 1 },
              spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
            }
            return artifact
          },
          async teardown() {
            return { destroyed: true }
          },
          resultArtifact() {
            if (!artifact) throw new Error(`${name} has not executed`)
            return artifact
          },
        },
      }
      return { name, act: async () => '', executorSpec }
    }
    // The root is a harness-driven manager: this driver calls Runtime's coordination tools over
    // HTTP, as a harness would. It starts both workers, then submits once the writer is done. A
    // submission while a worker is still open is refused and the turn ends; Runtime wakes the
    // driver with each settle, and it submits again.
    const driveHarness: DriveHarness = async ({ coordinationMcpUrl, coordinationMcpHeaders }) => {
      turns += 1
      if (turns === 1) {
        for (const name of ['reader', 'writer']) {
          const spawned = await call(
            coordinationMcpUrl,
            'spawn_worker',
            { profile: { name }, task: `${name}: exchange mail`, label: name },
            coordinationMcpHeaders,
          )
          if (typeof spawned.workerId !== 'string') {
            throw new Error(`spawn of ${name} failed: ${JSON.stringify(spawned)}`)
          }
        }
        return
      }
      await sent
      await call(
        coordinationMcpUrl,
        'submit_result',
        { result: { writer: { sends } } },
        coordinationMcpHeaders,
      )
    }
    const result = await runGraph(graphFromStored(loaded.graph), {
      runId,
      runDir: join(directory, runId),
      perWorker: { maxIterations: 1, maxTokens: 1000 },
      driverRetry: { enabled: false },
      makeLeafAgent,
      driveHarness,
    })
    return { loaded, replies, received, result }
  }

  // The file names one limit: two sends per worker. The third is refused with its reason.
  const limited = await run({ limits: { maxSentPerWorker: 2 } }, 'mail-limited', 3)
  expect(limited.loaded.graph.peerMail).toEqual({ limits: { maxSentPerWorker: 2 } })
  expect(limited.replies).toEqual([
    expect.objectContaining({ delivered: true }),
    expect.objectContaining({ delivered: true }),
    { delivered: false, outcome: 'send-quota-exhausted' },
  ])
  expect(limited.received).toBe(2)
  expect(limited.result.result.kind, JSON.stringify(limited.result.result)).toBe('winner')

  // The file turns mail on and names no limit: nothing is capped, so twelve 6,000-byte sends land.
  const open = await run({}, 'mail-open', 12)
  expect(open.replies).toHaveLength(12)
  for (const reply of open.replies) expect(reply).toMatchObject({ delivered: true })
  expect(open.received).toBe(12)
  // The limits are part of the design: they move the digest.
  expect(open.loaded.graph.digest).not.toBe(limited.loaded.graph.digest)
  // One owner per setting: the file's mail and the caller's option together are refused.
  expect(() =>
    runGraph(graphFromStored(open.loaded.graph), {
      runId: 'mail-two-owners',
      peerMail: true,
      makeLeafAgent: scripted(() => ({}), []),
    }),
  ).toThrow('two owners')
}, 120_000)

it('runs peers of four from its stored file: a convener starts four members who write to each other', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'graph-file-peers-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = example('peers-of-four')
  const loaded = await loadGraphFile(file)
  expect(loaded.graph.nodes.map((node) => node.id)).toEqual([
    'convener',
    'member-1',
    'member-2',
    'member-3',
    'member-4',
  ])
  // One delegates edge per member, each spawned once; mail is on and every limit is off.
  expect(loaded.graph.edges.map((edge) => [edge.kind, edge.from, edge.to])).toEqual(
    [1, 2, 3, 4].map((n) => ['delegates', 'convener', `member-${n}`]),
  )
  expect(loaded.graph.peerMail).toEqual({})
  expect(storedDigest(loaded.graph)).toBe(loaded.graph.digest)
  expect((await loadGraphFile(file, { params: { size: 3 } })).graph.digest).not.toBe(
    loaded.graph.digest,
  )

  const call = async (
    url: string,
    name: string,
    args: Record<string, unknown>,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<Record<string, unknown>> => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    })
    const reply = (await response.json()) as {
      result?: { structuredContent?: Record<string, unknown> }
    }
    return reply.result?.structuredContent ?? { reply }
  }
  type Readout = {
    peers?: Array<{ workerId: string; label: string }>
    inbox?: Array<{ from: string; body: string }>
  }
  const members = [1, 2, 3, 4].map((n) => `member-${n}`)
  const question = 'which option?'
  const heard = new Map<string, string[]>()
  let finish = (): void => {}
  const allSettled = new Promise<void>((resolve) => {
    finish = resolve
  })
  // Each member waits until every other member is live, writes each of them its finding, and
  // settles once it has read one letter from every other member.
  const makeLeafAgent = (profile: AgentProfile, context?: WorkerSpawnContext) => {
    const name = profile.name ?? 'unnamed'
    let artifact: ExecutorResult<unknown> | undefined
    const executorSpec: AgentSpec = {
      profile,
      harness: null,
      executor: {
        runtime: 'scripted-peers',
        deliver: () => true,
        async execute() {
          const url = context?.peerMailUrl
          if (!url) throw new Error(`${name} was minted no peer-mail endpoint`)
          const others = members.filter((member) => member !== name)
          let peers: Array<{ workerId: string; label: string }> = []
          for (let attempt = 0; attempt < 400; attempt += 1) {
            peers = ((await call(url, 'read_mail', {})) as Readout).peers ?? []
            if (others.every((label) => peers.some((peer) => peer.label === label))) break
            await new Promise((resolve) => setTimeout(resolve, 10))
          }
          for (const label of others) {
            const to = peers.find((peer) => peer.label === label)?.workerId
            if (to === undefined) throw new Error(`${name} never saw ${label} live`)
            const sent = await call(url, 'send_mail', {
              to,
              subject: 'finding',
              body: `${name} answers B`,
            })
            if (sent.delivered !== true)
              throw new Error(`${name} -> ${label}: ${JSON.stringify(sent)}`)
          }
          let inbox: NonNullable<Readout['inbox']> = []
          for (let attempt = 0; inbox.length < others.length && attempt < 400; attempt += 1) {
            inbox = ((await call(url, 'read_mail', {})) as Readout).inbox ?? []
            if (inbox.length < others.length)
              await new Promise((resolve) => setTimeout(resolve, 10))
          }
          const from = inbox
            .map((letter) => peers.find((peer) => peer.workerId === letter.from)?.label ?? '?')
            .sort()
          heard.set(name, from)
          if (heard.size === members.length) finish()
          const out = { answer: 'B', heard: from }
          artifact = {
            out,
            outRef: contentAddress(out),
            verdict: { valid: true, score: 1 },
            spent: { iterations: 1, tokens: { input: 0, output: 0 }, usd: 0, ms: 0 },
          }
          return artifact
        },
        async teardown() {
          return { destroyed: true }
        },
        resultArtifact() {
          if (!artifact) throw new Error(`${name} has not executed`)
          return artifact
        },
      },
    }
    return { name, act: async () => '', executorSpec }
  }
  // The convener is a harness-driven root: this driver calls Runtime's coordination tools over
  // HTTP, as its harness would. It starts every member, then submits once all have settled.
  const tasks: unknown[] = []
  const prompts: Array<string | undefined> = []
  const driveHarness: DriveHarness = async ({
    task,
    systemPrompt,
    coordinationMcpUrl,
    coordinationMcpHeaders,
  }) => {
    tasks.push(task)
    prompts.push(systemPrompt)
    if (tasks.length === 1) {
      for (const label of members) {
        const spawned = await call(
          coordinationMcpUrl,
          'spawn_worker',
          { profile: { name: label }, task: `${label}: one share of the question`, label },
          coordinationMcpHeaders,
        )
        if (typeof spawned.workerId !== 'string') {
          throw new Error(`spawn of ${label} failed: ${JSON.stringify(spawned)}`)
        }
      }
      return
    }
    await allSettled
    await call(
      coordinationMcpUrl,
      'submit_result',
      { result: { answer: 'B', by: members } },
      coordinationMcpHeaders,
    )
  }
  const result = await runGraph(graphFromStored(loaded.graph), {
    runId: 'peers-of-four',
    runDir: join(directory, 'peers-of-four'),
    trigger: { question },
    driverRetry: { enabled: false },
    makeLeafAgent,
    driveHarness,
  })
  expect(result.result.kind, JSON.stringify(result.result)).toBe('winner')
  // The question reached the convener as run data, beside the file's own prompt.
  expect(JSON.stringify(tasks[0])).toContain(question)
  expect(prompts[0]).toContain('Start every member')
  // Every member read one letter from each of the other three, through no limit at all.
  expect(Object.fromEntries(heard)).toEqual(
    Object.fromEntries(members.map((name) => [name, members.filter((other) => other !== name)])),
  )
}, 120_000)

it('draws uniformly: a seeded simulation of the uniformity test rejects at its nominal rate', () => {
  // The procedure is the draw. Each batch draws `size` times over fresh (seed, edge, firing)
  // triples from the repository's seeded stream and runs a chi-square goodness-of-fit test at the
  // 5% level. A uniform draw is rejected in about 5% of batches; the biased chooser beside it, fed
  // by the same stream, shows the same test rejects a choice that is not uniform.
  const critical: Readonly<Record<number, number>> = { 2: 3.841, 3: 5.991, 5: 9.488, 8: 14.067 }
  const random = mulberry32(20261202)
  const batches = 300
  const size = 300
  const rejects = (count: number, choose: () => number): number => {
    let rejected = 0
    for (let batch = 0; batch < batches; batch += 1) {
      const seen = Array.from({ length: count }, () => 0)
      for (let draw = 0; draw < size; draw += 1) {
        const index = choose()
        seen[index] = (seen[index] ?? 0) + 1
      }
      const expected = size / count
      const statistic = seen.reduce((sum, hits) => sum + (hits - expected) ** 2 / expected, 0)
      if (statistic > (critical[count] as number)) rejected += 1
    }
    return rejected / batches
  }
  for (const count of [2, 3, 5, 8]) {
    const drawn = rejects(count, () =>
      routeDrawIndex(
        {
          seed: Math.floor(random() * 2 ** 32),
          edge: `routes:tally#${1 + Math.floor(random() * 4)}->explorer`,
          firing: 1 + Math.floor(random() * 8),
        },
        count,
      ),
    )
    expect(drawn, `false-rejection rate over ${count} elements`).toBeGreaterThan(0.01)
    expect(drawn, `false-rejection rate over ${count} elements`).toBeLessThan(0.1)
    const biased = rejects(count, () => Math.floor(random() ** 1.5 * count))
    expect(biased, `rejection rate of a biased choice over ${count} elements`).toBeGreaterThan(0.9)
  }
  // The draw is a pure function: the same seed, edge and firing give the same index, every time.
  const draw = { seed: 42, edge: 'routes:tally#2->explorer', firing: 3 }
  expect(routeDrawIndex(draw, 7)).toBe(routeDrawIndex({ ...draw }, 7))
  expect(() => routeDrawIndex(draw, 0)).toThrow('positive integer')
}, 120_000)

// Campaign-10 as a design: the lead plan's verification market on the twisting statement (Drew, 2026-12-03). Loaded and bound,
// never run here: per-node budgets, replicas bound from a parameter, blind referees that receive the claim and its receipts and
// never a finder, and one ledger check with three routes in. One digest per design; another replica count is another design.
it('loads the Campaign-10 design from its file: budgets per node, replicas from a parameter, blind referees, a ledger check', async () => {
  const file = example('campaign-twisting-statement')
  const loaded = await loadGraphFile(file, { params: { computeReplicas: 3 } })
  const again = await loadGraphFile(file, { params: { computeReplicas: 3 } })
  expect(again.graph.digest).toBe(loaded.graph.digest)
  expect(storedDigest(loaded.graph)).toBe(loaded.graph.digest)
  expect(() => graphFromStored(loaded.graph)).not.toThrow()
  const ids = loaded.graph.nodes.map((node) => node.id)
  for (const id of [
    'finder-yang',
    'finder-brandt',
    'reconcile',
    'm1-check',
    'satisfiable-check',
    'ledger',
    'referees-joined',
    'example',
    'referee-1',
    'referee-2',
    'obstruction',
    'obstruction-check',
  ])
    expect(ids, id).toContain(id)
  expect(ids.filter((id) => id.startsWith('numerics-')).sort()).toEqual([
    'numerics-1',
    'numerics-2',
    'numerics-3',
  ])
  const edges = loaded.graph.edges as Array<{ kind: string; to?: unknown; evidence?: unknown }>
  const toReferees = edges.filter((edge) => {
    const to = JSON.stringify(edge.to)
    return /referee-\d/.test(to)
  })
  expect(toReferees).toHaveLength(1)
  const evidence = JSON.stringify(toReferees[0].evidence)
  for (const receipt of ['reconcile', 'm1-check', 'numerics', 'satisfiable-check'])
    expect(evidence, receipt).toContain(receipt)
  expect(evidence, 'a referee never sees a finder').not.toContain('finder')
  expect(edges.filter((edge) => JSON.stringify(edge.to).includes('ledger'))).toHaveLength(4)
  const two = await loadGraphFile(file, { params: { computeReplicas: 2 } })
  expect(two.graph.digest).not.toBe(loaded.graph.digest)
  expect(two.graph.nodes.map((node) => node.id).filter((id) => id.startsWith('numerics-'))).toEqual(
    ['numerics-1', 'numerics-2'],
  )
})
