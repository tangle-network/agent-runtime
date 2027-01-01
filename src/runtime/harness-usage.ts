/**
 * Harness-native token usage, read through the one decoder every harness consumer shares:
 * `decodeUsage` and `USAGE_ROWS` in `@tangle-network/harness-sessions`. This module names which
 * usage row each harness's Sandbox events are read with and turns a decoded report into the
 * runtime's field names; it holds no wire shape of its own.
 *
 * A sandbox backend that reports usage under a canonical event (`llm_call`, `cost.usage`,
 * `usage`, or a terminal `usage` / `tokenUsage` record) is read by `extractLlmCallEvent`
 * (`sandbox-events.ts`). A harness that reports usage ONLY inside its own event is read here.
 *
 * A worker whose usage no reader decodes settles with `tokensKnown: false` and pays nothing into
 * the conserved budget pool, so equal-compute accounting cannot see it. That is why a decode
 * failure here is a typed error rather than a skip: a usage receipt the runtime cannot read must
 * not settle as a turn that spent nothing. The live-stream paths turn the typed error into a
 * settled failure that carries the message; the post-hoc readers degrade to `tokensKnown: false`.
 */

import type { HarnessType } from '@tangle-network/agent-interface'
import {
  type HarnessUsage as DecodedUsage,
  decodeUsage,
  USAGE_ROWS,
  UsageDecodeError,
  type UsageRow,
  usageState,
} from '@tangle-network/harness-sessions'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { ValidationError } from '../errors'
import { recordValue as plainRecord } from '../record-value'

/**
 * Codex's `turn.completed` usage record, validated.
 *
 * Four counters are required, which is the set every observed codex build reports.
 * `cacheWriteInputTokens` is optional: the codex CLI reports it and a provider-normalized capture
 * omits it, and an absent counter must stay absent rather than become a zero that claims the
 * provider measured no cache write.
 */
interface CodexUsageRecord {
  /** Total prompt tokens for the turn, the cached ones included. */
  readonly inputTokens: number
  /** The part of `inputTokens` the provider served from its prompt cache. */
  readonly cachedInputTokens: number
  /** Total completion tokens for the turn, the reasoning ones included. */
  readonly outputTokens: number
  /** The part of `outputTokens` the model spent on reasoning. */
  readonly reasoningOutputTokens: number
  /** The part of `inputTokens` the provider wrote into its prompt cache. */
  readonly cacheWriteInputTokens?: number
}

/**
 * One harness's own token-usage report for one turn, in the runtime's field names.
 *
 * `input` is the provider's TOTAL prompt count and `output` is its TOTAL completion count.
 * The other three counters CLASSIFY a part of one of those totals; none of them adds to it.
 * `cachedInput` and `cacheWriteInput` classify `input`, which is the convention
 * `promptCacheTokenClasses` (`util.ts`) folds: `freshInput = input - cacheRead - cacheWrite`.
 * `reasoningOutput` classifies `output`.
 *
 * A counter the harness does not report stays absent, because a zero would claim the harness
 * measured none.
 */
export interface HarnessUsage {
  /** The harness family whose adapter produced this report. */
  readonly harness: HarnessType
  /** Total prompt tokens the provider charged for the turn, the cached ones included. */
  readonly input: number
  /** Total completion tokens the provider charged for the turn, the reasoning ones included. */
  readonly output: number
  /** The part of `input` the provider served from its prompt cache. */
  readonly cachedInput?: number
  /** The part of `input` the provider wrote into its prompt cache. */
  readonly cacheWriteInput?: number
  /** The part of `output` the model spent on reasoning. Never added to `output`. */
  readonly reasoningOutput?: number
}

/** Names the wire record every codex decode error is reported against. */
const codexUsageContext = 'codex turn.completed'
const claudeUsageContext = 'claude assistant.usage'

/** The usage row each harness's Sandbox events carry; one Map get per event. Both rows are
 *  per-call with no dedup key, so a shared state is never written. */
const harnessUsageRows = new Map<HarnessType, { row: UsageRow; label: string }>([
  ['codex', { row: USAGE_ROWS['codex-exec-jsonl'], label: codexUsageContext }],
  ['claude-code', { row: USAGE_ROWS['claude-usage-delta'], label: claudeUsageContext }],
])
const stateless = usageState()

/** Decode one record with one row, in the runtime's error vocabulary. */
function decodeWith(row: UsageRow, record: unknown, label: string): DecodedUsage | null {
  try {
    return decodeUsage(row, record, stateless).usage
  } catch (error) {
    if (error instanceof UsageDecodeError) throw new ValidationError(`${label}: ${error.detail}`)
    throw error
  }
}

function required(value: number | null, field: string, label: string): number {
  if (value === null) {
    throw new ValidationError(
      `${label}: usage.${field} must be a non-negative safe integer, received undefined`,
    )
  }
  return value
}

/**
 * Read and validate one codex `turn.completed` usage record.
 *
 * Every counter must be a non-negative safe integer, and the two cross-field invariants
 * `cached_input_tokens <= input_tokens` and `reasoning_output_tokens <= output_tokens` hold
 * (`decodeUsage` enforces both). `label` names the surface the record came from.
 * Throws `ValidationError` on any violation.
 */
export function parseCodexUsageRecord(usage: unknown, label: string): CodexUsageRecord {
  const decoded = decodeWith(
    USAGE_ROWS['codex-exec-jsonl'],
    { type: 'turn.completed', usage },
    label,
  )
  if (decoded === null) {
    throw new ValidationError(`${label}: usage must be an object, received undefined`)
  }
  const inputTokens = required(decoded.input, 'input_tokens', label)
  const cachedInputTokens = required(decoded.cacheRead, 'cached_input_tokens', label)
  const outputTokens = required(decoded.output, 'output_tokens', label)
  const reasoningOutputTokens = required(decoded.reasoning, 'reasoning_output_tokens', label)
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    ...(decoded.cacheWrite === null ? {} : { cacheWriteInputTokens: decoded.cacheWrite }),
  }
}

/** One of the harness's own frames, by its type, on a live or replayed Sandbox stream. */
function harnessFrame(event: SandboxEvent, type: string) {
  if (String(event.type ?? '') !== 'raw') return undefined
  const envelope = plainRecord(event.data)
  const data =
    envelope?.type === 'raw' && plainRecord(envelope.event) !== undefined
      ? plainRecord(envelope.event)
      : envelope
  return data?.type === type ? data : undefined
}

/** The native Claude assistant response frame. */
export function claudeAssistantUsageFrame(event: SandboxEvent) {
  return harnessFrame(event, 'assistant.usage')
}

/** Codex's own usage frame, sent after each model request. Its `usage` is the turn's total so far and
 *  its `last` is that request's part. */
export function codexTurnUsageFrame(event: SandboxEvent) {
  return harnessFrame(event, 'thread/tokenUsage/updated')
}

/** Every model a turn called, its helpers' included, as Sandbox's `models_called` frame names
 *  them. A turn that a flagged request moved to another model names both. */
export function modelsCalled(event: SandboxEvent): string[] {
  const models = plainRecord(harnessFrame(event, 'models_called')?.data)?.models
  return Array.isArray(models)
    ? models.filter((model) => typeof model === 'string' && model.trim().length > 0)
    : []
}

/** A decoded report in the runtime's names. Input and output are required: a report missing
 *  either is unreadable, never a zero. */
function toHarnessUsage(harness: HarnessType, usage: DecodedUsage, label: string): HarnessUsage {
  const input = required(usage.input, 'input_tokens', label)
  const output = required(usage.output, 'output_tokens', label)
  return {
    harness,
    input,
    output,
    ...(usage.cacheRead === null ? {} : { cachedInput: usage.cacheRead }),
    ...(usage.cacheWrite === null ? {} : { cacheWriteInput: usage.cacheWrite }),
    ...(usage.reasoning === null ? {} : { reasoningOutput: usage.reasoning }),
  }
}

/**
 * Decode a sandbox event with one harness's usage row, or `undefined` when the event carries no
 * harness-native usage.
 *
 * A NAMED harness reads with that harness's row only, and a named harness with no row reports
 * nothing. It never falls through to another harness's row: a different harness's
 * `turn.completed` decoded as codex would answer about the wrong harness. The composite over
 * every registered row runs only when the caller cannot name the harness.
 *
 * Throws `ValidationError` when a row recognizes the event as its harness's usage carrier and
 * cannot read the numbers.
 */
export function decodeHarnessUsage(
  event: SandboxEvent,
  harness?: HarnessType,
): HarnessUsage | undefined {
  if (!event || typeof event !== 'object') return undefined
  if (harness !== undefined) {
    const entry = harnessUsageRows.get(harness)
    if (entry === undefined) return undefined
    const usage = decodeWith(entry.row, event, entry.label)
    return usage === null ? undefined : toHarnessUsage(harness, usage, entry.label)
  }
  for (const [name, entry] of harnessUsageRows) {
    const usage = decodeWith(entry.row, event, entry.label)
    if (usage !== null) return toHarnessUsage(name, usage, entry.label)
  }
  return undefined
}
