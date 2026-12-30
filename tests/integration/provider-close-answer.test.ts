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
import { describe, expect, it } from 'vitest'
import { UnprovenCloseError } from '../../src/runtime/environment-close-answer'
import { destroyInteractiveEnvironment } from '../../src/runtime/retained-interactive-lifecycle'
import { createExecutor } from '../../src/runtime/supervise/runtime'
import { testAgentProfile } from '../kernel/test-agent-profile'

const MAY_RUN = { agentMayStillBeRunning: [{ runId: 'run-7' }] }

/** A provider whose turn only streams, answering each close with the next of `answers`. */
function streamingProvider(answers: readonly unknown[]) {
  const left = [...answers]
  const closes: unknown[] = []
  const environment = {
    id: 'env-1',
    provider: 'streaming-stand-in',
    status: async () => 'running',
    destroy: async () => {
      const answer = left.shift()
      closes.push(answer)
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

describe('the answer to a close', () => {
  it('keeps an agent that may still be running out of "destroyed", and lets a later caller ask again', async () => {
    const { provider, closes } = streamingProvider([MAY_RUN, MAY_RUN, undefined])
    const { executor, artifact } = await settled(provider)

    expect(artifact.out).toMatchObject({ content: 'done' })
    expect(artifact.teardown).toMatchObject({ failed: true })
    expect(artifact.teardown?.error).toMatch(/run-7.*it may still be running/)

    const again = await executor.teardown('brutalKill')
    expect(again.destroyed).toBe(false)
    expect(again.detail).toMatch(/run-7.*it may still be running/)
    expect(again.permanent).toBeUndefined()

    expect(await executor.teardown('brutalKill')).toEqual({ destroyed: true })
    expect(closes).toHaveLength(3)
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
