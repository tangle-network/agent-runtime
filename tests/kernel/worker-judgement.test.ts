/** A worker's output can be recorded as bad without changing how the worker settles. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryResultBlobStore } from '../../src/durable/in-memory-spawn-stores'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { replaySpawnTree } from '../../src/durable/spawn-journal/replay'
import type { CoordinationEvent } from '../../src/mcp/tools/coordination-events'
import { serveCoordinationMcpForManager } from '../../src/runtime/supervise/coordination-mcp'
import type { JudgeWorker } from '../../src/runtime/supervise/judgement'
import { createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { Agent, AgentSpec, Executor, ExecutorResult } from '../../src/runtime/supervise/types'
import { jsonRpc, wakeInput } from '../helpers/coordination-http'
import { testAgentProfile } from './test-agent-profile'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/** One worker that finishes at once, or on its first message when `waits`. */
function leaf(order: string[], waits = false): Agent<unknown, unknown> {
  let release = () => {}
  const steered = new Promise<void>((resolve) => {
    release = resolve
  })
  const artifact: ExecutorResult<unknown> = {
    outRef: 'result',
    out: { answer: 41 },
    verdict: { valid: true, score: 1 },
    spent: { iterations: 1, tokens: { input: 5, output: 5 }, usd: 0, ms: 0 },
  }
  const executor: Executor<unknown> = {
    runtime: 'router',
    execute: async () => {
      if (waits) await steered
      return artifact
    },
    deliver: () => {
      release()
      return true
    },
    teardown: async () => {
      order.push('teardown')
      return { destroyed: true }
    },
    resultArtifact: () => artifact,
  }
  const spec: AgentSpec = { profile: testAgentProfile('worker'), harness: null, executor }
  return { name: 'worker', act: async () => artifact.out, executorSpec: spec } as Agent<
    unknown,
    unknown
  > & { executorSpec: AgentSpec }
}

type Call = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>

async function run(
  drive: (call: Call, wake: () => Promise<unknown>) => Promise<void>,
  options: { judgeWorker?: JudgeWorker; waits?: boolean; order?: string[] } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'worker-judgement-'))
  roots.push(root)
  const journal = new FileSpawnJournal(join(root, 'spawn-journal.jsonl'))
  const blobs = new InMemoryResultBlobStore()
  const events: CoordinationEvent[] = []
  let shown: ReadonlyArray<Record<string, unknown>> = []
  const manager: Agent<unknown, unknown> = {
    name: 'manager',
    async act(_task, scope) {
      const { handle, controls } = await serveCoordinationMcpForManager({
        scope,
        blobs,
        makeWorkerAgent: () => leaf(options.order ?? [], options.waits),
        perWorker: { maxIterations: 4, maxTokens: 1000 },
        toolNames: ['spawn_worker', 'steer_agent'],
        authentication: true,
        onEvent: (event) => {
          events.push(event)
        },
      })
      try {
        await drive(
          async (name, args) => {
            const reply = await jsonRpc(
              handle.url,
              'tools/call',
              { name, arguments: args },
              handle.headers,
            )
            expect(reply.error).toBeUndefined()
            const text = (reply.result as { content: Array<{ text: string }> }).content[0]!.text
            return text.startsWith('{') ? JSON.parse(text) : { text }
          },
          () => controls.awaitWake(wakeInput()),
        )
        shown = handle.settled() as unknown as ReadonlyArray<Record<string, unknown>>
        return shown.find((worker) => worker.valid === true)?.outRef
      } finally {
        await handle.close()
      }
    },
  }
  const result = await createSupervisor<unknown, unknown>().run(manager, 'go', {
    budget: { maxIterations: 100, maxTokens: 100_000 },
    runId: 'run',
    journal,
    blobs,
    executors: createExecutorRegistry(),
    maxDepth: 3,
    ...(options.judgeWorker === undefined ? {} : { judgeWorker: options.judgeWorker }),
  })
  const recorded = new FileSpawnJournal(join(root, 'spawn-journal.jsonl'))
  const tree = (await recorded.loadTree('run')) ?? []
  const settled = tree.flatMap((event) =>
    event.kind === 'settled' && event.id !== 'run' ? [event] : [],
  )
  const replayed = await replaySpawnTree(recorded, blobs, 'run')
  return { result, settled, shown, events, tree, replayed }
}

const spawnOne =
  (goodWhen?: unknown) =>
  async (call: Call, wake: () => Promise<unknown>): Promise<void> => {
    await call('spawn_worker', {
      profile: {},
      task: 'answer',
      ...(goodWhen === undefined ? {} : { goodWhen }),
    })
    await wake()
  }

describe('a worker judgement', () => {
  it('records a failed worker with its reason and judge, and changes nothing else', async () => {
    const order: string[] = []
    const goodWhen = { command: 'node check.mjs', criterion: 'The answer is 42.' }
    const asked: unknown[] = []
    const judged = await run(spawnOne(goodWhen), {
      order,
      judgeWorker: (input) => {
        order.push('judge')
        asked.push([input.node.nodeId, input.goodWhen, input.out])
        return { result: 'fail', reason: 'the answer is 41', by: 'node check.mjs' }
      },
    })
    const plain = await run(spawnOne())

    const judgement = { result: 'fail', reason: 'the answer is 41', by: 'node check.mjs' }
    expect(asked).toEqual([['run:s0', goodWhen, { answer: 41 }]])
    // The judge reads the worker's environment, so it answers before that environment is released.
    expect(order).toEqual(['judge', 'teardown'])
    expect(judged.settled).toMatchObject([{ status: 'done', judgement }])
    expect(judged.shown).toMatchObject([{ valid: true, judgement }])
    expect(judged.replayed).toMatchObject([{ kind: 'done', judgement }])
    expect(judged.tree.find((event) => event.id === 'run:s0')).toMatchObject({
      kind: 'spawned',
      goodWhen,
    })
    // Completion, selection and spend read exactly as they do for a worker nobody judged.
    expect(judged.settled[0]?.verdict).toEqual(plain.settled[0]?.verdict)
    expect(judged.settled[0]?.spent).toEqual(plain.settled[0]?.spent)
    expect(judged.result).toMatchObject({ kind: plain.result.kind })
    expect(plain.settled[0]).not.toHaveProperty('judgement')
  })

  it.each([
    [
      'nothing was named',
      undefined,
      () => ({ result: 'pass', reason: '', by: '' }),
      'named nothing',
    ],
    [
      'the judge throws',
      { criterion: 'good' },
      () => Promise.reject(new Error('box gone')),
      'box gone',
    ],
    [
      'the answer is unreadable',
      { criterion: 'good' },
      () => ({ result: 'maybe' }),
      'no pass, fail',
    ],
    ['the run has no judge', { criterion: 'good' }, undefined, 'no judge'],
  ])('is not judged when %s', async (_name, goodWhen, judge, reason) => {
    const { settled } = await run(spawnOne(goodWhen), {
      ...(judge === undefined ? {} : { judgeWorker: judge as JudgeWorker }),
    })
    expect(settled).toMatchObject([
      {
        status: 'done',
        verdict: { valid: true, score: 1 },
        judgement: { result: 'not-judged', reason: expect.stringContaining(reason) },
      },
    ])
  })
})

describe('what a steer was meant to change', () => {
  const expectation = {
    change: 'the tests pass',
    check: 'npm test',
    withinMinutes: 10,
    alternatives: ['start a second worker'],
  }
  it.each([
    ['records it beside the instruction', expectation, expectation],
    ['sends the steer when none was given', undefined, undefined],
    ['sends the steer when it is unreadable', { withinMinutes: 'soon' }, undefined],
  ])('%s', async (_name, given, recorded) => {
    let reply: unknown
    const { events } = await run(
      async (call, wake) => {
        const { workerId } = await call('spawn_worker', { profile: {}, task: 'wait' })
        reply = await call('steer_agent', {
          workerId,
          instruction: 'fix the tests first',
          ...(given === undefined ? {} : { expect: given }),
        })
        await wake()
      },
      { waits: true },
    )
    expect(reply).toMatchObject({ delivered: true })
    const instruction = events.find((event) => event.type === 'instruction')
    expect(instruction).toMatchObject({ instruction: { instruction: 'fix the tests first' } })
    expect(
      instruction?.type === 'instruction' ? instruction.instruction.expect : 'no instruction',
    ).toEqual(recorded)
  })
})
