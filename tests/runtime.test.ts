import type { RunRecord } from '@tangle-network/agent-eval'
import { describe, expect, it } from 'vitest'
import {
  type AgentAdapter,
  type AgentBackendInput,
  type AgentExecutionBackend,
  type AgentTaskSpec,
  type ControlEvalResult,
  createIterableBackend,
  createRuntimeEventCollector,
  createRuntimeStreamEventCollector,
  createSandboxPromptBackend,
  decideKnowledgeReadiness,
  InMemoryRuntimeSessionStore,
  type KnowledgeRequirement,
  type RuntimeStreamEvent,
  runAgentTask,
  runAgentTaskStream,
} from '../src/index'
import { applyRunRecordDefaults } from '../src/run'
import { sanitizeRuntimeStreamEvent } from '../src/sanitize'

interface State {
  count: number
}

type Action = { type: 'increment' }

const readyReq: KnowledgeRequirement = {
  id: 'build-command',
  description: 'Build command',
  requiredFor: ['test'],
  category: 'codebase_specific',
  acquisitionMode: 'inspect_repo',
  importance: 'blocking',
  freshness: 'weekly',
  sensitivity: 'public',
  confidenceNeeded: 0.8,
  currentConfidence: 0.9,
  evidenceIds: ['page:build'],
  fallbackPolicy: 'block',
}

function adapter(): AgentAdapter<State, Action, State, ControlEvalResult> {
  let current: State = { count: 0 }
  return {
    observe: () => current,
    validate: ({ state }) => [
      {
        id: 'count-ready',
        passed: state.count >= 1,
        score: state.count >= 1 ? 1 : 0,
        severity: 'info',
        objective: true,
      },
    ],
    decide: ({ state }) =>
      state.count >= 1
        ? { type: 'stop', pass: true, score: 1, reason: 'done' }
        : { type: 'continue', action: { type: 'increment' }, reason: 'need one step' },
    act: () => {
      current = { count: 1 }
      return current
    },
    shouldStop: ({ state }) => ({
      stop: state.count >= 1,
      pass: state.count >= 1,
      score: state.count >= 1 ? 1 : 0,
      reason: state.count >= 1 ? 'done' : 'continue',
    }),
  }
}

describe('runAgentTask', () => {
  it('runs a ready task through the shared control lifecycle', async () => {
    const task: AgentTaskSpec = {
      id: 'task-1',
      intent: 'increment once',
      domain: 'test',
      requiredKnowledge: [readyReq],
      budget: { maxSteps: 3 },
    }

    const result = await runAgentTask({ task, adapter: adapter() })

    expect(result.knowledge.readinessScore).toBe(1)
    expect(result.control.pass).toBe(true)
    expect(result.control.steps).toHaveLength(1)
    expect(result.control.finalState?.count).toBe(1)
  })

  it('records a caller cancel through options.signal as aborted/cancelled (not timeout/budget)', async () => {
    const controller = new AbortController()
    const task: AgentTaskSpec = {
      id: 'task-cancel-signal',
      intent: 'hang until cancelled',
      domain: 'test',
      requiredKnowledge: [readyReq],
      budget: { maxSteps: 5 },
    }

    const resultPromise = runAgentTask({
      task,
      signal: controller.signal,
      adapter: {
        ...adapter(),
        // Reject when the control loop's abortSignal fires (caller cancel).
        // runAgentTask promotes options.signal.aborted onto aborted/cancelled
        // even when control-runtime recorded the throw as runtime-error.
        observe: ({ abortSignal }) =>
          new Promise((_resolve, reject) => {
            const fail = () =>
              reject(abortSignal.reason ?? new DOMException('Aborted', 'AbortError'))
            if (abortSignal.aborted) {
              fail()
              return
            }
            abortSignal.addEventListener('abort', fail, { once: true })
          }),
        decide: () => ({ type: 'continue', action: { type: 'increment' }, reason: 'waiting' }),
        act: () => ({ count: 0 }),
        shouldStop: () => ({ stop: false, pass: false, score: 0, reason: 'waiting' }),
      },
    })

    // Abort after the control loop has started observing.
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()

    const result = await resultPromise
    expect(result.status).toBe('aborted')
    for (const record of result.runRecords) {
      expect(record.failureClass === 'cancelled' || record.failureClass === undefined).toBe(true)
    }
    // Must not charge the cancel to a wall/budget timeout.
    expect(result.control.stoppedBy).not.toBe('budget')
    expect(result.control.failureClass).not.toBe('timeout')
  })

  it('records a wall-clock budget stop as failed/timeout/budget (not aborted)', async () => {
    const task: AgentTaskSpec = {
      id: 'task-wall-budget',
      intent: 'hang past wall',
      domain: 'test',
      requiredKnowledge: [readyReq],
      budget: { maxSteps: 5, maxWallMs: 30 },
    }

    const result = await runAgentTask({
      task,
      adapter: {
        ...adapter(),
        observe: () =>
          new Promise((resolve) => {
            // Outlast the wall budget so control-runtime ends the run.
            setTimeout(() => resolve({ count: 0 }), 5_000)
          }),
        decide: () => ({ type: 'continue', action: { type: 'increment' }, reason: 'waiting' }),
        act: () => ({ count: 0 }),
        shouldStop: () => ({ stop: false, pass: false, score: 0, reason: 'waiting' }),
      },
    })

    expect(result.status).toBe('failed')
    expect(result.control.stoppedBy).toBe('budget')
    expect(result.control.failureClass).toBe('timeout')
    expect(result.status).not.toBe('aborted')
  })

  it('blocks before action when required knowledge is missing', async () => {
    const task: AgentTaskSpec = {
      id: 'task-2',
      intent: 'deploy',
      domain: 'legal',
      requiredKnowledge: [
        {
          ...readyReq,
          id: 'customer-secret',
          description: 'Customer credential',
          category: 'credential_or_secret',
          acquisitionMode: 'ask_user',
          sensitivity: 'secret',
          currentConfidence: 0,
        },
      ],
      budget: { maxSteps: 3 },
    }
    let acted = false

    const events: string[] = []
    const result = await runAgentTask({
      task,
      onEvent: (event) => {
        events.push(event.type)
      },
      adapter: {
        ...adapter(),
        act: () => {
          acted = true
          return { count: 1 }
        },
      },
    })

    expect(acted).toBe(false)
    expect(result.status).toBe('blocked')
    expect(result.control.pass).toBe(false)
    expect(result.control.reason).toContain('knowledge readiness blocked')
    expect(result.questions[0]?.answerType).toBe('credential')
    expect(result.acquisitionPlans[0]?.mode).toBe('ask_user')
    expect(events).toContain('task_start')
    expect(events).toContain('readiness_end')
    expect(events).toContain('control_start')
    expect(events).toContain('task_end')
  })

  it('runs knowledge question/acquisition hooks and refreshes readiness before control', async () => {
    const task: AgentTaskSpec = {
      id: 'task-4',
      intent: 'collect missing context then run',
      requiredKnowledge: [{ ...readyReq, currentConfidence: 0, acquisitionMode: 'ask_user' }],
      budget: { maxSteps: 3 },
    }
    const events: string[] = []

    const result = await runAgentTask({
      task,
      adapter: adapter(),
      onEvent: (event) => events.push(event.type),
      knowledge: {
        answerQuestions: () => ({ question_build: 'Use pnpm typecheck.' }),
        executeAcquisitionPlans: () => ['page:build'],
        refreshReadiness: ({ previous }) => ({
          ...previous,
          readinessScore: 1,
          blockingMissingRequirements: [],
          nonBlockingGaps: [],
          reason: 'Knowledge was collected during preflight.',
          severity: 'info',
          recommendedAction: 'run_agent',
          bundle: {
            ...previous.bundle,
            readinessScore: 1,
            missing: [],
            evidenceIds: ['page:build'],
            userAnswers: { question_build: 'Use pnpm typecheck.' },
          },
        }),
      },
    })

    expect(result.status).toBe('completed')
    expect(result.userAnswers.question_build).toContain('pnpm')
    expect(result.acquiredEvidenceIds).toEqual(['page:build'])
    expect(result.knowledge.readinessScore).toBe(1)
    expect(events).toEqual(
      expect.arrayContaining([
        'questions_start',
        'questions_end',
        'acquisition_start',
        'acquisition_end',
        'control_step',
      ]),
    )
    expect(events.filter((event) => event === 'questions_end')).toHaveLength(1)
  })

  it('summarizes runs without exposing task inputs or user answers', async () => {
    const task: AgentTaskSpec = {
      id: 'task-5',
      intent: 'collect secret then run',
      domain: 'test',
      inputs: { apiKey: 'sk-secret' },
      requiredKnowledge: [
        {
          ...readyReq,
          id: 'api-key',
          description: 'Customer API key',
          category: 'credential_or_secret',
          acquisitionMode: 'ask_user',
          sensitivity: 'secret',
          currentConfidence: 0,
        },
      ],
      budget: { maxSteps: 3 },
    }
    const collector = createRuntimeEventCollector()

    const result = await runAgentTask({
      task,
      adapter: adapter(),
      onEvent: collector.onEvent,
      knowledge: {
        answerQuestions: () => ({ question_api_key: 'sk-real-secret' }),
        refreshReadiness: ({ previous }) => ({
          ...previous,
          readinessScore: 1,
          blockingMissingRequirements: [],
          nonBlockingGaps: [],
          reason: 'Secret was supplied.',
          severity: 'info',
          recommendedAction: 'run_agent',
          bundle: {
            ...previous.bundle,
            readinessScore: 1,
            missing: [],
            userAnswers: { question_api_key: 'sk-real-secret' },
          },
        }),
      },
    })

    const serializedEvents = JSON.stringify(collector.events)

    expect(result.status).toBe('completed')
    expect(decideKnowledgeReadiness(result.knowledge).status).toBe('ready')
    expect(result.knowledge.blockingMissingRequirements).toEqual([])
    expect(result.questions).toHaveLength(1)
    expect(serializedEvents).not.toContain('sk-secret')
    expect(serializedEvents).not.toContain('sk-real-secret')
    expect(serializedEvents).not.toContain('Customer API key')
    expect(serializedEvents).toContain('[redacted]')
  })

  it('blocks streaming backend execution when readiness is missing', async () => {
    let streamed = false
    const backend: AgentExecutionBackend = {
      kind: 'test-backend',
      async *stream() {
        streamed = true
        yield { type: 'text_delta', text: 'should not run' }
      },
    }
    const events: RuntimeStreamEvent[] = []
    for await (const event of runAgentTaskStream({
      task: {
        id: 'stream-blocked',
        intent: 'run',
        requiredKnowledge: [{ ...readyReq, currentConfidence: 0 }],
      },
      backend,
    })) {
      events.push(event)
    }

    expect(streamed).toBe(false)
    expect(events.map((event) => event.type)).toEqual([
      'task_start',
      'readiness_start',
      'readiness_end',
      'task_end',
      'final',
    ])
    expect(events.at(-1)).toMatchObject({ type: 'final', status: 'blocked' })
  })

  it('streams through a backend, persists events, and resumes sessions', async () => {
    const store = new InMemoryRuntimeSessionStore()
    const sessions: string[] = []
    const backend: AgentExecutionBackend<AgentBackendInput> = {
      kind: 'coding-harness',
      start: (_input, ctx) => ({
        id: ctx.requestedSessionId ?? 'session-1',
        backend: 'coding-harness',
        status: 'active',
        resumeToken: 'resume-1',
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      }),
      resume: (session) => {
        sessions.push(session.id)
        return { ...session, status: 'active' }
      },
      async *stream(input) {
        yield { type: 'text_delta', text: input.message ?? '' }
        yield { type: 'tool_call', toolName: 'edit', args: { path: 'secret.ts' } }
        yield { type: 'tool_result', toolName: 'edit', result: { ok: true } }
      },
    }
    const task = { id: 'stream-ready', intent: 'continue coding', requiredKnowledge: [readyReq] }

    const first = await collect(
      runAgentTaskStream({
        task,
        backend,
        input: { message: 'hello' },
        sessionStore: store,
        sessionId: 'session-1',
      }),
    )
    const second = await collect(
      runAgentTaskStream({
        task,
        backend,
        input: { message: ' again' },
        sessionStore: store,
        sessionId: 'session-1',
        resume: true,
      }),
    )

    expect(first.find((event) => event.type === 'session_created')).toBeDefined()
    expect(second.find((event) => event.type === 'session_resumed')).toBeDefined()
    expect(sessions).toEqual(['session-1'])
    expect(store.get('session-1')?.status).toBe('completed')
    expect(store.listEvents('session-1').some((event) => event.type === 'tool_call')).toBe(true)

    const toolCall = first.find((event) => event.type === 'tool_call')!
    expect(JSON.stringify(sanitizeRuntimeStreamEvent(toolCall))).not.toContain('secret.ts')
    expect(
      JSON.stringify(sanitizeRuntimeStreamEvent(toolCall, { includeControlPayloads: true })),
    ).toContain('secret.ts')
  })

  it('maps sandbox prompt events into runtime stream events', async () => {
    const backend = createSandboxPromptBackend({
      getBox: () => ({ id: 'box-1' }),
      getSessionId: (box) => box.id,
      async *streamPrompt() {
        yield { type: 'message.part.updated', data: { text: 'hi' } }
        yield { type: 'tool_call', data: { name: 'Read', input: { path: '/tmp/a' } } }
        yield { type: 'tool_result', data: { name: 'Read', output: 'ok' } }
      },
    })
    const events = await collect(
      runAgentTaskStream({
        task: { id: 'sandbox-task', intent: 'inspect', requiredKnowledge: [readyReq] },
        backend,
        input: { message: 'go' },
      }),
    )

    expect(events.find((event) => event.type === 'session_created')).toMatchObject({
      type: 'session_created',
      session: { id: 'box-1', backend: 'sandbox' },
    })
    expect(
      events.filter((event) => event.type === 'text_delta').map((event) => event.text),
    ).toEqual(['hi'])
    expect(events.find((event) => event.type === 'tool_call')).toMatchObject({
      type: 'tool_call',
      toolName: 'Read',
    })
  })

  it('unwraps the @tangle-network/sandbox `data.part.text` shape natively (no mapEvent shim needed)', async () => {
    // The sandbox SDK emits `message.part.updated` with the text nested
    // under `data.part.text` (the canonical sandbox-SDK shape). Before
    // this fix, the default mapper looked at `data.text`/`data.delta`
    // only and silently dropped every part-text event — forcing every
    // sandbox-SDK consumer to ship a `mapEvent` shim (see blueprint-
    // agent#1758, tangle-network/agent-runtime#35). This test pins the
    // native unwrap so a regression here breaks the entire sandbox-SDK
    // → agent-runtime chat-engine path.
    const backend = createSandboxPromptBackend({
      getBox: () => ({ id: 'box-sandbox-sdk' }),
      getSessionId: (box) => box.id,
      async *streamPrompt() {
        yield { type: 'message.part.updated', data: { part: { type: 'text', text: 'hello' } } }
        yield { type: 'message.part.updated', data: { part: { type: 'text', text: ' world' } } }
        // A part of a non-text kind should NOT produce a text_delta —
        // those are handled by the `tool_call`/`tool_result` branches
        // when the consumer streams the matching event types.
        yield { type: 'message.part.updated', data: { part: { type: 'tool', name: 'bash' } } }
      },
    })
    const events = await collect(
      runAgentTaskStream({
        task: { id: 'sandbox-sdk-shape', intent: 'inspect', requiredKnowledge: [readyReq] },
        backend,
        input: { message: 'go' },
      }),
    )

    expect(
      events.filter((event) => event.type === 'text_delta').map((event) => event.text),
    ).toEqual(['hello', ' world'])
  })

  it('stops a backend and emits failed final event when streaming throws', async () => {
    const store = new InMemoryRuntimeSessionStore()
    const stopped: string[] = []
    const backend: AgentExecutionBackend = {
      kind: 'failing-harness',
      stop: (_session, reason) => {
        stopped.push(reason)
      },
      async *stream() {
        yield { type: 'text_delta', text: 'partial' }
        throw new Error('sandbox lost')
      },
    }
    const events = await collect(
      runAgentTaskStream({
        task: { id: 'failing-task', intent: 'run', requiredKnowledge: [readyReq] },
        backend,
        sessionStore: store,
        sessionId: 'failing-session',
      }),
    )

    expect(stopped).toEqual(['sandbox lost'])
    expect(store.get('failing-session')?.status).toBe('failed')
    expect(store.listEvents('failing-session').at(-1)).toMatchObject({
      type: 'final',
      status: 'failed',
    })
    expect(events.find((event) => event.type === 'backend_error')).toMatchObject({
      type: 'backend_error',
      backend: 'failing-harness',
      message: 'sandbox lost',
      recoverable: true,
    })
    expect(events.at(-1)).toMatchObject({ type: 'final', status: 'failed', text: 'partial' })
  })

  it('createRuntimeStreamEventCollector redacts payloads, evidence ids, user answers, and metadata by default', async () => {
    const collector = createRuntimeStreamEventCollector()
    const backend = createIterableBackend<AgentBackendInput>({
      kind: 'fake-stream',
      async *stream(_input, ctx) {
        yield {
          type: 'tool_call',
          task: ctx.task,
          session: ctx.session,
          toolName: 'shell',
          args: { cmd: 'rm -rf /etc/secret.txt' },
          timestamp: '2026-05-10T00:00:00.000Z',
        }
        yield {
          type: 'tool_result',
          task: ctx.task,
          session: ctx.session,
          toolName: 'shell',
          result: { stdout: 'sk-leaked' },
          timestamp: '2026-05-10T00:00:00.000Z',
        }
        yield {
          type: 'artifact',
          task: ctx.task,
          session: ctx.session,
          artifactId: 'a1',
          name: 'report.json',
          mimeType: 'application/json',
          uri: 's3://internal/secret-bucket/key',
          content: 'confidential-deliverable-body',
          metadata: { customerId: 'cust-99' },
          timestamp: '2026-05-10T00:00:00.000Z',
        }
        yield {
          type: 'proposal_created',
          task: ctx.task,
          session: ctx.session,
          proposalId: 'p1',
          title: 'confidential-proposal-title',
          status: 'pending',
          timestamp: '2026-05-10T00:00:00.000Z',
        }
        yield {
          type: 'text_delta',
          task: ctx.task,
          session: ctx.session,
          text: 'hi from agent',
          timestamp: '2026-05-10T00:00:00.000Z',
        }
      },
    })
    const task: AgentTaskSpec = {
      id: 'redact-stream',
      // Fixed operation kind — not user input. Real consumers MUST keep this static.
      intent: 'Run a sandbox shell turn',
      inputs: { command: 'cat /etc/secret.txt' },
      metadata: { customerId: 'cust-99', email: 'redact@example.com' },
      requiredKnowledge: [readyReq],
    }
    for await (const event of runAgentTaskStream({ task, backend, input: { message: 'go' } })) {
      collector.onEvent(event)
    }

    const serialized = JSON.stringify(collector.events)
    // The load-bearing assertion: nothing user-controlled escapes by default.
    expect(serialized).not.toContain('rm -rf')
    expect(serialized).not.toContain('sk-leaked')
    expect(serialized).not.toContain('cat /etc/secret.txt')
    expect(serialized).not.toContain('secret-bucket')
    expect(serialized).not.toContain('cust-99')
    expect(serialized).not.toContain('redact@example.com')
    // Produced artifact body and proposal title are payloads — redacted by default.
    expect(serialized).not.toContain('confidential-deliverable-body')
    expect(serialized).not.toContain('confidential-proposal-title')
    // The collector still records each event by `type` so consumers can act on the stream.
    expect(collector.summary().eventCountsByType.tool_call).toBe(1)
    expect(collector.summary().eventCountsByType.tool_result).toBe(1)
    expect(collector.summary().eventCountsByType.artifact).toBe(1)
    expect(collector.summary().eventCountsByType.proposal_created).toBe(1)
    expect(collector.summary().finalStatus).toBe('completed')
    expect(collector.summary().finalText).toBe('hi from agent')
  })

  it('preserves the stream failure when backend cleanup also fails', async () => {
    const backend: AgentExecutionBackend = {
      kind: 'cleanup-fails',
      stop: () => {
        throw new Error('cleanup refused')
      },
      // Regression test: a stream generator that throws before any yield
      // exercises the runtime's empty-event cleanup path (backend_error /
      // task_end / final must still flow).
      // biome-ignore lint/correctness/useYield: see comment above
      async *stream() {
        throw new Error('primary stream failure')
      },
    }
    const events = await collect(
      runAgentTaskStream({
        task: { id: 'cleanup-failure-task', intent: 'run', requiredKnowledge: [readyReq] },
        backend,
      }),
    )

    expect(events.find((event) => event.type === 'backend_error')).toMatchObject({
      type: 'backend_error',
      message: 'primary stream failure; backend stop failed: cleanup refused',
    })
    expect(events.at(-1)).toMatchObject({
      type: 'final',
      status: 'failed',
      reason: 'primary stream failure',
    })
  })
})

async function collect(iterable: AsyncIterable<RuntimeStreamEvent>): Promise<RuntimeStreamEvent[]> {
  const events: RuntimeStreamEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

describe('applyRunRecordDefaults — canonical failureClass propagation', () => {
  function rec(overrides: Partial<RunRecord> = {}): RunRecord {
    return {
      runId: 'run-1',
      experimentId: 'exp-1',
      candidateId: 'cand-1',
      seed: 0,
      model: 'm@v',
      promptHash: 'sha256:p',
      configHash: 'sha256:c',
      commitSha: 'abc',
      wallMs: 10,
      costUsd: 0,
      tokenUsage: { input: 0, output: 0 },
      outcome: { holdoutScore: 0, raw: {} },
      splitTag: 'holdout',
      ...overrides,
    }
  }

  it('promotes a canonical control failureClass onto records that lack one', () => {
    const out = applyRunRecordDefaults([rec()], 'scn-1', 'tool_recovery_failure')
    expect(out[0]?.failureClass).toBe('tool_recovery_failure')
    expect(out[0]?.scenarioId).toBe('scn-1')
  })

  it('never overrides a failureClass the adapter set explicitly', () => {
    const out = applyRunRecordDefaults(
      [rec({ failureClass: 'hallucination', scenarioId: 'kept' })],
      'scn-1',
      'tool_recovery_failure',
    )
    expect(out[0]?.failureClass).toBe('hallucination')
    expect(out[0]?.scenarioId).toBe('kept')
  })

  it('does NOT promote a non-taxonomy control string (stays unclassified)', () => {
    // agent-builder's ad-hoc "forge_build_unsatisfied" is not a FailureClass —
    // it must not pollute the canonical cross-agent key.
    const out = applyRunRecordDefaults([rec()], 'scn-1', 'forge_build_unsatisfied')
    expect(out[0]?.failureClass).toBeUndefined()
  })
})
