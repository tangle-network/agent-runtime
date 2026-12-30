import type { SandboxEvent } from '@tangle-network/sandbox'
import { describe, expect, it } from 'vitest'
import {
  assertSandboxServedModel,
  createSandboxUsageLedger,
  extractLlmCallEvent,
  sandboxEventServedBackend,
  sumSandboxUsage,
} from '../../src/runtime/sandbox-events'

describe('sumSandboxUsage — meter an openSandboxRun turn', () => {
  it.each(['done', 'result'])('preserves incomplete accounting on a %s receipt', (type) => {
    const usage = { inputTokens: 49661, outputTokens: 1164, reasoningTokens: 417 }
    const event: SandboxEvent = {
      type,
      data: {
        ...(type === 'error' || type === 'done' ? { tokenUsage: usage } : { usage }),
        totalCostUsd: 0.02,
        tokensKnown: false,
        usdKnown: false,
      },
    }
    expect(sumSandboxUsage([event, structuredClone(event)])).toMatchObject({
      input: 49661,
      output: 1164,
      costUsd: 0.02,
      tokensKnown: false,
      usdKnown: false,
    })
  })

  it('does not promote an incomplete error receipt when done repeats the same totals', () => {
    const data = {
      tokenUsage: { inputTokens: 7, outputTokens: 3 },
      totalCostUsd: 0.02,
      usageMode: 'cumulative',
      tokensKnown: false,
      usdKnown: false,
    }
    expect(
      sumSandboxUsage([
        { type: 'error', data },
        { type: 'done', data },
      ]),
    ).toEqual({
      input: 7,
      output: 3,
      costUsd: 0.02,
      tokensKnown: false,
      usdKnown: false,
    })
  })

  it('retains a reasoning-only lower bound without claiming the output total is complete', () => {
    expect(
      sumSandboxUsage([
        { type: 'done', data: { tokenUsage: { inputTokens: 7, reasoningTokens: 3 } } },
      ]),
    ).toMatchObject({ input: 7, output: 3, tokensKnown: false, usdKnown: false })
  })

  it('prefers authoritative envelope accounting across different alias spellings', () => {
    expect(
      sumSandboxUsage([
        {
          type: 'done',
          data: {
            tokenUsage: { inputTokens: 7, outputTokens: 3, costUsd: 99, costKnown: true },
            totalCostUsd: 0.02,
            usdKnown: false,
            tokensKnown: false,
          },
        },
      ]),
    ).toEqual({ input: 7, output: 3, costUsd: 0.02, tokensKnown: false, usdKnown: false })
  })

  it.each([
    { tokensKnown: true, tokens_known: false, costKnown: true, usdKnown: false },
    { tokensKnown: 'false', usdKnown: 'false' },
    { tokensKnown: null, usdKnown: null },
    { tokensKnown: 0, usdKnown: 0 },
  ])('keeps conflicting or malformed completeness markers unknown: %j', (markers) => {
    expect(
      sumSandboxUsage([
        {
          type: 'done',
          data: {
            tokenUsage: { inputTokens: 7, outputTokens: 3 },
            totalCostUsd: 0.02,
            ...markers,
          },
        },
      ]),
    ).toMatchObject({ input: 7, output: 3, costUsd: 0.02, tokensKnown: false, usdKnown: false })
  })

  it.each(['error', 'done'])(
    'retains explicit incomplete accounting on a counter-free %s receipt',
    (type) => {
      expect(
        sumSandboxUsage([
          { type: 'llm_call', data: { tokensIn: 7, tokensOut: 3 } },
          { type, data: { tokensKnown: false, usdKnown: false } },
        ]),
      ).toMatchObject({ input: 7, output: 3, tokensKnown: false, usdKnown: false })
    },
  )

  it('counts repeated terminal totals once after incremental usage', () => {
    const events: SandboxEvent[] = [
      { type: 'llm_call', id: 'call-1', data: { tokensIn: 100, tokensOut: 40, costUsd: 0.01 } },
      {
        type: 'result',
        id: 'result-1',
        data: { usage: { inputTokens: 150, outputTokens: 60, costUsd: 0.015 } },
      },
      {
        type: 'done',
        id: 'done-1',
        data: { tokenUsage: { inputTokens: 150, outputTokens: 60 }, totalCostUsd: 0.015 },
      },
    ]
    expect(sumSandboxUsage(events)).toEqual({ input: 150, output: 60, costUsd: 0.015 })
  })

  it('reads the sidecar running count as a floor until the turn reports its total', () => {
    const running = (inputTokens: number, outputTokens: number): SandboxEvent => ({
      type: 'usage',
      data: { usageMode: 'cumulative', tokenUsage: { inputTokens, outputTokens } },
    })
    const cutOff = [running(23_456, 16), running(66_965, 48)]
    expect(sumSandboxUsage(cutOff)).toMatchObject({
      input: 66_965,
      output: 48,
      tokensKnown: false,
      tokensUnknownReason: 'the turn ended before its harness reported a final count',
    })
    const total = { inputTokens: 111_890, outputTokens: 1_081 }
    // A turn that ends without counts was not counted by ending.
    expect(sumSandboxUsage([...cutOff, { type: 'done', data: {} }])).toMatchObject({
      input: 66_965,
      output: 48,
      tokensKnown: false,
    })
    // The turn's own total and price stand alone: a running count adds neither tokens nor doubt.
    expect(
      sumSandboxUsage([
        ...cutOff,
        { type: 'done', data: { tokenUsage: total, totalCostUsd: 0.5 } },
      ]),
    ).toEqual({ input: 111_890, output: 1_081, costUsd: 0.5 })
  })

  it('keeps the price of a turn whose bill is complete and whose count is not', () => {
    const running: SandboxEvent = {
      type: 'usage',
      data: { usageMode: 'cumulative', tokenUsage: { inputTokens: 90, outputTokens: 1 } },
    }
    // What the Sandbox sends for a turn it continued after an empty answer.
    const billed: SandboxEvent = {
      type: 'done',
      data: {
        usageMode: 'cumulative',
        tokensKnown: false,
        tokenUsage: { inputTokens: 100, outputTokens: 40, tokensKnown: false },
        totalCostUsd: 0.5,
      },
    }
    const floor = {
      input: 100,
      output: 40,
      costUsd: 0.5,
      tokensKnown: false,
      tokensUnknownReason: 'the turn ended before its harness reported a final count',
    }
    expect(sumSandboxUsage([running, billed])).toEqual(floor)
    // The same turn without a bill has no price to keep.
    const { totalCostUsd: _bill, ...unbilled } = billed.data
    expect(sumSandboxUsage([running, { type: 'done', data: unbilled }])).toEqual({
      ...floor,
      costUsd: 0,
      usdKnown: false,
    })
  })

  it('doubts a bill below the cost the running count had already reported', () => {
    const running = (cost: number): SandboxEvent => ({
      type: 'usage',
      data: { usageMode: 'cumulative', tokenUsage: { inputTokens: 90, outputTokens: 1, cost } },
    })
    const billed: SandboxEvent = { type: 'done', data: { totalCostUsd: 0.25 } }
    const floor = {
      input: 90,
      output: 1,
      tokensKnown: false,
      tokensUnknownReason: 'the turn ended before its harness reported a final count',
    }
    expect(sumSandboxUsage([running(0.5), billed])).toEqual({
      ...floor,
      costUsd: 0.5,
      usdKnown: false,
    })
    // A running cost below the bill is only an earlier reading of it.
    expect(sumSandboxUsage([running(0.125), billed])).toEqual({ ...floor, costUsd: 0.25 })
  })

  it('doubts tokens and dollars apart when a cumulative receipt regresses in one of them', () => {
    const call: SandboxEvent = {
      type: 'llm_call',
      data: { tokensIn: 100, tokensOut: 40, costUsd: 0.25 },
    }
    const done = (inputTokens: number, outputTokens: number, totalCostUsd: number) => ({
      type: 'done',
      data: { tokenUsage: { inputTokens, outputTokens }, totalCostUsd },
    })
    expect(sumSandboxUsage([call, done(50, 20, 0.5)])).toEqual({
      input: 100,
      output: 40,
      costUsd: 0.5,
      tokensKnown: false,
      tokensUnknownReason: 'cumulative usage tokensOut is below already credited usage',
    })
    expect(sumSandboxUsage([call, done(150, 60, 0.125)])).toEqual({
      input: 150,
      output: 60,
      costUsd: 0.25,
      usdKnown: false,
    })
  })

  it('does not charge a replayed per-call receipt twice', () => {
    const event: SandboxEvent = {
      type: 'llm_call',
      id: 'call-1',
      data: { tokensIn: 100, tokensOut: 40, costUsd: 0.01 },
    }
    expect(sumSandboxUsage([event, structuredClone(event)])).toEqual({
      input: 100,
      output: 40,
      costUsd: 0.01,
    })
  })

  it('keeps a regressing cumulative receipt unknown without subtracting observed spend', () => {
    expect(
      sumSandboxUsage([
        { type: 'llm_call', data: { tokensIn: 100, tokensOut: 40, costUsd: 0.01 } },
        {
          type: 'done',
          data: { tokenUsage: { inputTokens: 50, outputTokens: 20 }, totalCostUsd: 0.005 },
        },
      ]),
    ).toMatchObject({ input: 100, output: 40, costUsd: 0.01, tokensKnown: false, usdKnown: false })
  })

  it('sums explicitly incremental terminal usage across mixed event shapes', () => {
    const events: SandboxEvent[] = [
      { type: 'delta', data: { text: 'thinking' } } as SandboxEvent,
      { type: 'llm_call', data: { tokensIn: 100, tokensOut: 40, costUsd: 0.01 } } as SandboxEvent,
      {
        type: 'done',
        data: {
          usageMode: 'delta',
          tokenUsage: { inputTokens: 50, outputTokens: 20 },
          totalCostUsd: 0.005,
        },
      } as SandboxEvent,
    ]
    expect(sumSandboxUsage(events)).toEqual({ input: 150, output: 60, costUsd: 0.015 })
  })
})

describe('extractLlmCallEvent — strict numeric coercion', () => {
  it('rejects a NaN token count rather than poisoning the ledger', () => {
    expect(
      extractLlmCallEvent(
        { type: 'llm_call', data: { model: 'm', tokensIn: Number.NaN } },
        'agent',
      ),
    ).toBeUndefined()
  })

  it.each([
    {
      type: 'result',
      data: { usage: { inputTokens: 2, outputTokens: 3, reasoningTokens: 2 } },
    },
    {
      type: 'usage',
      data: { inputTokens: 2, outputTokens: 3, reasoningTokens: 2 },
    },
  ] as const)('does not add the reasoning subset to inclusive output for $type events', (event) => {
    expect(extractLlmCallEvent(event, 'agent')).toEqual({
      type: 'llm_call',
      model: 'agent',
      tokensIn: 2,
      tokensOut: 3,
      usdKnown: false,
    })
  })

  // Regression: sandbox 0.4.0's terminal `done` event carries usage under
  // `tokenUsage` (not `usage`) with cost top-level — without this the in-process
  // loopDispatch ledger read {0,0} and the backend-integrity guard misreported a
  // real sandboxed run as a stub.
  it('extracts cost and inclusive tokens from the canonical done event', () => {
    expect(
      extractLlmCallEvent(
        {
          type: 'done',
          data: {
            tokenUsage: {
              inputTokens: 17381,
              outputTokens: 3970,
              reasoningTokens: 2119,
              cacheReadInputTokens: 1792,
            },
            totalCostUsd: 0.0042,
            model: 'deepseek-v4-pro',
          },
        },
        'agent',
      ),
    ).toEqual({
      type: 'llm_call',
      model: 'deepseek-v4-pro',
      tokensIn: 17381,
      tokensOut: 3970,
      costUsd: 0.0042,
      // The same record states what the provider served from cache. Without it the budget
      // charges a re-read prefix at the price of new work.
      promptCache: { readTokens: 1792 },
    })
  })

  it('returns undefined for a `done` event with no tokenUsage (no phantom cost)', () => {
    expect(extractLlmCallEvent({ type: 'done', data: { requestId: 'x' } }, 'agent')).toBeUndefined()
  })
})

describe('the event decoders stay pure so a failed run can still be read', () => {
  // A failed turn is exactly the turn whose events matter most: the analyst trace store
  // (`iterations-to-trace-store`), `sumSandboxUsage` inside a `receipt:` callback, and the chat
  // projection all walk stored events AFTER the run settled. If reading an error event threw,
  // every one of those readers would lose the failure it exists to report.
  const failedTurn: SandboxEvent[] = [
    { type: 'llm_call', data: { tokensIn: 100, tokensOut: 40, costUsd: 0.01 } } as SandboxEvent,
    {
      type: 'error',
      data: { success: false, error: { message: 'No API key found for anthropic' } },
    } as SandboxEvent,
    { type: 'done', data: { status: 'failed' } } as SandboxEvent,
  ]

  it('sumSandboxUsage still meters the spend of a turn that ended in failure', () => {
    expect(sumSandboxUsage(failedTurn)).toEqual({ input: 100, output: 40, costUsd: 0.01 })
  })
})

describe('sandboxEventServedBackend — a request is not a receipt', () => {
  it('decodes the platform report', () => {
    expect(
      sandboxEventServedBackend({
        type: 'execution.started',
        data: {
          effectiveBackend: {
            provider: 'openai-compat',
            model: 'deepseek/deepseek-v4-flash',
            source: 'environment',
          },
        },
      } as SandboxEvent),
    ).toEqual({
      provider: 'openai-compat',
      model: 'deepseek/deepseek-v4-flash',
      source: 'environment',
    })
  })

  it('accepts a route-qualified spelling of the same leaf model', () => {
    // The platform may report the model bare, provider-qualified, or route-qualified, and it
    // reports the provider in its own field. A longer route to the SAME leaf is a routing
    // difference; failing on it would ground every run over a spelling.
    for (const model of ['glm-5.2', 'zai-coding-plan/glm-5.2', 'openai-compat/zai/glm-5.2']) {
      expect(() =>
        assertSandboxServedModel(
          { type: 'done', data: { effectiveBackend: { model } } } as SandboxEvent,
          { provider: 'zai-coding-plan', model: 'glm-5.2' },
        ),
      ).not.toThrow()
    }
  })

  it('refuses a different version of the same model family', () => {
    // Measured directly against the provider API: a request for glm-5.2 was served glm-5.3. A
    // version suffix is the whole difference between two instruments, never noise to absorb.
    expect(() =>
      assertSandboxServedModel(
        {
          type: 'done',
          data: { effectiveBackend: { model: 'zai-coding-plan/glm-5.3' } },
        } as SandboxEvent,
        { provider: 'zai-coding-plan', model: 'glm-5.2' },
      ),
    ).toThrow(/sandbox served model "zai-coding-plan\/glm-5.3"/)
  })
})

describe('SandboxUsageLedger settled usage projection', () => {
  it('uses one deduplicated credit pass and returns a detached last-turn snapshot', () => {
    const ledger = createSandboxUsageLedger()
    const event: SandboxEvent = {
      id: 'receipt',
      type: 'done',
      data: {
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          reasoningTokens: 2,
          cacheReadInputTokens: 20,
          cacheCreationInputTokens: 10,
          totalCostUsd: 0,
        },
      },
    }
    expect(ledger.settledUsage()).toBeUndefined()
    ledger.observe(event, 'worker')
    expect(ledger.observe(event, 'worker')).toBeUndefined()
    ledger.settleTurn('worker')
    const usage = ledger.settledUsage()
    expect(usage).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      reasoningTokens: 2,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 10,
      cost: 0,
    })
    if (!usage) throw new Error('Expected a settled receipt')
    usage.inputTokens = 999
    expect(ledger.settledUsage()?.inputTokens).toBe(100)
    ledger.settleTurn('worker')
    expect(ledger.settledUsage()).toBeUndefined()
    expect(ledger.tokenUsage()).toMatchObject({ input: 100, output: 10 })
  })

  it.each([1n, { invalid: true }, Number.NaN, Number.POSITIVE_INFINITY])(
    'keeps malformed optional counters unknown without throwing',
    (totalTokens) => {
      const ledger = createSandboxUsageLedger()
      expect(() =>
        ledger.observe(
          {
            id: 'malformed-optional',
            type: 'done',
            data: { tokenUsage: { inputTokens: 100, outputTokens: 10, totalTokens } },
          },
          'worker',
        ),
      ).not.toThrow()
      ledger.settleTurn('worker')
      expect(ledger.settledUsage()).toBeUndefined()
    },
  )
})
