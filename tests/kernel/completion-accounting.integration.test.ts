import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  createExecutor,
  createFileRunContext,
  createSupervisor,
  gateOnDeliverable,
  mapExecutorResult,
} from '../../src/runtime'
import type { Agent } from '../../src/runtime/supervise/types'
import { testAgentProfile } from './test-agent-profile'

it.each(['deliverable', 'map'] as const)(
  'retains the completed router receipt when cancellation interrupts an asynchronous %s',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'completion-accounting-'))
    let checking!: () => void
    const checkStarted = new Promise<void>((resolve) => {
      checking = resolve
    })
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const hold = async () => {
      checking()
      await released
    }
    const factory = createExecutor({
      backend: 'router-tools',
      routerBaseUrl: 'http://unused.invalid/v1',
      routerKey: 'offline',
      tools: [],
      executeToolCall: async () => 'unused',
      complete: async () => ({
        model: 'offline-test-model',
        choices: [{ message: { content: 'finished' } }],
        usage: { prompt_tokens: 5617, completion_tokens: 4852 },
      }),
    })
    const worker: Agent<unknown, string> = {
      name: 'worker',
      act: async () => 'unused',
      executorSpec: {
        profile: testAgentProfile('worker', { harness: 'cli-base' }),
        harness: null,
        executorFactory(spec, ctx) {
          const inner = factory(spec, ctx)
          return mode === 'deliverable'
            ? gateOnDeliverable(inner, {
                check: async () => {
                  await hold()
                  return true
                },
              })
            : mapExecutorResult(inner, async (result) => {
                await hold()
                return result
              })
        },
      },
    }
    try {
      const runId = 'cancel-during-completion'
      await createSupervisor<unknown, string>().run(
        {
          name: 'root',
          async act(task, scope) {
            const spawn = scope.spawn(worker, task, {
              budget: { maxIterations: 1, maxTokens: 20000 },
            })
            if (!spawn.ok) throw new Error(spawn.reason)
            await checkStarted
            spawn.handle.abort('owner accepted a different result')
            await scope.next()
            return 'done'
          },
        },
        'task',
        {
          ...createFileRunContext(directory),
          resume: false,
          runId,
          budget: { maxIterations: 4, maxTokens: 30000 },
        },
      )
      const events = (await createFileRunContext(directory).journal.loadTree(runId)) ?? []
      const cancelled = events.find((e) => e.kind === 'cancelled')
      if (cancelled?.kind !== 'cancelled') throw new Error('missing child cancellation')
      expect(cancelled.spent?.tokens).toMatchObject({ input: 5617, output: 4852 })
      expect(cancelled.spent?.tokensKnown).not.toBe(false)
      expect(cancelled.spent?.usdKnown).toBe(false)
    } finally {
      release()
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it('preserves split accounting and terminal result flags through a recovered stream and an asynchronous mapper', async () => {
  const reported = {
    iterations: 1,
    tokens: { input: 7, output: 5 },
    usd: 0,
    usdKnown: false as const,
    ms: 1,
  }
  const reservation = { ...reported, tokens: { input: 12, output: 8 } }
  const split = { reported, reservation }
  const terminal = {
    outRef: 'original',
    out: { count: 12 },
    spent: reported,
    outputFormat: 'json' as const,
    outcome: { success: false, error: 'partial output' },
    teardown: {
      failed: true as const,
      error: 'provider cleanup failed',
      at: new Date(0).toISOString(),
    },
  }
  let reading = true
  let mapping!: () => void
  const started = new Promise<void>((resolve) => {
    mapping = resolve
  })
  let finish!: () => void
  const released = new Promise<void>((resolve) => {
    finish = resolve
  })
  const wrapped = mapExecutorResult(
    gateOnDeliverable(
      {
        runtime: 'router',
        execute: async () => terminal,
        async *recover() {
          yield { kind: 'tokens' as const, ...reported.tokens }
        },
        resultArtifact: () => terminal,
        accounting: () => (reading ? split : undefined),
        teardown: async () => ({ destroyed: true }),
      },
      { check: () => true },
    ),
    async (result) => {
      // Capture the delegate split before the mapper starts, even if it then becomes unavailable.
      reading = false
      mapping()
      await released
      return { outRef: 'mapped', out: { value: result.out.count } }
    },
  )
  const controller = new AbortController()
  const stream = wrapped.recover!('again', controller.signal)
  if (!(Symbol.asyncIterator in stream)) throw new Error('expected the recovered stream')
  const draining = (async () => {
    for await (const _event of stream) {
      /* drain */
    }
  })()
  try {
    await started
    controller.abort('cancel during processing')
    expect(wrapped.accounting?.()).toEqual(split)
  } finally {
    finish()
    await draining
  }
  expect(wrapped.resultArtifact()).toEqual({ ...terminal, outRef: 'mapped', out: { value: 12 } })
})
