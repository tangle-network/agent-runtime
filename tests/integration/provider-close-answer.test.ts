/**
 * What a provider answers when Runtime closes its environment decides what the receipt says.
 *
 * cli-bridge can close an environment while an agent's process is not proven gone. Runtime read no
 * answer from `destroy()`, so every close that did not throw became `destroyed: true`. A run that
 * Runtime only streams has no exact stop before the close, so the close is the one place that says it.
 */

import type {
  AgentEnvironment,
  AgentEnvironmentCapabilities,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  InMemoryResultBlobStore,
  InMemorySpawnJournal,
} from '../../src/durable/in-memory-spawn-stores'
import { UnprovenCloseError } from '../../src/runtime/environment-close-answer'
import { destroyInteractiveEnvironment } from '../../src/runtime/retained-interactive-lifecycle'
import {
  bindScopeRetainedOwnerProvider,
  registerScopeRetainedOwner,
  releaseScopeRetainedOwnerEnvironment,
  scopeRetainedOwnerContext,
} from '../../src/runtime/supervise/retained-scope-owner'
import { createExecutor, createExecutorRegistry } from '../../src/runtime/supervise/runtime'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { testAgentProfile } from '../kernel/test-agent-profile'

const MAY_RUN = { agentMayStillBeRunning: [{ runId: 'run-7' }] }

let environments = 0

/** A provider whose turn only streams, answering each close with the next of `answers`; an Error is thrown. */
function streamingProvider(answers: readonly unknown[]) {
  const left = [...answers]
  const closes: unknown[] = []
  const environment = {
    id: `env-${++environments}`,
    provider: 'streaming-stand-in',
    status: async () => 'running',
    destroy: async () => {
      const answer = left.shift()
      closes.push(answer)
      if (answer instanceof Error) throw answer
      return answer
    },
    async *stream(): AsyncGenerator<AgentEnvironmentEvent> {
      yield { type: 'text', data: { text: 'done' } } as AgentEnvironmentEvent
      yield { type: 'done', data: { outcome: { type: 'completed' } } } as AgentEnvironmentEvent
    },
  } as unknown as AgentEnvironment
  const provider: AgentEnvironmentProvider = {
    name: 'streaming-stand-in',
    capabilities: () => ({}) as AgentEnvironmentCapabilities,
    create: async () => environment,
    // Closed once, it is no longer found.
    get: async () => (closes.length === 0 ? environment : null),
  }
  return { provider, environment, closes }
}

/** Run one streamed turn to its end, which closes the environment once. */
async function settled(provider: AgentEnvironmentProvider) {
  const executor = createExecutor({ backend: 'provider', provider })(
    { profile: testAgentProfile('close-answer-worker', { harness: 'codex' }), harness: null },
    { signal: new AbortController().signal, seams: {} },
  )
  for await (const _event of executor.execute('work', new AbortController().signal)) {
    // Drain: the turn closes its environment when the stream ends.
  }
  return { executor, artifact: await executor.resultArtifact() }
}

/** Let the time pass that an agent gets to stop after its first unproven close. */
function passStopTime() {
  const now = Date.now()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now + 15_000)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('the answer to a close', () => {
  it('keeps an agent that may still be running out of "destroyed", and lets a later caller ask again', async () => {
    const { provider, closes } = streamingProvider([
      MAY_RUN,
      MAY_RUN,
      { agentMayStillBeRunning: [] },
    ])
    const { executor, artifact } = await settled(provider)

    expect(artifact.out).toMatchObject({ content: 'done' })
    expect(artifact.teardown).toMatchObject({ failed: true })
    expect(artifact.teardown?.error).toMatch(/run-7.*it may still be running/)

    const again = await executor.teardown('brutalKill')
    expect(again.destroyed).toBe(false)
    expect(again.detail).toMatch(/run-7.*it may still be running/)
    // Asked again at once: the agent may only need some seconds to stop.
    expect(again.permanent).toBeUndefined()

    expect(await executor.teardown('brutalKill')).toEqual({ destroyed: true })
    expect(closes).toHaveLength(3)
  })

  it.each([
    ['is no longer found', new Error('HTTP 404: environment not found')],
    ['was built again and answers nothing', undefined],
  ])('keeps the agent unproven when the environment then %s', async (_name, answer) => {
    const { executor } = await settled(streamingProvider([MAY_RUN, answer]).provider)
    const again = await executor.teardown('brutalKill')
    expect(again.destroyed).toBe(false)
    expect(again.detail).toMatch(/run-7.*it may still be running/)
  })

  it.each([
    ['repeats its answer', MAY_RUN],
    ['is no longer found', new Error('HTTP 404: environment not found')],
  ])('is final once the agent had its time to stop and it %s', async (_name, answer) => {
    const { executor } = await settled(streamingProvider([MAY_RUN, answer]).provider)
    passStopTime()
    const last = await executor.teardown('brutalKill')
    expect(last).toMatchObject({ destroyed: false, permanent: true })
  })

  it('is asked for again after a lost connection, however late', async () => {
    const { provider, environment, closes } = streamingProvider([
      MAY_RUN,
      new Error('fetch failed: ECONNRESET'),
      { agentMayStillBeRunning: [] },
    ])
    const { executor } = await settled({ ...provider, get: async () => environment })
    passStopTime()
    const lost = await executor.teardown('brutalKill')
    expect(lost.destroyed).toBe(false)
    expect(lost.permanent).toBeUndefined()
    expect(await executor.teardown('brutalKill')).toEqual({ destroyed: true })
    expect(closes).toHaveLength(3)
  })

  it('keeps a manager environment unconfirmed when a later release no longer finds it', async () => {
    const { provider, environment, closes } = streamingProvider([MAY_RUN])
    const root = 'unproven-owner'
    const events: SpawnEvent[] = []
    const releases: Array<readonly unknown[]> = []
    let failure: unknown
    await createSupervisor<unknown, unknown>().run(
      {
        name: root,
        async act(_task, scope) {
          try {
            registerScopeRetainedOwner(scope, {
              rootId: root,
              nodeId: root,
              blobs: new InMemoryResultBlobStore(),
              priorEvents: [],
              now: () => 0,
              journal: {
                loadTree: async () => [...events],
                beginTree: async () => {},
                appendEvent: async (_root, event) => {
                  events.push(event)
                },
              },
            })
            bindScopeRetainedOwnerProvider(scope, provider)
            await scopeRetainedOwnerContext(scope)!.onAdmission({
              phase: 'environment',
              provider: provider.name,
              environmentId: environment.id,
              idempotencyKey: `${root}-key`,
              turnId: `${root}-turn`,
              sessionId: `${root}-session`,
              executionId: `${root}-execution`,
            })
            releases.push(await releaseScopeRetainedOwnerEnvironment(scope))
            passStopTime()
            releases.push(await releaseScopeRetainedOwnerEnvironment(scope))
          } catch (error) {
            failure = error
          }
        },
      },
      'test',
      {
        runId: root,
        budget: { maxIterations: 2, maxTokens: 10 },
        journal: new InMemorySpawnJournal(),
        blobs: new InMemoryResultBlobStore(),
        executors: createExecutorRegistry(),
      },
    )
    if (failure) throw failure
    const unconfirmed = [
      expect.objectContaining({
        environments: [{ provider: provider.name, environmentId: environment.id }],
        detail: expect.stringMatching(/run-7.*it may still be running/),
      }),
    ]
    expect(releases).toEqual([unconfirmed, unconfirmed])
    expect(closes).toHaveLength(1)
    // Two releases above and one at the run's end, which then stops asking: repeating it for the
    // whole confirm window would outlast this test.
    expect(
      events.flatMap((event) => (event.kind === 'environment-teardown' ? [event.destroyed] : [])),
    ).toEqual([false, false, false])
  })

  it.each([
    ['a word', 'closed'],
    ['an object without the field', { closed: true }],
    ['a field of another shape', { agentMayStillBeRunning: 1 }],
  ])('reads an answer it does not know as unproven: %s', async (_name, answer) => {
    const { executor, artifact } = await settled(streamingProvider([answer, answer]).provider)
    expect(artifact.teardown).toMatchObject({ failed: true })
    expect((await executor.teardown('brutalKill')).destroyed).toBe(false)
  })

  it.each([
    ['nothing, as every published provider does', undefined],
    ['no run left', { agentMayStillBeRunning: [] }],
  ])('reads as destroyed: %s', async (_name, answer) => {
    const { provider, closes } = streamingProvider([answer])
    const { executor, artifact } = await settled(provider)
    expect(artifact.teardown).toBeUndefined()
    expect(await executor.teardown('brutalKill')).toEqual({ destroyed: true })
    expect(closes).toHaveLength(1)
  })

  it('fails a close that has no third answer', async () => {
    await expect(
      destroyInteractiveEnvironment(streamingProvider([MAY_RUN]).environment),
    ).rejects.toThrow(UnprovenCloseError)
    await expect(
      destroyInteractiveEnvironment(streamingProvider([undefined]).environment),
    ).resolves.toBeUndefined()
  })
})
