import {
  type AgentExactRunControlRef,
  type AgentOutputSchema,
  agentStructuredOutputReceiptSchema,
  canonicalCandidateDigest,
  type TokenUsage,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironmentEvent,
  AgentTurnFailure,
} from '@tangle-network/agent-interface/environment-provider'
import {
  collectAgentFinalMessageText,
  collectAgentResponseText,
  isToolBearingEvent,
  type SandboxEvent,
} from '@tangle-network/sandbox'
import { type AgentRunOutcome, createAgentRunOutcomeTracker } from '@tangle-network/sandbox/runtime'
import { createHeldListWriter } from '../../durable/stored-list'
import { recordValue } from '../../record-value'
import { isSandboxTerminalEvent, sandboxTerminalUsageField } from '../sandbox-events'
import { ANSWER_INCOMPLETE } from '../sandbox-outcome'
import { turnFailureOf, turnRemediationOf } from '../supervise/executor-outcome'
import type { ExecutorResult, ResultBlobStore } from '../supervise/types'
import type { ProviderLeafOut } from './provider-executor-admission'

export function sandboxEventFromEnvironmentEvent(event: AgentEnvironmentEvent): SandboxEvent {
  const normalized = event.normalized
  const type = normalized?.type ?? event.type
  const baseData = normalized ? sandboxDataFromNormalizedEvent(event.data, normalized) : event.data
  const usage = event.usage ? tokenUsageData(event.usage) : undefined
  if (usage && (isSandboxTerminalEvent(type) || type === 'error')) {
    // A normalized usage object must not discard the producer's missing-evidence mark.
    if (
      [event.data, baseData].some((data) =>
        [data.tokenUsage, data.usage].some((row) => recordValue(row)?.tokensKnown !== undefined),
      )
    )
      usage.tokensKnown = false
  }
  const data = (() => {
    if (!usage) return baseData
    if (isUsageType(type))
      return {
        ...baseData,
        tokensIn: event.usage?.inputTokens,
        tokensOut: event.usage?.outputTokens,
        ...(event.usage?.cost !== undefined ? { costUsd: event.usage.cost } : {}),
        ...usage,
      }
    if (isNestedUsageType(type)) return { ...baseData, usage }
    if (type === 'done') {
      return {
        ...baseData,
        tokenUsage: usage,
        ...(usage.totalCostUsd !== undefined ? { totalCostUsd: usage.totalCostUsd } : {}),
      }
    }
    return baseData
  })()
  // A provider adapter's numeric usage cost is not a billing receipt unless the source marked
  // it as one. Preserve explicit Router/provider provenance and mark bare numbers uncaptured.
  const costProvenance = data.costProvenance ?? data.cost_provenance
  const nestedUsage = data.usage ?? data.tokenUsage
  const nestedCost =
    nestedUsage && typeof nestedUsage === 'object'
      ? ((nestedUsage as Record<string, unknown>).cost ??
        (nestedUsage as Record<string, unknown>).costUsd ??
        (nestedUsage as Record<string, unknown>).totalCostUsd)
      : undefined
  const untrustedProviderCost =
    (event.usage?.cost !== undefined ||
      data.costUsd !== undefined ||
      data.totalCostUsd !== undefined ||
      nestedCost !== undefined) &&
    costProvenance === undefined
  const normalizedData = untrustedProviderCost ? { ...data, costProvenance: 'uncaptured' } : data
  return {
    type,
    data: 'usageMode' in event ? { ...normalizedData, usageMode: event.usageMode } : normalizedData,
    ...(event.id ? { id: event.id } : {}),
  }
}

function providerFailureEvent(
  event: AgentEnvironmentEvent,
  sandboxEvent: SandboxEvent,
): SandboxEvent | undefined {
  if (event.type === 'error') {
    const errorCode = failureCode(sandboxEvent.data)
    return {
      type: 'error',
      data: { ...sandboxEvent.data, ...(errorCode ? { code: errorCode } : {}) },
    }
  }

  const normalized = event.normalized
  const failedStatus =
    (event.type === 'status' && event.data.status === 'failed') ||
    (normalized?.type === 'status' && normalized.status === 'failed')
  const terminalFrame = sandboxEvent.type === 'done' || sandboxEvent.type === 'result'
  const outcome = recordValue(sandboxEvent.data.outcome)
  const result = recordValue(sandboxEvent.data.result)
  const failedTerminal =
    terminalFrame &&
    (sandboxEvent.data.success === false ||
      sandboxEvent.data.status === 'failed' ||
      outcome?.type === 'failed' ||
      outcome?.status === 'failed' ||
      result?.status === 'failed')
  if (!failedStatus && !failedTerminal) return undefined

  const detail =
    failureDetail(sandboxEvent.data) ??
    failureDetail(outcome) ??
    failureDetail(result) ??
    (normalized?.type === 'status' ? normalized.detail : undefined)
  const errorCode = failureCode(sandboxEvent.data) ?? failureCode(outcome) ?? failureCode(result)
  const statusCode =
    failureStatusCode(sandboxEvent.data) ?? failureStatusCode(outcome) ?? failureStatusCode(result)
  const failure =
    turnFailureOf(sandboxEvent.data) ?? turnFailureOf(outcome) ?? turnFailureOf(result)
  const resetAt =
    providerResetAt(sandboxEvent.data) ?? providerResetAt(outcome) ?? providerResetAt(result)
  const remediation =
    turnRemediationOf(sandboxEvent.data) ?? turnRemediationOf(outcome) ?? turnRemediationOf(result)
  return {
    type: 'result',
    data: {
      status: 'failed',
      ...(detail ? { error: detail } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(statusCode === undefined ? {} : { statusCode }),
      ...(failure === undefined ? {} : { failure }),
      ...(resetAt === undefined ? {} : { resetAt }),
      ...(remediation === undefined ? {} : { remediation }),
    },
  }
}

/** The statuses the sandbox outcome tracker itself reads as success, so a frame that would settle
 *  `success: true` there is the same frame that supersedes a transient error here. */
const TERMINAL_SUCCESS_STATUSES = new Set(['completed', 'done', 'ok', 'success'])

/**
 * Whether a frame says, explicitly, that the run succeeded: a raw or normalized
 * `status: completed` (the same form `isTerminalEnvironmentEvent` reads as terminal), or a
 * terminal `done`/`result` with `success: true` or a success status on the frame, its outcome,
 * or its nested result. An empty `done` says nothing and supersedes nothing — the stream that
 * ends `status: failed` then `done: {}` stays failed.
 */
function providerTerminalSuccess(
  event: AgentEnvironmentEvent,
  sandboxEvent: SandboxEvent,
): boolean {
  if (event.type === 'status' && event.data.status === 'completed') return true
  if (event.normalized?.type === 'status' && event.normalized.status === 'completed') return true
  if (sandboxEvent.type !== 'done' && sandboxEvent.type !== 'result') return false
  const data = sandboxEvent.data
  if (data.success === true) return true
  if (data.success === false) return false
  const outcome = recordValue(data.outcome)
  const result = recordValue(data.result)
  return [data.status, outcome?.type, outcome?.status, result?.status].some(
    (status) => typeof status === 'string' && TERMINAL_SUCCESS_STATUSES.has(status),
  )
}

/** Terminal success forgives recovered error frames; explicit failed verdicts retain their evidence. */
export function createProviderFailureLedger(): {
  observe(event: AgentEnvironmentEvent, sandboxEvent: SandboxEvent): void
  /** The run finished and the end of its answer, with its use, did not arrive. */
  answerCut(): boolean
  /** The provider reported that the run finished its work. */
  succeeded(): boolean
  finish():
    | (AgentRunOutcome & {
        failure?: AgentTurnFailure
        remediation?: ReturnType<typeof turnRemediationOf>
      })
    | undefined
} {
  const failures: SandboxEvent[] = []
  let verdicts = 0
  let succeeded = false
  let cut = false
  return {
    answerCut: () => cut,
    succeeded: () => succeeded,
    observe(event, sandboxEvent) {
      const { data, type } = sandboxEvent
      const end = type === 'done' || type === 'result'
      if (end && [failureCode(data), turnFailureOf(data)?.code].includes(ANSWER_INCOMPLETE)) {
        // The work is done. Reported as a failure, the turn would run it a second time.
        cut = succeeded = true
        return
      }
      const failureEvent = providerFailureEvent(event, sandboxEvent)
      if (failureEvent) {
        failures.push(failureEvent)
        if (failureEvent.type !== 'error') verdicts += 1
        return
      }
      if (providerTerminalSuccess(event, sandboxEvent)) succeeded = true
    },
    finish() {
      if (failures.length === 0 || (verdicts === 0 && succeeded)) return undefined
      const tracker = createAgentRunOutcomeTracker()
      for (const frame of failures) tracker.observe(frame)
      const outcome = tracker.finish()
      const resetAt =
        providerResetAt({ resetAt: outcome.resetAt }) ??
        failures.map(({ data }) => providerResetAt(data)).find((value) => value !== undefined)
      const failure =
        turnFailureOf(outcome) ??
        failures
          .slice()
          .reverse()
          .map((frame) => turnFailureOf(frame.data))
          .find((value) => value !== undefined)
      // The Sandbox tracker keeps only its own fields; the producer's structured remedy rides here.
      const remediation = failures
        .slice()
        .reverse()
        .map((frame) => turnRemediationOf(frame.data))
        .find((value) => value !== undefined)
      return outcome === undefined
        ? undefined
        : {
            ...outcome,
            failure,
            ...(resetAt === undefined ? {} : { resetAt }),
            ...(remediation === undefined ? {} : { remediation }),
          }
    },
  }
}

function providerResetAt(value: Record<string, unknown> | undefined): string | undefined {
  const resetAt = value?.resetAt
  // Only an absolute time: an unzoned reset is not a deadline. It leaves as ISO 8601, the form
  // executorFailure's schema accepts ('2026-12-05 00:00:00+00:00' parses but fails that schema).
  return typeof resetAt === 'string' &&
    /(?:Z|[+-]\d\d:?\d\d)$/iu.test(resetAt) &&
    Number.isFinite(Date.parse(resetAt))
    ? new Date(resetAt).toISOString()
    : undefined
}

function failureDetail(value: Record<string, unknown> | undefined): string | undefined {
  const error = value?.error
  if (typeof error === 'string') return error
  const nestedError = recordValue(error)
  if (typeof nestedError?.message === 'string') return nestedError.message
  if (typeof value?.message === 'string') return value.message
  return typeof value?.detail === 'string' ? value.detail : undefined
}

/** Preserve the Sandbox outcome's numeric HTTP metadata across the provider adapter. */
/** The executor envelope of a failed turn: the ledger's outcome as Runtime's retry reads it, quota reset included. */
export function failedTurnOutcome(
  outcome: ReturnType<ReturnType<typeof createProviderFailureLedger>['finish']>,
) {
  if (outcome?.status !== 'failed') return undefined
  const statusCode = failureStatusCode(outcome)
  return {
    success: false,
    ...(outcome.failure === undefined ? {} : { failure: outcome.failure }),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
    ...(statusCode === undefined ? {} : { statusCode }),
    ...(outcome.remediation === undefined ? {} : { remediation: outcome.remediation }),
    ...(outcome.resetAt ? { resetAt: outcome.resetAt } : {}),
  }
}

export function failureStatusCode(value: unknown): number | undefined {
  const statusCode = recordValue(value)?.statusCode
  return typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode <= 599
    ? statusCode
    : undefined
}

function failureCode(value: Record<string, unknown> | undefined): string | undefined {
  const error = recordValue(value?.error)
  return (
    stringValue(value?.errorCode) ??
    stringValue(value?.code) ??
    stringValue(error?.errorCode) ??
    stringValue(error?.code)
  )
}

/** A cumulative snapshot includes the native request on its frame. Credit the request first
 * so the ledger can reconcile cache classes, costs and any remaining usage with the snapshot. */
export function sandboxFramesFromEnvironmentEvent(
  event: AgentEnvironmentEvent,
  native = sandboxEventFromEnvironmentEvent(event),
): SandboxEvent[] {
  const usage = usageSandboxEvent(event)
  if (!usage) return [native]
  return native.type === 'raw' && event.usageMode === 'cumulative'
    ? [native, usage]
    : [usage, native]
}

function usageSandboxEvent(event: AgentEnvironmentEvent): SandboxEvent | undefined {
  const type = event.normalized?.type ?? event.type
  if (!event.usage || isUsageType(type) || isNestedUsageType(type) || type === 'done') {
    return undefined
  }
  const usage = tokenUsageData(event.usage)
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.totalCostUsd === undefined
  ) {
    return undefined
  }
  return {
    type: 'usage',
    data: {
      ...event.data,
      ...usage,
      ...('usageMode' in event ? { usageMode: event.usageMode } : {}),
    },
    ...(event.id ? { id: event.id } : {}),
  }
}

function sandboxDataFromNormalizedEvent(
  rawData: Record<string, unknown>,
  normalized: NonNullable<AgentEnvironmentEvent['normalized']>,
): Record<string, unknown> {
  const { type: _type, ...normalizedData } = normalized
  return {
    ...rawData,
    ...normalizedData,
    ...(normalized.type === 'message.part.updated' && normalized.part.type === 'text'
      ? { text: normalized.part.text }
      : {}),
  }
}

function tokenUsageData(usage: TokenUsage): Record<string, number | false> {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...('tokensKnown' in usage && usage.tokensKnown !== undefined
      ? { tokensKnown: false as const }
      : {}),
    ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
    ...(usage.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: usage.cacheReadInputTokens }
      : {}),
    ...(usage.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: usage.cacheCreationInputTokens }
      : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(usage.cost !== undefined ? { totalCostUsd: usage.cost } : {}),
  }
}

/** Cumulative parts that may still be restated. A harness streams a few at once. */
const OPEN_PARTS = 64

/**
 * The archive one provider turn settles on, as `ProviderLeafOut` documents it. A cumulative part
 * keeps the place of its newest frame and no earlier one, so it holds one copy of its text no matter
 * how many frames restate it, and the kept events stay in streamed order. With `openList` the events
 * are in the run's files, and only the newest frames of the parts still open are in memory.
 */
export function createTurnEventArchive(openList?: ResultBlobStore['openList']): {
  append(event: AgentEnvironmentEvent): void
  events(): AgentEnvironmentEvent[]
  readonly superseded: number
} {
  const kept = openList?.<AgentEnvironmentEvent>() ?? createHeldListWriter<AgentEnvironmentEvent>()
  const open = new Map<string, { index: number; text: string; event: AgentEnvironmentEvent }>()
  let superseded = 0
  const close = (key: string) => {
    const part = open.get(key)!
    kept.fill(part.index, part.event)
    open.delete(key)
  }
  return {
    append(event) {
      const update = cumulativePartUpdate(event)
      if (update === undefined) {
        kept.push(event)
        return
      }
      const latest = open.get(update.key)
      if (latest !== undefined && update.text.startsWith(latest.text)) {
        open.delete(update.key)
        superseded += 1
      } else if (latest !== undefined) close(update.key)
      open.set(update.key, { index: kept.reserve(), text: update.text, event })
      if (open.size > OPEN_PARTS) close(open.keys().next().value!)
    },
    events() {
      for (const key of [...open.keys()]) close(key)
      return kept.list() as AgentEnvironmentEvent[]
    },
    get superseded() {
      return superseded
    },
  }
}

/** A text or reasoning part update's identity and whole text, read from the canonical event. */
function cumulativePartUpdate(
  event: AgentEnvironmentEvent,
): { key: string; text: string } | undefined {
  const normalized = event.normalized
  if (normalized?.type !== 'message.part.updated') return undefined
  const part = normalized.part
  if (part.type !== 'text' && part.type !== 'reasoning') return undefined
  if (typeof part.id !== 'string' || part.id.length === 0 || typeof part.text !== 'string') {
    return undefined
  }
  return { key: JSON.stringify([part.type, part.messageID, part.id]), text: part.text }
}

export function resultFromEvents(
  events: AgentEnvironmentEvent[],
  fallbackText: string,
): ProviderLeafOut {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    const text = event ? resultTextFromData(event.data) : undefined
    if (text !== undefined) return { content: text, events }
  }
  return { content: fallbackText, events }
}

/**
 * The JSON value that ends the final message settles it: the whole message, a fence ending it, or,
 * when it has no json fence, a line-start object ending it (the Bridge's rule in cli-bridge
 * src/runs/final-output.ts). Text after the value, including after a json fence, keeps it refused.
 */
function finalJsonValue(text: string | undefined): string {
  if (text === undefined) return ''
  try {
    JSON.parse(text)
    return text
  } catch {}
  const fenced = /```(?:json)?[ \t]*\r?\n((?:(?!```)[\s\S])*)```\s*$/i.exec(text)?.[1]
  if (fenced !== undefined) return fenced
  if (/```json[ \t]*\r?\n[\s\S]*?\r?\n```/i.test(text)) return text
  // A candidate is a whole object, so none parses unless the message ends with `}`; checking that
  // first keeps a long unclosed prefix from costing one full parse per line.
  if (!text.trimEnd().endsWith('}')) return text
  // Last line-start `{` first; index 0 is the whole message, tried above.
  for (let i = text.lastIndexOf('\n{'); i > 0; i = text.lastIndexOf('\n{', i - 1)) {
    const candidate = text.slice(i + 1)
    try {
      JSON.parse(candidate)
      return candidate
    } catch {}
  }
  return text
}

/** Decode only the final assistant message, keeping the stream as evidence. A stream not wholly
 *  read is refused, not left pending: no later read completes an ended turn's stream. */
export function jsonResultFromEvents(
  events: AgentEnvironmentEvent[],
  authored?: 'text' | { schema: AgentOutputSchema; run: AgentExactRunControlRef | undefined },
  toolFree = false,
): Pick<ExecutorResult<unknown>, 'out' | 'outcome'> {
  if (events.some((event) => event.type === 'result' && event.data.eventStreamComplete === false))
    return refusedJson('complete native event observation is required', {
      kind: 'infra',
      code: 'native-observation-incomplete',
    })
  if (authored !== undefined && authored !== 'text') {
    const receipts = events.flatMap(({ normalized, data }) => {
      if (normalized?.type !== 'raw') return []
      const native = recordValue(normalized.event)
      return native?.type === 'structured_output' ? [{ receipt: native.data, data }] : []
    })
    const observed = receipts[0]
    const receipt = agentStructuredOutputReceiptSchema.safeParse(observed?.receipt)
    if (
      receipts.length !== 1 ||
      !authored.run ||
      !observed ||
      observed.data.runId !== authored.run.runId ||
      observed.data.executionId !== authored.run.executionId ||
      observed.data.sessionId !== authored.run.sessionId ||
      !receipt.success ||
      receipt.data.schemaDigest !== canonicalCandidateDigest(authored.schema)
    ) {
      return refusedJson('one native structured result for the exact outputSchema is required')
    }
    return { out: receipt.data.value }
  }
  const projected = events.map(sandboxEventFromEnvironmentEvent)
  if (toolFree && projected.some(isToolBearingEvent)) {
    return refusedJson('the tool-free correction contained tool activity', {
      kind: 'infra',
      code: 'tool-free-turn-violated',
    })
  }
  const text =
    collectAgentFinalMessageText(projected) ??
    (projected.some(isToolBearingEvent) ? undefined : collectAgentResponseText(projected))
  // Only the final message belongs to the caller's protocol. Earlier messages,
  // reasoning and tool results remain in the retained turn evidence.
  if (authored === 'text')
    return text?.trim()
      ? { out: { content: text } }
      : refusedJson('missing final assistant message', {
          kind: 'work',
          code: 'missing-final-text',
        })
  try {
    return {
      out: JSON.parse(finalJsonValue(text), (_key, value) => {
        if (typeof value === 'number' && !Number.isFinite(value))
          throw new SyntaxError('JSON number is not finite')
        return value
      }),
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    // SyntaxError messages can include private assistant text. Only an offset may enter the outcome.
    const position = /\bposition (\d+)\b/u.exec(error.message)?.[1]
    const reason =
      text === undefined ? 'missing final assistant message' : 'invalid final assistant JSON'
    return refusedJson(
      `${reason}${position === undefined ? '' : ` at position ${position}`}; return only a JSON value after tool use`,
      { kind: 'work', code: 'invalid-final-json' },
    )
  }
}

function refusedJson(
  reason: string,
  failure?: AgentTurnFailure,
): Pick<ExecutorResult<unknown>, 'out' | 'outcome'> {
  return {
    out: null,
    outcome: {
      success: false,
      error: `provider JSON output: ${reason}`,
      errorCode: 'RUNTIME_OUTPUT_FORMAT_INVALID',
      ...(failure === undefined ? {} : { failure }),
    },
  }
}

export function textFromEnvironmentEvent(event: AgentEnvironmentEvent): string {
  if (event.normalized?.type === 'message.part.updated') {
    return typeof event.normalized.delta === 'string' ? event.normalized.delta : ''
  }
  const data = event.data
  for (const key of ['delta', 'chunk', 'content', 'text']) {
    if (typeof data[key] === 'string' && !isTerminalEnvironmentEvent(event)) return data[key]
  }
  return ''
}

export function resultTextFromData(data: Record<string, unknown>): string | undefined {
  for (const key of ['finalText', 'text', 'response', 'resultSummary', 'content']) {
    if (typeof data[key] === 'string') return data[key]
  }
  return undefined
}

export function isTerminalEnvironmentEvent(event: AgentEnvironmentEvent): boolean {
  if (isTerminalEventShape(event.type, event.data)) return true
  const normalized = event.normalized
  return (
    normalized?.type === 'status' &&
    (normalized.status === 'completed' || normalized.status === 'failed')
  )
}

function isTerminalEventShape(type: string, data: Record<string, unknown>): boolean {
  if (type === 'error' || isSandboxTerminalEvent(type)) return true
  // A namespaced completion this provider transport may emit under any prefix. Broader than the
  // named sandbox list on purpose: an unknown `<x>.completed` still ends the stream.
  if (type.endsWith('.completed') || type.endsWith('.failed')) return true
  if (type !== 'status') return false
  return data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled'
}

function isUsageType(type: string): boolean {
  return type === 'llm_call' || type === 'usage' || type === 'cost.usage'
}

/** A terminal event whose usage rides `data.usage` — the nested shape this transport unwraps. */
function isNestedUsageType(type: string): boolean {
  return isSandboxTerminalEvent(type) && sandboxTerminalUsageField(type) === 'usage'
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
