/**
 * Offline contract tests for `streamAgentTurn` / `collectAgentTurn` — one per
 * backend kind (box via `inProcessSandboxClient`, executor via a stub
 * `ExecutorFactory`, chat via a stub
 * `AgentExecutionBackend`), plus the terminal-guarantee, abort, timeout,
 * tool-part-preservation, raw-event-tap, and pull-based mid-stream-lifecycle
 * paths. No network, no credentials.
 */

import { type InteractionRequest, interactionRequestDigest } from '@tangle-network/agent-interface'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { describe, expect, it } from 'vitest'
import type { RuntimeStreamEvent } from '../types'
import { inProcessSandboxClient } from './in-process-sandbox-client'
import { collectAgentTurn, streamAgentTurn, streamObservedAgentTurn } from './stream-agent-turn'
import { attestRuntimeOwnedExecutor } from './supervise/materialization'
import { createExecutor } from './supervise/runtime'
import type { Executor, ExecutorFactory, ExecutorResult, UsageEvent } from './supervise/types'

const TEST_PROFILE = {
  name: 'stream-agent-turn-test',
  harness: 'cli-base',
  model: { provider: 'offline', default: 'offline-test-model' },
} as const

function finalOf(events: RuntimeStreamEvent[]): RuntimeStreamEvent & { type: 'final' } {
  const final = events.at(-1)
  if (final?.type !== 'final') throw new Error('no terminal final event')
  return final
}

function doneEvent(data: Record<string, unknown> = {}): SandboxEvent {
  return { type: 'done', data: { outcome: { type: 'completed' }, ...data } }
}

function questionRequest(): InteractionRequest {
  const material = {
    id: 'interaction-1',
    kind: 'question',
    title: 'Choose a target',
    answerSpec: {
      fields: [{ type: 'text' as const, name: 'target', label: 'Target' }],
    },
    binding: {
      runId: 'run-1',
      provider: 'tangle-sandbox',
      environmentId: 'sandbox-1',
      sessionId: 'session-1',
      executionId: 'execution-1',
      interactionId: 'interaction-1',
    },
  }
  return { ...material, requestDigest: interactionRequestDigest(material) }
}

describe('streamAgentTurn: box backend', () => {
  async function makeBox(events: SandboxEvent[]) {
    const client = inProcessSandboxClient({ onPrompt: () => events })
    return client.create()
  }

  it('lifts the text AND credits the usage from a message.completed terminal frame', async () => {
    // The two answers to "is this event terminal?" disagreed on exactly this type: usage was
    // credited for `message.completed` while the text lift accepted only `result`/`done`/`final`.
    // A backend whose terminal frame is `message.completed` was therefore billed for the turn and
    // recorded no answer.
    // The sidecar's running count comes first. It restates the turn so far, so the public stream
    // must still add up to the turn's own total.
    const box = await makeBox([
      {
        type: 'usage',
        data: { usageMode: 'cumulative', tokenUsage: { inputTokens: 90, outputTokens: 1 } },
      },
      {
        type: 'message.completed',
        data: {
          finalText: 'the answer',
          model: 'kimi-k2',
          usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.02 },
        },
      },
      doneEvent(),
    ] as SandboxEvent[])

    const turn = await collectAgentTurn(
      streamObservedAgentTurn({ kind: 'box', box }, { prompt: 'answer' }),
    )
    expect(turn.finalText).toBe('the answer')
    expect(finalOf(turn.events).metadata).toMatchObject({
      tokenUsage: { input: 100, output: 40 },
      costUsd: 0.02,
      model: 'kimi-k2',
    })
    const calls = turn.events.flatMap((event) => (event.type === 'llm_call' ? [event] : []))
    expect(calls.reduce((sum, call) => sum + (call.tokensIn ?? 0), 0)).toBe(100)
    expect(calls.reduce((sum, call) => sum + (call.tokensOut ?? 0), 0)).toBe(40)
  })

  it('reports the price of a turn whose bill is complete and whose count is not', async () => {
    const box = await makeBox([
      {
        type: 'usage',
        data: { usageMode: 'cumulative', tokenUsage: { inputTokens: 90, outputTokens: 1 } },
      },
      doneEvent({
        usageMode: 'cumulative',
        tokensKnown: false,
        tokenUsage: { inputTokens: 100, outputTokens: 40, tokensKnown: false },
        totalCostUsd: 0.5,
      }),
    ] as SandboxEvent[])

    const turn = await collectAgentTurn(
      streamObservedAgentTurn({ kind: 'box', box }, { prompt: 'answer' }),
    )
    const { metadata } = finalOf(turn.events)
    expect(metadata).toMatchObject({
      tokenUsage: { input: 100, output: 40 },
      tokensKnown: false,
      costUsd: 0.5,
    })
    expect(metadata).not.toHaveProperty('usdKnown')
  })
})

describe('streamAgentTurn: Sandbox outcome contract', () => {
  const question = questionRequest()
  const plan = {
    id: 'plan-1',
    revision: 1,
    title: 'Run the checks',
    body: 'Run the checks and report the result.',
    submittedAt: '2026-08-19T00:00:00.000Z',
  }
  const approvalTool = {
    toolName: 'send_email',
    input: { to: 'user@example.com' },
    result: {
      structuredContent: {
        code: 'HUB_APPROVAL_REQUIRED',
        message: 'Email approval required',
        details: { approval: { id: 'approval-1', connectionId: 'connection-1' } },
      },
    },
    isError: true,
  }

  const cases: Array<{
    name: string
    events: SandboxEvent[]
    finalStatus: 'blocked' | 'failed'
    outcome: Record<string, unknown>
  }> = [
    {
      name: 'question response request',
      events: [{ type: 'interaction', data: { request: question } }, doneEvent()],
      finalStatus: 'blocked',
      outcome: {
        success: false,
        status: 'awaiting_question',
        interaction: question,
        question: { questionId: question.id, questions: [{ question: 'Target' }] },
      },
    },
    {
      name: 'durable plan response request',
      events: [
        { type: 'plan.submitted', data: { plan } },
        doneEvent({ outcome: { type: 'awaiting_plan_decision', plan } }),
      ],
      finalStatus: 'blocked',
      outcome: { success: false, status: 'awaiting_plan_decision', plan },
    },
    {
      name: 'approval response request',
      events: [
        { type: 'result', data: { toolInvocations: [approvalTool] } },
        doneEvent({ toolInvocations: [approvalTool] }),
      ],
      finalStatus: 'blocked',
      outcome: {
        success: false,
        status: 'blocked_on_approval',
        toolInvocations: [approvalTool],
        approval: {
          message: 'Email approval required',
          approvalId: 'approval-1',
          connectionId: 'connection-1',
        },
      },
    },
    {
      name: 'run error after a response request',
      events: [
        { type: 'interaction', data: { request: question } },
        { type: 'error', data: { message: 'late provider failure' } },
      ],
      finalStatus: 'failed',
      outcome: { success: false, status: 'failed', error: 'late provider failure' },
    },
    {
      name: 'failed terminal after a response request',
      events: [
        { type: 'interaction', data: { request: question } },
        doneEvent({ status: 'failed', error: 'terminal provider failure' }),
      ],
      finalStatus: 'failed',
      outcome: { success: false, status: 'failed', error: 'terminal provider failure' },
    },
    {
      name: 'result without a terminal',
      events: [{ type: 'result', data: { finalText: 'not complete' } }],
      finalStatus: 'failed',
      outcome: {
        success: false,
        status: 'failed',
        error: 'Agent stream ended without a terminal event',
      },
    },
  ]

  it.each(cases)('settles $name through the public tracker', async (testCase) => {
    const client = inProcessSandboxClient({ onPrompt: () => testCase.events })
    const box = await client.create()
    const turn = await collectAgentTurn(
      streamObservedAgentTurn({ kind: 'box', box }, { prompt: testCase.name }),
    )
    const final = finalOf(turn.events)

    expect(turn.status).toBe(testCase.finalStatus)
    expect(turn.sandboxOutcome).toMatchObject(testCase.outcome)
    expect(final.status).toBe(testCase.finalStatus)
    expect(final.metadata).toMatchObject({
      sandboxOutcome: testCase.outcome,
      verdict: { valid: false, score: 0 },
    })
  })
})

describe('streamAgentTurn: provider-native child tasks', () => {
  function childTaskEvent(
    over: Partial<{
      childId: string
      parentChildId: string
      status: 'started' | 'running' | 'completed'
      sourceEventId: string
      title: string
    }>,
  ): SandboxEvent {
    const { childId = 'child-1', status = 'started', sourceEventId = 'evt-1', ...rest } = over
    return {
      type: 'child-task',
      data: {
        childId,
        status,
        sourceEventId,
        time: { started: 1, updated: 1 },
        runner: 'claude-code',
        ...rest,
      },
    } as SandboxEvent
  }

  it('publishes two nested children and their updates once, live and on replay', async () => {
    // Braid renders provider-native subagents without inferring identity from tool names or
    // transcript order, so the child tree must come from the provider's own ids — including when
    // a reconnect repeats an update it already delivered.
    const client = inProcessSandboxClient({
      onPrompt: () =>
        [
          childTaskEvent({ childId: 'parent-1', title: 'survey the repo' }),
          childTaskEvent({
            childId: 'child-a',
            parentChildId: 'parent-1',
            sourceEventId: 'evt-2',
          }),
          childTaskEvent({
            childId: 'child-a',
            parentChildId: 'parent-1',
            status: 'completed',
            sourceEventId: 'evt-3',
          }),
          // The same update again: a reconnect replay, not a second child.
          childTaskEvent({
            childId: 'child-a',
            parentChildId: 'parent-1',
            status: 'completed',
            sourceEventId: 'evt-3',
          }),
          doneEvent({ tokenUsage: { inputTokens: 2, outputTokens: 1 } }),
        ] as SandboxEvent[],
    })
    const box = await client.create()
    const turn = await collectAgentTurn(
      streamObservedAgentTurn({ kind: 'box', box }, { prompt: 'delegate' }),
    )

    const children = turn.events.filter((event) => event.type === 'child-task')
    expect(children.map((event) => [event.childId, event.status, event.sourceEventId])).toEqual([
      ['parent-1', 'started', 'evt-1'],
      ['child-a', 'started', 'evt-2'],
      ['child-a', 'completed', 'evt-3'],
    ])
    expect(children[1]).toMatchObject({ parentChildId: 'parent-1', runner: 'claude-code' })
    expect(children[0]).toMatchObject({ title: 'survey the repo' })
  })
})

describe('streamAgentTurn: executor backend', () => {
  function stubFactory(opts?: {
    onTeardown?: () => void
    hangUntilAbort?: boolean
  }): ExecutorFactory<unknown> {
    return (spec, ctx): Executor<unknown> => {
      const attemptId = ctx.node?.attemptId ?? 'stub-attempt'
      const executor: Executor<unknown> = {
        runtime: 'inline',
        async execute(task, signal): Promise<ExecutorResult<unknown>> {
          if (opts?.hangUntilAbort) {
            await new Promise<never>((_resolve, reject) => {
              const onAbort = () => reject(signal.reason ?? new Error('aborted'))
              if (signal.aborted) onAbort()
              else signal.addEventListener('abort', onAbort, { once: true })
              // ctx.signal must be the same channel — assert linkage indirectly.
              if (ctx.signal.aborted) onAbort()
            })
          }
          const prompt =
            task && typeof task === 'object' && 'prompt' in task && typeof task.prompt === 'string'
              ? task.prompt
              : String(task)
          return {
            outRef: 'stub-1',
            out: { content: `echo: ${prompt}`, transportAttempts: 2 },
            spent: { iterations: 1, tokens: { input: 11, output: 6 }, usd: 0.005, ms: 1 },
          }
        },
        async teardown() {
          opts?.onTeardown?.()
          return { destroyed: true }
        },
        resultArtifact(): ExecutorResult<unknown> {
          throw new Error('one-shot executor: resultArtifact unused')
        },
      }
      return attestRuntimeOwnedExecutor(
        executor,
        {
          effectiveProfile: spec.profile,
          backend: 'inline-test',
          model: { status: 'known', id: 'offline-test-model' },
          execution: { kind: 'request', id: attemptId },
          materializer: 'offline-test-executor',
          plan: { kind: 'offline-test' },
        },
        {
          attemptId,
          binding: { kind: 'offline-test', attemptId },
          descriptor: { kind: 'offline-test', transport: 'in-process' },
        },
      )
    }
  }

  it('rejects an incomplete execution profile before constructing an executor', async () => {
    let factoryCalls = 0
    const factory: ExecutorFactory<unknown> = (...args) => {
      factoryCalls += 1
      return stubFactory()(...args)
    }

    await expect(
      collectAgentTurn(
        streamAgentTurn(
          {
            kind: 'executor',
            factory,
            profile: { name: 'incomplete', model: { default: 'offline-test-model' } },
          },
          { prompt: 'must not run' },
        ),
      ),
    ).rejects.toThrow(/AgentProfile\.harness must be explicit/u)
    expect(factoryCalls).toBe(0)
  })

  it('runs the factory once and terminates with the executor usage', async () => {
    let toreDown = 0
    const stream = streamAgentTurn(
      {
        kind: 'executor',
        factory: stubFactory({ onTeardown: () => toreDown++ }),
        profile: TEST_PROFILE,
      },
      { prompt: 'ping' },
    )
    const turn = await collectAgentTurn(stream)
    expect(turn.finalText).toBe('echo: ping')
    expect(turn.usage).toEqual({
      input: 11,
      output: 6,
      costUsd: 0.005,
    })
    expect(turn.status).toBe('completed')
    expect(turn.transportAttempts).toBe(2)
    const final = turn.events.at(-1)
    expect(final?.type).toBe('final')
    if (final?.type !== 'final') throw new Error('expected final turn event')
    expect(final.metadata).toMatchObject({ transportAttempts: 2 })
    // Incremental metering surfaces before the terminal event.
    expect(turn.events.map((e) => e.type)).toEqual([
      'backend_start',
      'llm_call',
      'artifact',
      'final',
    ])
    expect(toreDown).toBe(1)
  })

  it('keeps a failed cumulative executor stream at its last observed token total', async () => {
    const factory: ExecutorFactory<unknown> = (spec, ctx) => {
      const executor = stubFactory()(spec, ctx)
      executor.execute = async function* () {
        yield { kind: 'tokens', input: 80, output: 8 }
        yield { kind: 'tokens', mode: 'cumulative', input: 100, output: 10 }
        yield { kind: 'tokens', mode: 'cumulative', input: 100, output: 10 }
        throw new Error('connection lost after cumulative usage')
      }
      return executor
    }
    const turn = await collectAgentTurn(
      streamAgentTurn({ kind: 'executor', factory, profile: TEST_PROFILE }, { prompt: 'task' }),
    )
    expect(turn.usage).toMatchObject({ input: 100, output: 10 })
  })

  it('projects one Sandbox executor result without a consumer wrapper', async () => {
    const client = inProcessSandboxClient({
      onPrompt: () =>
        [
          {
            type: 'message.part.updated',
            data: {
              part: {
                type: 'tool',
                callID: 'call-1',
                tool: 'read',
                state: { status: 'completed', input: { path: 'README.md' }, output: 'ok' },
              },
            },
          },
          {
            type: 'message.part.updated',
            data: { part: { id: 'answer-1', type: 'text', text: 'cloud answer' } },
          },
          { type: 'result', data: { finalText: 'tool noise\ncloud answer' } },
          doneEvent({ tokenUsage: { inputTokens: 9, outputTokens: 3 } }),
        ] as SandboxEvent[],
    })
    const turn = await collectAgentTurn(
      streamAgentTurn(
        {
          kind: 'executor',
          factory: createExecutor({ backend: 'sandbox', sandboxClient: client }),
          profile: { ...TEST_PROFILE, harness: 'opencode' },
        },
        { prompt: 'read the file' },
        { preserveToolParts: true },
      ),
    )

    expect(turn.status).toBe('completed')
    expect(turn.finalText).toBe('cloud answer')
    // Sandbox 1.0.1135 projects the run's token usage onto the outcome.
    expect(turn.sandboxOutcome).toEqual({
      success: true,
      status: 'success',
      usage: { inputTokens: 9, outputTokens: 3 },
    })
    expect(turn.events).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        toolCallId: 'call-1',
        toolName: 'read',
        args: '{"path":"README.md"}',
      }),
    )
    expect(finalOf(turn.events).metadata).toMatchObject({
      sandboxOutcome: { success: true, status: 'success' },
    })
  })

  it('projects live executor progress as ordered tool and text events before final', async () => {
    // A streaming executor's text and tool activity used to be drained and dropped, so a client
    // could not render a running CLI Bridge or provider turn without re-parsing harness output.
    const factory: ExecutorFactory<unknown> = (spec, ctx): Executor<unknown> => {
      const attemptId = ctx.node?.attemptId ?? 'progress-attempt'
      const artifact: ExecutorResult<unknown> = {
        outRef: 'progress-1',
        out: {
          content: 'listed the repository',
          toolCalls: [{ id: 'call-1', name: 'bash', arguments: { cmd: 'ls' } }],
        },
        spent: { iterations: 1, tokens: { input: 4, output: 3 }, usd: 0.002, ms: 2 },
      }
      return attestRuntimeOwnedExecutor(
        {
          runtime: 'inline',
          async *execute(): AsyncIterable<UsageEvent> {
            yield {
              kind: 'progress',
              progress: {
                kind: 'tool_call',
                toolName: 'bash',
                toolCallId: 'call-1',
                args: { cmd: 'ls' },
              },
            }
            yield {
              kind: 'progress',
              progress: {
                kind: 'tool_result',
                toolName: 'bash',
                toolCallId: 'call-1',
                result: 'file.txt',
              },
            }
            yield {
              kind: 'progress',
              progress: { kind: 'text_delta', text: 'listed the repository' },
            }
            yield { kind: 'tokens', input: 4, output: 3 }
            yield {
              kind: 'cost',
              usdKnown: true,
              usd: 0.002,
              provenance: 'provider-receipt',
            }
            yield { kind: 'iteration' }
          },
          async teardown() {
            return { destroyed: true }
          },
          resultArtifact: () => artifact,
        },
        {
          effectiveProfile: spec.profile,
          backend: 'inline-test',
          model: { status: 'known', id: 'offline-test-model' },
          execution: { kind: 'request', id: attemptId },
          materializer: 'offline-test-executor',
          plan: { kind: 'offline-test' },
        },
        {
          attemptId,
          binding: { kind: 'offline-test', attemptId },
          descriptor: { kind: 'offline-test', transport: 'in-process' },
        },
      )
    }

    const turn = await collectAgentTurn(
      streamAgentTurn({ kind: 'executor', factory, profile: TEST_PROFILE }, { prompt: 'ls' }),
    )

    expect(turn.events.map((event) => event.type)).toEqual([
      'backend_start',
      'tool_call',
      'tool_result',
      'text_delta',
      'llm_call',
      'tool_call',
      'artifact',
      'final',
    ])
    expect(turn.events[1]).toMatchObject({
      type: 'tool_call',
      toolName: 'bash',
      toolCallId: 'call-1',
      args: { cmd: 'ls' },
    })
    expect(turn.events[2]).toMatchObject({ type: 'tool_result', result: 'file.txt' })
    expect(turn.finalText).toBe('listed the repository')
    expect(turn.usage).toEqual({ input: 4, output: 3, costUsd: 0.002 })
    // Replay keeps the same calls: a client reading the drained turn sees what live consumers saw.
    expect(turn.toolCalls).toEqual([
      { id: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' },
      { id: 'call-1', name: 'bash', arguments: '{"cmd":"ls"}' },
    ])
  })

  it('uses one detached profile snapshot even when the caller mutates nested input mid-turn', async () => {
    const providerOptions = { mode: 'before' }
    const profile = {
      ...TEST_PROFILE,
      model: {
        ...TEST_PROFILE.model,
        metadata: { extraBody: { provider_options: providerOptions } },
      },
    }
    let sent: Record<string, unknown> | undefined
    const turn = await collectAgentTurn(
      streamAgentTurn(
        {
          kind: 'executor',
          profile,
          factory: createExecutor({
            backend: 'router',
            routerBaseUrl: 'http://injected.invalid/v1',
            routerKey: 'injected-transport',
            complete: async (body) => {
              sent = body
              providerOptions.mode = 'after-transport-started'
              return {
                model: 'offline-test-model',
                choices: [{ message: { content: 'stable response' } }],
                usage: { prompt_tokens: 3, completion_tokens: 2 },
              }
            },
          }),
        },
        { prompt: 'ping' },
      ),
    )

    expect(turn.status).toBe('completed')
    expect(turn.finalText).toBe('stable response')
    expect(sent).toMatchObject({ provider_options: { mode: 'before' } })
  })

  it('abort reaches the executor signal and terminates with status aborted', async () => {
    let toreDown = 0
    const controller = new AbortController()
    const stream = streamAgentTurn(
      {
        kind: 'executor',
        factory: stubFactory({ hangUntilAbort: true, onTeardown: () => toreDown++ }),
        profile: TEST_PROFILE,
      },
      { prompt: 'hang' },
      { signal: controller.signal },
    )
    setTimeout(() => controller.abort(new Error('caller cancelled')), 20)
    const turn = await collectAgentTurn(stream)
    expect(turn.status).toBe('aborted')
    expect(turn.error?.message).toBe('caller cancelled')
    expect(toreDown).toBe(1)
  })

  it('enforces its deadline when an executor promise ignores cancellation', async () => {
    let toreDown = 0
    const factory: ExecutorFactory<unknown> = (spec, ctx) => {
      const attemptId = ctx.node?.attemptId ?? 'uncooperative-attempt'
      return attestRuntimeOwnedExecutor(
        {
          runtime: 'uncooperative',
          execute: async () => await new Promise<ExecutorResult<unknown>>(() => {}),
          async teardown() {
            toreDown += 1
            return { destroyed: true }
          },
          resultArtifact() {
            throw new Error('uncooperative executor has no result')
          },
        },
        {
          effectiveProfile: spec.profile,
          backend: 'inline-test',
          model: { status: 'known', id: 'offline-test-model' },
          execution: { kind: 'request', id: attemptId },
          materializer: 'offline-test-executor',
          plan: { kind: 'offline-test' },
        },
        {
          attemptId,
          binding: { kind: 'offline-test', attemptId },
          descriptor: { kind: 'offline-test', transport: 'in-process' },
        },
      )
    }

    const turn = await collectAgentTurn(
      streamAgentTurn(
        { kind: 'executor', factory, profile: TEST_PROFILE },
        { prompt: 'hang' },
        { timeoutMs: 25 },
      ),
    )

    expect(turn.status).toBe('failed')
    expect(turn.error?.message).toContain('timed out after 25ms')
    await Promise.resolve()
    expect(toreDown).toBe(1)
  })
})

describe('collectAgentTurn contract', () => {
  it('throws when the stream ends without a terminal final event', async () => {
    async function* truncated(): AsyncIterable<RuntimeStreamEvent> {
      yield { type: 'text_delta', text: 'lost' }
    }
    await expect(collectAgentTurn(truncated())).rejects.toThrow(
      /ended without a terminal 'final' event/,
    )
  })
})
