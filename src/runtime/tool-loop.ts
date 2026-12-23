/**
 * The manager's entry to the one tool loop (`../tool-loop-core`): a `ToolLoopChat` brain answers
 * each turn whole, reports its usage, and may be steered between turns. One turn is one inference
 * call. The brain is an injectable seam: a router model, a sandboxed CLI harness, or a script.
 */

import { ValidationError } from '../errors'
import type { ToolLoopCall, ToolLoopMessage } from '../tool-loop'
import { estimateTokens, historyNote, isNote, toolLoop } from '../tool-loop-core'
import {
  type CodeModeStore,
  type CodeModeToolContext,
  type CodeModeToolsOptions,
  codeModeArguments,
  codeModeModelOutput,
  createCodeModeTools,
  toolResultText,
} from './code-mode'
import type { ToolSpec } from './router-request-body'
import type { Spend } from './supervise/types'

/** Provider-neutral conversation record accepted by a tool-loop brain. */
export type ToolLoopMessageRecord = Record<string, unknown>

/** One provider-neutral tool request emitted by a tool-loop model. */
export interface ToolLoopToolCall {
  id: string
  name: string
  /** Raw JSON arguments emitted by the model. */
  arguments: string
  /** Opaque fields echoed on this call's assistant tool_calls entry, such as a provider signature. */
  providerFields?: Record<string, unknown>
}

/** Runtime-owned identity and cancellation for one logical inference call. The wrapper is frozen
 * before dispatch; a transport may observe the signal but cannot replace the authority it names. */
export interface ToolLoopCallContext {
  readonly signal: AbortSignal
  readonly callId: string
  readonly correlationId: string
}

/** One inference turn over the running conversation + the tool specs → the model's text, any
 *  tool calls, and token usage. The seam every brain satisfies. */
export type ToolLoopChat = (
  messages: ReadonlyArray<ToolLoopMessageRecord>,
  tools: ReadonlyArray<ToolSpec>,
  context?: ToolLoopCallContext,
) => Promise<{
  content?: string | null
  toolCalls: ToolLoopToolCall[]
  usage?: { input: number; output: number; reasoning?: number }
  /** Caller-measured resource totals for this turn; omission makes enforced dimensions unknown. */
  resources?: Spend['resources']
  /** Dollar value reported for the turn. It is not billed spend unless provenance says so. */
  costUsd?: number
  costProvenance?: 'provider-receipt' | 'billing-receipt' | 'catalog-estimate'
  /** The turn ran but its usage was not reported when the transport EXPECTED one (the streamed
   *  router transport asks for usage and this says it never arrived). A metering caller records an
   *  unknown turn on it; `runBrainLoop` itself ignores it. */
  usageUnknown?: true
  /** Provider-observed model identity. Profile-bound callers validate it before accepting output. */
  model?: string
  /** Provider-reported prompt-cache evidence; missing fields remain missing. */
  promptCache?: Readonly<Record<string, number | string>>
  /** Physical HTTP/injected-transport attempts spent by this one logical call. */
  transportAttempts?: number
}>

/** Optional per-loop concerns the metered/steerable call sites attach. The loop is one copy;
 *  the budget/deadline bound, the inbox flush, and the metering hook in HERE — not as forks. */
interface ToolLoopHooks {
  /** Run before each inference turn (e.g. flush queued steers into `messages`). */
  beforeTurn?(turn: number, messages: ToolLoopMessageRecord[]): void | Promise<void>
  /** Stop predicate, rechecked after awaited preparation before spending on inference. */
  stopBefore?(turn: number): boolean
  /** Each turn's usage, for metering into a conserved budget pool. */
  onUsage?(usage: { input: number; output: number }): void
  /** Called when a turn ends without a tool call. Return the input of the next turn to keep the
   *  conversation going (a manager woken with what its workers did), or undefined to finish. */
  afterFinal?(turn: number): Promise<string | undefined>
}

/** Self-compaction — bound the loop's OWN context window the way a fresh-respawn (dumb-Ralph) loop
 *  does, but in place. A stateless chat API re-sends the WHOLE running conversation every turn, so an
 *  agent that accumulates dozens of turns of tool results re-bills its entire transcript on every
 *  inference — the context-overflow-one-level-up that the conserved budget pool cannot fix. With
 *  compaction set, once the conversation exceeds `thresholdTokens` the accumulated middle (every prior
 *  assistant turn + tool result) is distilled into ONE compact progress note and the conversation is
 *  reset to `[...head, digest]`: the preserved head (system + the original task) survives, the stale
 *  turn-by-turn history does not. The model keeps deciding; it stops re-billing the whole transcript.
 *  Fires at a CLEAN turn boundary (after a turn's tool results are folded in, before the next
 *  inference) so it never orphans an assistant `tool_calls` from its `tool` replies. */
export interface ToolLoopCompaction {
  /** Compact once the estimated token count of the conversation exceeds this. */
  readonly thresholdTokens: number
  /** Distill the conversation into a compact progress note that REPLACES the middle. Receives the
   *  full conversation (so it can summarize everything done so far); returns the digest string. */
  readonly distill: (messages: ReadonlyArray<ToolLoopMessageRecord>) => Promise<string> | string
  /** Leading messages preserved verbatim (system + the original task). Default 2. */
  readonly preserveHead?: number
  /** Token estimator over the conversation. Default ≈ chars/4 (incl. tool-call arguments). */
  readonly estimateTokens?: (messages: ReadonlyArray<ToolLoopMessageRecord>) => number
  /** Notified each time a compaction fires — for observability/metering. */
  readonly onCompact?: (info: { turn: number; beforeTokens: number; afterTokens: number }) => void
}

/** Public supervisor-facing compaction config: same knobs as the primitive, but `distill` is optional
 *  because the supervisor has a default digest that combines a brain note with live worker state. */
export type ToolLoopCompactionOptions = Omit<ToolLoopCompaction, 'distill'> & {
  readonly distill?: ToolLoopCompaction['distill']
}

/** A brain's records are the loop's messages, typed loosely for transports that add fields. */
const asLoopMessages = (messages: ReadonlyArray<ToolLoopMessageRecord>) =>
  messages as unknown as ToolLoopMessage[]

/** Distill the conversation's accumulated middle into one note and splice it in, IF the estimated
 *  size exceeds the threshold. Returns true when a compaction fired. The preserved head keeps the
 *  system + task verbatim; everything after collapses to a single `user` progress note, so no
 *  assistant `tool_calls` is left without its `tool` replies. */
async function maybeCompact(
  messages: ToolLoopMessageRecord[],
  c: ToolLoopCompaction,
  turn: number,
): Promise<boolean> {
  // A negative `preserveHead` would make `splice(head, …)` index from the END and silently preserve
  // the wrong messages; an invalid value falls back to the default (keep system + task) rather than
  // zero (which would splice the system message away). A too-large value is already safe — the length
  // guard below makes it a no-op. (Callers never pass `preserveHead`; this guards the exported primitive.)
  const head = c.preserveHead !== undefined && c.preserveHead > 0 ? c.preserveHead : 2
  // Nothing meaningful to collapse yet (only head + at most one trailing message).
  if (messages.length <= head + 1) return false
  const estimate = c.estimateTokens ?? ((all) => estimateTokens(asLoopMessages(all)))
  const before = estimate(messages)
  if (before <= c.thresholdTokens) return false
  const digest = await c.distill([...messages])
  // A refused turn can leave its note before the task, so the head is counted without notes.
  const preserved = asLoopMessages(messages)
    .filter((message) => !isNote(message))
    .slice(0, head)
  messages.splice(0, messages.length, ...preserved, historyNote(digest))
  c.onCompact?.({ turn, beforeTokens: before, afterTokens: estimate(messages) })
  return true
}

interface RouterToolLoopResult {
  /** Present only in code mode; retain through the caller's existing run/session store. */
  codeModeStore?: CodeModeStore
  /** Exact model-visible presentation, distinct from the underlying capability grant. */
  modelToolNames?: ReadonlyArray<string>
  /** The model's final assistant text (where it stopped calling tools, or the budget turn). */
  final: string
  /** Inference turns spent (≤ maxTurns) — the equal-compute unit. */
  turns: number
  toolCalls: number
  /** The behavior trace: each call + its result, in order — what a trace-analyst steerer reads. */
  toolTrace: Array<{ name: string; args: string; result: string }>
  usage: { input: number; output: number }
  /** False when any completed inference turn omitted token usage. */
  tokensKnown?: false
  /** The full conversation after the loop — lets a caller CARRY the messages into the next shot. */
  messages: ToolLoopMessageRecord[]
}

export async function runBrainLoop(opts: {
  chat: ToolLoopChat
  tools: ReadonlyArray<ToolSpec>
  execute: (
    name: string,
    args: Record<string, unknown>,
    context: CodeModeToolContext,
  ) => Promise<unknown>
  /** Execute programs over these same granted tools, not a second agent loop. */
  codeMode?: true | CodeModeToolsOptions
  signal?: AbortSignal
  /** Seed the conversation (a fresh `[system,user]` or a depth continuation). The array is copied. */
  initialMessages: ReadonlyArray<ToolLoopMessageRecord>
  maxTurns?: number
  hooks?: ToolLoopHooks
  /** Bound the loop's own context window in place (the chapter-close a dumb-Ralph respawn gets for
   *  free). Off by default — when unset the conversation accumulates exactly as before. */
  compaction?: ToolLoopCompaction
}): Promise<RouterToolLoopResult> {
  // Zero removes only the turn-count cap; abort, time and resource budgets still apply.
  const maxTurns = opts.maxTurns ?? 4
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 0) {
    throw new ValidationError(
      'runBrainLoop: maxTurns must be a nonnegative safe integer (0 means unbounded)',
    )
  }
  const messages: ToolLoopMessageRecord[] = [...opts.initialMessages]
  let toolCalls = 0
  let lastText = ''
  const usage = { input: 0, output: 0 }
  let tokensKnown = true
  let completedTurns = 0
  const toolTrace: Array<{ name: string; args: string; result: string }> = []

  const signal = opts.signal ?? new AbortController().signal
  const codeMode = opts.codeMode
    ? createCodeModeTools(
        opts.tools.map(({ function: tool }) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters as Record<string, unknown>,
          outputSchema: tool.outputSchema,
          execute: async (raw, context) => {
            signal.throwIfAborted()
            // The loop top already admitted turn `completedTurns`; the predicate that can
            // revoke a RUNNING program is the one for the next turn (a budget that stops
            // turn N+1), so ask about `completedTurns + 1`, never the already-admitted turn.
            if (opts.hooks?.stopBefore?.(completedTurns + 1))
              throw new Error('code mode: Runtime execution has stopped')
            const args = codeModeArguments(raw)
            let result: unknown
            try {
              result = await opts.execute(tool.name, args, context)
            } catch (error) {
              // A failed nested call is still behavior evidence — the handler may have
              // performed an external effect before throwing — so record the attempt with
              // its error, then rethrow: the program decides whether to catch it.
              if (context.callId !== context.parentCallId) {
                toolTrace.push({
                  name: tool.name,
                  args: JSON.stringify(args),
                  result: `error: ${error instanceof Error ? error.message : String(error)}`,
                })
              }
              throw error
            }
            // Direct calls (callId === parentCallId) are recorded by the outer loop after
            // the dispatch returns; record only nested program calls here, mirroring the
            // supervise executor — else every direct call lands in toolTrace twice.
            if (context.callId !== context.parentCallId) {
              toolTrace.push({
                name: tool.name,
                args: JSON.stringify(args),
                result: toolResultText(result),
              })
            }
            return result
          },
        })),
        opts.codeMode === true ? {} : opts.codeMode,
      )
    : undefined
  const modelTools: ReadonlyArray<ToolSpec> = codeMode
    ? codeMode.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      }))
    : opts.tools
  const codeByName = new Map(codeMode?.tools.map((tool) => [tool.name, tool]) ?? [])
  const retainedCodeMode = () =>
    codeMode
      ? {
          codeModeStore: codeMode.snapshotStore(),
          modelToolNames: modelTools.map((tool) => tool.function.name),
        }
      : {}

  let reply: Awaited<ReturnType<ToolLoopChat>> | undefined
  const stopped = (turn: number) => signal.aborted || opts.hooks?.stopBefore?.(turn) === true
  // Images a code-mode program emitted follow all of that turn's tool results.
  const images: Array<{ type: 'image_url'; image_url: { url: string } }> = []
  const flushImages = () => {
    if (images.length === 0) return
    const parts = [{ type: 'text', text: 'Images emitted by codemode:' }, ...images.splice(0)]
    messages.push({ role: 'user', content: parts })
  }

  const dispatch = async (tc: ToolLoopToolCall): Promise<string> => {
    let args: Record<string, unknown>
    try {
      args = JSON.parse(tc.arguments) as Record<string, unknown>
    } catch {
      // Malformed args from the model are a real outcome, not an infra fault: feed the error
      // back so it can correct, rather than throwing the whole loop.
      return `error: arguments were not valid JSON: ${tc.arguments.slice(0, 200)}`
    }
    signal.throwIfAborted()
    const context = { signal, callId: tc.id, parentCallId: tc.id }
    let out: string
    if (codeMode) {
      try {
        // A hallucinated or renamed tool is the model's to correct too, never a failed loop.
        const tool = codeByName.get(tc.name)
        if (!tool) throw new Error(`code mode: ${tc.name} is not in the model-visible tool set`)
        const result = await tool.execute(args, context)
        const projected = tc.name === 'codemode' ? codeModeModelOutput(result) : undefined
        if (projected) images.push(...projected.images)
        out = projected?.text ?? toolResultText(result)
      } catch (error) {
        out = `error: ${error instanceof Error ? error.message : String(error)}`
      }
    } else out = toolResultText(await opts.execute(tc.name, args, context))
    toolTrace.push({ name: tc.name, args: tc.arguments, result: out })
    return out
  }

  const steps = toolLoop<{ call: BrainCall }>({
    messages: asLoopMessages(messages),
    maxToolTurns: Number.POSITIVE_INFINITY,
    async *streamTurn() {
      // The live array, not the loop's copy: a manager's transcript recorder keeps it, and reads
      // the last tool turn from it when the run stops before another model call.
      reply = await opts.chat(messages, modelTools)
      completedTurns += 1
      if (reply.usage) {
        usage.input += reply.usage.input
        usage.output += reply.usage.output
        opts.hooks?.onUsage?.(reply.usage)
      } else tokensKnown = false
      if (reply.content) lastText = reply.content
      toolCalls += reply.toolCalls.length
      for (const made of reply.toolCalls) {
        yield { call: { toolCallId: made.id, toolName: made.name, args: {}, made } }
      }
    },
    extractText: () => '',
    extractToolCall: (event) => event.call,
    isExecutableTool: () => true,
    executeToolCall: async (call) => ({
      ok: true,
      result: await dispatch((call as BrainCall).made),
    }),
    renderResult: (_label, outcome) => (outcome.ok ? String(outcome.result) : outcome.message),
    brain: {
      stopped,
      async prepareTurn(turn) {
        flushImages()
        if ((maxTurns !== 0 && turn > maxTurns) || stopped(turn)) return false
        await opts.hooks?.beforeTurn?.(turn, messages)
        // Preparation may run a classifier or await a steer while authority changes.
        if (stopped(turn)) return false
        // Shorten before the turn that would otherwise re-bill the whole transcript, at a clean
        // boundary: the prior turn's tool replies are already folded in.
        if (!opts.compaction) return true
        await maybeCompact(messages, opts.compaction, turn)
        return !stopped(turn)
      },
      async afterFinal(turn) {
        // The stopping reply is part of the conversation: a caller that continues from `messages`
        // or reads a solution out of it needs the answer there.
        if (reply?.content) messages.push({ role: 'assistant', content: reply.content })
        // Only when another turn may follow: a wait whose wake no turn could read is wasted.
        return maxTurns === 0 || turn < maxTurns ? opts.hooks?.afterFinal?.(turn) : undefined
      },
      assistantMessage: () => ({
        role: 'assistant',
        content: reply?.content ?? '',
        tool_calls: reply?.toolCalls.map((tc) => ({
          ...tc.providerFields,
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.arguments },
        })),
      }),
    },
  })
  while (!(await steps.next()).done);
  return {
    final: lastText,
    turns: completedTurns,
    toolCalls,
    toolTrace,
    usage,
    ...(tokensKnown ? {} : { tokensKnown: false }),
    messages,
    ...retainedCodeMode(),
  }
}

/** A loop call that keeps the model's own call, raw arguments included. */
interface BrainCall extends ToolLoopCall {
  made: ToolLoopToolCall
}
