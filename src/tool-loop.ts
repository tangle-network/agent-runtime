/**
 * Bounded turn-level tool-dispatch loop.
 *
 * `runAgentTaskStream` runs ONE model turn; `runAgentRounds` orchestrates DELEGATED
 * multi-agent topologies (refine / fanout-vote). Neither is the everyday
 * interactive shape: a chat turn where the model may emit tool calls, each is
 * executed, the results are folded back, and the turn re-runs until the model
 * stops (or a turn cap). Every agent app hand-rolls that loop — this is it,
 * as a reusable primitive.
 *
 * Substrate-neutral by design: the caller supplies `streamTurn` (wrapping
 * whatever backend / `runAgentTaskStream` it uses) and `executeToolCall`
 * (routing to its executors). This module owns the LOOP; the caller owns the
 * model and the executors. `Raw` (streaming variant) is the caller's own
 * event type. When the provider refuses a request as longer than the model's
 * context window, the loop shortens the old middle of the conversation, says so
 * ({@link HistoryShortened}) and sends that turn again; until then every request
 * carries the full history.
 */

import type { RuntimeHooks } from './runtime-hooks'
import { toolLoop } from './tool-loop-core'

export interface ToolLoopCall {
  toolCallId?: string
  toolName: string
  args: Record<string, unknown>
  /**
   * Provider-specific fields the model attached to this call, echoed back on
   * its assistant `tool_calls` entry in the next request. Gemini 3 returns
   * `extra_content: { google: { thought_signature } }` on each call and answers
   * HTTP 400 when the next request omits it.
   */
  providerFields?: Record<string, unknown>
}

/** Outcome of one tool dispatch — structurally compatible with a hub/integration
 *  tool-outcome union, so callers can fold either through the loop. */
export type ToolCallOutcome =
  | { ok: true; result: unknown }
  | { ok: false; code: string; message: string; status?: number }

/** One OpenAI-shaped tool-call entry carried on an assistant message, plus any
 *  provider-specific fields the model attached to the call (`ToolLoopCall.providerFields`). */
export interface ToolLoopAssistantToolCall {
  [providerField: string]: unknown
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/**
 * A message in the running conversation the loop sends to `streamTurn`.
 *
 * The base `{ role, content }` covers `system` / `user` / plain `assistant`
 * turns. Two optional fields carry the OpenAI function-calling contract so a
 * strict model (Claude, and any OpenAI-compatible provider that validates tool
 * history) reads its own tool use back instead of re-issuing the same call:
 *
 *   - an assistant turn that emitted tool calls carries `tool_calls`, and its
 *     `content` is `null` when the turn was tool-only;
 *   - each tool result is its own `{ role: 'tool', tool_call_id, content }`
 *     message keyed to the call that produced it.
 *
 * Widening is additive: a `streamTurn` that reads only `role` + `content` still
 * works; one that forwards the whole message to an OpenAI-compatible endpoint
 * now sends correct tool history.
 */
export type ToolLoopMessage = {
  role: string
  content: string | null
  tool_calls?: ToolLoopAssistantToolCall[]
  tool_call_id?: string
}

/**
 * One progress report from a running tool, shaped like an MCP `notifications/progress`
 * payload: a free-text `message`, a monotonic `progress` count with an optional
 * `total`, and any structured `data` the caller's UI understands.
 */
export interface ToolProgressUpdate {
  message?: string
  progress?: number
  total?: number
  data?: unknown
}

/** What the loop hands a running tool besides its call. */
export interface ToolCallContext {
  /**
   * Report progress while the call runs. The streaming loop yields each update as a
   * `tool_progress` step, in order, before the call's `tool_result`; updates sent after
   * the call settles are dropped.
   */
  progress: (update: ToolProgressUpdate) => void
}

/** Executes one tool call. Implementations that take only the call stay valid. */
export type ToolCallExecutor = (
  call: ToolLoopCall,
  context: ToolCallContext,
) => Promise<ToolCallOutcome>

// ── Awaitable variant (drain-only callers, tests) ──────────────────────────

export type ToolLoopEvent =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; call: ToolLoopCall }
  | { type: 'other'; event: unknown }

/** Why the loop stopped. `completed` = model finished naturally; `stuck-loop` =
 *  ≥3 consecutive model turns issuing the same calls (tool + args); `backstop` = hit the
 *  runaway-backstop cap (200 by default); `deadline` = wall-clock deadlineMs
 *  exceeded; `budget` = maxCostUsd exhausted. Non-`completed` stops are infra /
 *  resource outcomes — eval scoring must distinguish them from capability failure. */
export type ToolLoopStopReason = 'completed' | 'stuck-loop' | 'backstop' | 'deadline' | 'budget'

/** One shortening of the conversation: the provider refused a request as longer than the model's
 *  context window, so the loop replaced the oldest middle messages with a short note and sent the
 *  turn again. Answers from here on rest on the shortened conversation. */
export interface HistoryShortened {
  /** The model turn that was refused, 1-based. */
  turn: number
  /** Messages in the refused request, the system prompt included. */
  messagesBefore: number
  /** Messages in the request sent in its place, the note included. */
  messagesAfter: number
}

export interface ToolLoopResult {
  finalText: string
  toolResults: Array<{ call: ToolLoopCall; label: string; outcome: ToolCallOutcome }>
  turns: number
  stopReason: ToolLoopStopReason
  /** @deprecated Use `stopReason !== 'completed'` instead. */
  cappedOut: boolean
  /** Each shortening, in order. Absent when every request carried the full history. */
  historyShortened?: HistoryShortened[]
}

export interface RunToolLoopOptions {
  systemPrompt: string
  userMessage: string
  priorMessages?: ToolLoopMessage[]
  streamTurn: (messages: ToolLoopMessage[]) => AsyncIterable<ToolLoopEvent>
  executeToolCall: ToolCallExecutor
  /** Receives each progress update a running tool reports, in order. */
  onToolProgress?: (call: ToolLoopCall, update: ToolProgressUpdate) => void
  isExecutableTool: (toolName: string) => boolean
  /** Runaway-backstop cap. Default 200 — set far above any legitimate workflow.
   *  For per-workflow limits, use `maxCostUsd` or `deadlineMs` instead. */
  maxToolTurns?: number
  /** Wall-clock deadline in ms since epoch (Date.now()-based). When exceeded the
   *  loop stops with stopReason `deadline`. */
  deadlineMs?: number
  /** Maximum total cost in USD. Requires `costOf` to meter each tool call. */
  maxCostUsd?: number
  /** Return the USD cost of one outcome. Required for `maxCostUsd` to work. */
  costOf?: (call: ToolLoopCall, outcome: ToolCallOutcome) => number
  /** How many of one model turn's calls run at once. Default 1: one at a time, in call order.
   *  Above 1, results and tool messages still keep call order; once `maxCostUsd` is spent no
   *  further call starts, and the turn stops with `budget` after the started calls settle. */
  maxConcurrentToolCalls?: number
  renderResult?: (label: string, outcome: ToolCallOutcome) => string
  labelFor?: (call: ToolLoopCall) => string
  runId?: string
  scenarioId?: string
  hooks?: RuntimeHooks
}

/** Run the bounded tool loop and return the final text + every executed tool
 *  outcome. Awaitable — callers needing to stream events to a UI use
 *  {@link streamToolLoop}. */
export async function runToolLoop(opts: RunToolLoopOptions): Promise<ToolLoopResult> {
  const toolResults: ToolLoopResult['toolResults'] = []
  const steps = toolLoop<ToolLoopEvent>({
    ...opts,
    messages: seedMessages(opts),
    extractText: (event) => (event.type === 'text' ? event.text : ''),
    extractToolCall: (event) => (event.type === 'tool_call' ? event.call : null),
    onToolResult: (result) => toolResults.push(result),
  })
  let step = await steps.next()
  while (!step.done) step = await steps.next()
  return { ...step.value, toolResults, cappedOut: step.value.stopReason !== 'completed' }
}

// ── Streaming variant (SSE chat runtimes + per-event telemetry) ────────────

export type StreamToolLoopYield<Raw> =
  | {
      kind: 'event'
      event: Raw
      /** On the first event after a shortening only: each one since the previous event. The turn
       *  this event opens was answered from the shortened conversation. */
      historyShortened?: HistoryShortened[]
    }
  | {
      kind: 'tool_progress'
      toolName: string
      toolCallId?: string
      update: ToolProgressUpdate
    }
  | {
      kind: 'tool_result'
      toolName: string
      toolCallId?: string
      label: string
      outcome: ToolCallOutcome
    }
  | {
      kind: 'capped'
      pending: number
      stopReason: Exclude<ToolLoopStopReason, 'completed'>
      /** On `deadline` only: the conversation after the system prompt, every tool call answered.
       *  Passing it back as `priorMessages` with no `userMessage` continues the same turn. The last
       *  `user` message is always the caller's own, never the note a shortening leaves. */
      messages?: ToolLoopMessage[]
    }

export interface StreamToolLoopOptions<Raw> {
  systemPrompt: string
  /** Omit to continue a checkpointed turn whose `priorMessages` already end with tool results. */
  userMessage?: string
  priorMessages?: ToolLoopMessage[]
  streamTurn: (messages: ToolLoopMessage[]) => AsyncIterable<Raw>
  extractText: (event: Raw) => string
  extractToolCall: (event: Raw) => ToolLoopCall | null
  isExecutableTool: (toolName: string) => boolean
  executeToolCall: ToolCallExecutor
  /** Runaway-backstop cap. Default 200 — set far above any legitimate workflow. */
  maxToolTurns?: number
  /** Wall-clock deadline in ms since epoch (Date.now()-based). */
  deadlineMs?: number
  /** Maximum total cost in USD. Requires `costOf` to meter each tool call. */
  maxCostUsd?: number
  /** Return the USD cost of one outcome. Required for `maxCostUsd` to work. */
  costOf?: (call: ToolLoopCall, outcome: ToolCallOutcome) => number
  /** How many of one model turn's calls run at once. Default 1: one at a time, in call order.
   *  Above 1, each call's `tool_progress` streams as it lands; `tool_result`s and tool messages
   *  keep call order. Once `maxCostUsd` is spent no further call starts, and the turn stops
   *  with `budget` after the started calls settle. */
  maxConcurrentToolCalls?: number
  renderResult?: (label: string, outcome: ToolCallOutcome) => string
  labelFor?: (call: ToolLoopCall) => string
  runId?: string
  scenarioId?: string
  hooks?: RuntimeHooks
}

/** Streaming bounded tool loop: yields each raw turn event (the caller maps +
 *  telemetries + re-emits it), marked with `historyShortened` when old messages were
 *  dropped to get it, each `tool_progress` a running tool reports, and
 *  each executed `tool_result`; emits one `capped` if it stops for any
 *  non-completed reason with calls still pending. */
export async function* streamToolLoop<Raw>(
  opts: StreamToolLoopOptions<Raw>,
): AsyncGenerator<StreamToolLoopYield<Raw>, void, unknown> {
  yield* toolLoop({ ...opts, messages: seedMessages(opts) })
}

function seedMessages(
  opts: Pick<StreamToolLoopOptions<never>, 'systemPrompt' | 'priorMessages' | 'userMessage'>,
): ToolLoopMessage[] {
  return [
    { role: 'system', content: opts.systemPrompt },
    ...(opts.priorMessages ?? []),
    ...(opts.userMessage !== undefined ? [{ role: 'user', content: opts.userMessage }] : []),
  ]
}
