import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it, vi } from 'vitest'
import type {
  Agent,
  AgentSpec,
  DriveHarness,
  Executor,
  SuperviseOptions,
  UsageEvent,
} from '../../src/runtime'
import { FileSpawnJournal } from '../../src/runtime'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createRootHandle } from '../../src/runtime/supervise/supervisor'
import { testContinuation } from '../helpers/continuation'
import { jsonRpc } from '../helpers/coordination-http'
import { runGraphForTest, superviseForTest } from '../helpers/runtime-with-test-brain'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

/*
 * A worker finishes, and the root is still in its first turn when the run's deadline stops it. The
 * root never reads the result. Only its own check may still turn that result into the run's answer,
 * and never over an answer that check has already accepted from the root.
 */

const DEADLINE_MS = 4_000
const ANSWER = { answer: 42 }
const isAnswer = (out: unknown) => JSON.stringify(out) === JSON.stringify(ANSWER)

/** A worker that finishes at once, or one that works until its run stops it. */
function testWorker(name: string, out: unknown, endless = false): Agent<unknown, unknown> {
  const spent = { iterations: 1, tokens: { input: 5, output: 5 }, usd: 0, ms: 0 }
  const executor: Executor<unknown> = {
    runtime: 'router',
    async *execute(_task: unknown, signal: AbortSignal) {
      if (endless)
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        )
      yield { kind: 'iteration' } as UsageEvent
      yield { kind: 'tokens', input: 5, output: 5 } as UsageEvent
      yield { kind: 'cost', usd: 0, usdKnown: true, provenance: 'provider-receipt' } as UsageEvent
    },
    teardown: async () => ({ destroyed: true }),
    resultArtifact: () => ({
      outRef: `work:${name}`,
      out,
      verdict: { valid: true, score: 1 },
      spent,
    }),
  }
  const executorSpec: AgentSpec = { profile: testAgentProfile(name), harness: null, executor }
  return Object.assign({ name, act: async () => out }, { executorSpec })
}

// A worker whose profile names no Runtime tool inherits the root's spawn right, and then a harness
// root's worker is a manager that would itself drive the busy harness. This one only works.
const spawn = {
  profile: testAgentProfile('worker', {
    tools: { agent_runtime_coordination_spawn_worker: false },
  }),
  task: 'Find the answer.',
}

// The stopped turn returns after its run settles and records that attempt then, so directories go last.
const directories: string[] = []
afterAll(async () => {
  for (const directory of directories)
    await rm(directory, { recursive: true, force: true, maxRetries: 10 })
})

/** Run one root that spawns a worker and stays in that turn until the run settles. */
async function busyRoot(
  arm: 'harness' | 'router',
  work: unknown,
  options: Pick<
    SuperviseOptions,
    'deliverable' | 'finalizer' | 'signal' | 'rootHandle' | 'runtimeLimits'
  >,
) {
  const directory = await mkdtemp(join(tmpdir(), 'deadline-finished-work-'))
  directories.push(directory)
  const journal = new FileSpawnJournal(join(directory, 'spawn-journal.jsonl'))
  let endTurn!: () => void
  const turnEnds = new Promise<void>((resolve) => {
    endTurn = resolve
  })
  const driveHarness: DriveHarness = async ({ coordinationMcpUrl }) => {
    await jsonRpc(coordinationMcpUrl, 'tools/call', { name: 'spawn_worker', arguments: spawn })
    await turnEnds
  }
  let spawned = false
  const brain = async () => {
    if (spawned) await turnEnds
    const toolCalls = spawned
      ? []
      : [{ id: 'spawn', name: 'spawn_worker', arguments: JSON.stringify(spawn) }]
    spawned = true
    return { content: '', toolCalls }
  }
  const startedAt = Date.now()
  const result = await superviseForTest(
    testAgentProfile('root', {
      harness: arm === 'harness' ? 'pi' : 'cli-base',
      tools: runtimeToolDeclarations('spawn_worker'),
    }),
    'Delegate, then deliver the answer.',
    {
      runId: 'busy-root',
      journal,
      budget: { maxIterations: 20, maxTokens: 1_000, deadlineMs: DEADLINE_MS },
      perWorker: { maxIterations: 4, maxTokens: 100 },
      makeLeafAgent: () => testWorker('worker', work),
      ...(arm === 'harness' ? { driveHarness, continuation: testContinuation() } : { brain }),
      ...options,
    },
  ).finally(endTurn)
  // The worker's result was committed while the root was still in its turn.
  const settled = (await journal.loadTree('busy-root'))?.find((event) => event.kind === 'settled')
  expect(settled, JSON.stringify(settled)).toMatchObject({
    status: 'done',
    verdict: { valid: true },
  })
  expect(Date.parse(settled!.at)).toBeLessThan(startedAt + DEADLINE_MS)
  expect(Date.now()).toBeGreaterThanOrEqual(startedAt + DEADLINE_MS)
  return result
}

/** The run ended on its deadline and still accounts for the worker's ten tokens. */
const endedOnDeadline = {
  kind: 'no-winner',
  reason: 'deadline',
  spentTotal: { tokens: { input: 5, output: 5 } },
}

for (const arm of ['harness', 'router'] as const) {
  it.concurrent.each([
    {
      name: 'wins with a result that passes its check',
      work: ANSWER,
      options: { deliverable: { check: isAnswer } },
      ends: { kind: 'winner', out: ANSWER, spentTotal: { tokens: { input: 5, output: 5 } } },
    },
    {
      name: 'ends on its deadline when the result is only a part',
      work: { part: 'one' },
      options: { deliverable: { check: isAnswer } },
      ends: endedOnDeadline,
    },
    {
      name: 'reports a check that throws',
      work: ANSWER,
      options: {
        deliverable: {
          check: () => {
            throw new Error('oracle unavailable')
          },
        },
      },
      ends: endedOnDeadline,
      because: 'parent completion check threw: oracle unavailable',
    },
    {
      name: 'reports a finalizer that throws',
      work: ANSWER,
      options: {
        deliverable: { check: isAnswer },
        finalizer: () => {
          throw new Error('cannot assemble the report')
        },
      },
      ends: endedOnDeadline,
      because: 'cannot assemble the report',
    },
    {
      name: 'reports a check that never answers',
      work: ANSWER,
      options: {
        deliverable: { check: () => new Promise<boolean>(() => undefined) },
        runtimeLimits: { 'accepted-result-silence-seconds': 0.3 },
      },
      ends: endedOnDeadline,
      because: 'gave no answer in time',
    },
  ])(`a busy ${arm} root $name`, async ({ work, options, ends, because }) => {
    const result = await busyRoot(arm, work, options)
    expect(result).toMatchObject(ends)
    const failure = result.kind === 'no-winner' ? result : undefined
    const reported = failure?.reason === 'deadline' ? failure.finalCheckError?.message : undefined
    if (because === undefined) expect(reported).toBeUndefined()
    else expect(reported).toContain(because)
  })
}

it.concurrent.each([
  { by: 'its signal', root: undefined },
  { by: 'its root handle', root: createRootHandle<unknown>() },
])('a cancel through $by during that check ends the run without an answer', async ({ root }) => {
  const operator = new AbortController()
  const result = await busyRoot('harness', ANSWER, {
    ...(root === undefined ? { signal: operator.signal } : { rootHandle: root }),
    deliverable: {
      check: () => {
        if (root === undefined) operator.abort(new Error('an operator stopped it'))
        else root.abort('an operator stopped it')
        return new Promise<boolean>(() => undefined)
      },
    },
  })
  expect(result).toMatchObject(endedOnDeadline)
  expect(result).not.toHaveProperty('finalCheckError')
})

it.concurrent("keeps the root's accepted answer over a worker's draft", async () => {
  const directory = await mkdtemp(join(tmpdir(), 'deadline-accepted-answer-'))
  directories.push(directory)
  const at = (name: string) => join(directory, name)
  const accepted = { ...ANSWER, by: 'root' }
  let endTurn!: () => void
  const turnEnds = new Promise<void>((resolve) => {
    endTurn = resolve
  })
  let turns = 0
  const driveHarness: DriveHarness = async ({ coordinationMcpUrl }) => {
    turns += 1
    const call = (name: string, args: object) =>
      jsonRpc(coordinationMcpUrl, 'tools/call', { name, arguments: args })
    await call('spawn_worker', spawn)
    const { journal } = createFileRunContext(at('run'))
    await vi.waitFor(async () =>
      expect((await journal.loadTree('accepted'))?.map((event) => event.kind)).toContain('settled'),
    )
    await call('submit_result', { result: accepted })
    // What a process leaves that dies here. A lock belongs to the directory it was taken in.
    await cp(at('run'), at('died'), {
      recursive: true,
      filter: (path) => !path.endsWith('supervise.lock') && !path.endsWith('.tmp'),
    })
    await turnEnds
  }
  const start = (name: string) =>
    superviseForTest(
      testAgentProfile('root', {
        harness: 'pi',
        tools: runtimeToolDeclarations('spawn_worker', 'submit_result'),
      }),
      'Delegate, improve the draft, then deliver the answer.',
      {
        runId: 'accepted',
        runDir: at(name),
        budget: { maxIterations: 20, maxTokens: 1_000, deadlineMs: DEADLINE_MS },
        perWorker: { maxIterations: 4, maxTokens: 100 },
        makeLeafAgent: () => testWorker('worker', { ...ANSWER, by: 'worker' }),
        driveHarness,
        continuation: testContinuation(),
        deliverable: { check: (out) => (out as { answer?: unknown }).answer === ANSWER.answer },
        runtimeLimits: { 'accepted-result-silence-seconds': 0.3 },
      },
    )
  // The submitting turn goes silent, so the deadline stops it.
  expect(await start('run').finally(endTurn)).toMatchObject({ kind: 'winner', out: accepted })
  // Resumed after its deadline, the run gives its root no turn at all.
  expect(await start('died')).toMatchObject({ kind: 'winner', out: accepted })
  expect(turns).toBe(1)
})

it.concurrent('a flow stopped before all its parts are done has no answer', async () => {
  const node = (id: string) => ({ id, profile: testAgentProfile(id, { harness: 'cli-base' }) })
  const { result } = await runGraphForTest(
    {
      nodes: [node('fast'), node('slow')],
      entry: [
        { node: 'fast', task: 'one half' },
        { node: 'slow', task: 'the other half' },
      ],
      edges: [],
      deliverable: { describe: 'both halves', check: () => true },
      budget: { maxIterations: 200, maxTokens: 1_000_000, deadlineMs: DEADLINE_MS },
    },
    {
      runId: 'half-flow',
      makeLeafAgent: (profile) =>
        testWorker(profile.name ?? 'leaf', { did: profile.name }, profile.name === 'slow'),
    },
  )
  expect(result).toMatchObject({ kind: 'no-winner', reason: 'deadline' })
})
