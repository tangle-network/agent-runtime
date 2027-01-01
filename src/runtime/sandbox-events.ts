/**
 * Sandbox-event → runtime-event mapping.
 *
 * The sandbox SDK emits a polymorphic `SandboxEvent = { type, data, id? }`
 * whose `type` vocabulary is backend-determined (opencode, etc.) rather than
 * enumerated by the SDK. Two consumers project it:
 *   - the loop kernel's cost ledger (`extractLlmCallEvent`, and
 *     `createSandboxUsageLedger` for a turn's full accounting) — sums usage off
 *     every cost-bearing event, regardless of stream shape;
 *   - the `AgentRuntime.act` streaming contract (`mapSandboxEvent`) — projects
 *     incremental events to the `RuntimeStreamEvent` chat-UX vocabulary.
 *
 * Usage stays here; streaming/executor output lives in `sandbox-executor-output.ts`,
 * and canonical transport-envelope decoding in `sandbox-transport-events.ts`.
 * A harness that reports usage only inside its OWN event is decoded by the
 * per-harness registry in `harness-usage.ts`; this module holds the canonical
 * fold and the once-per-turn precedence rule between the two sources.
 */

import type { HarnessType, TokenUsage } from '@tangle-network/agent-interface'
import {
  type HarnessUsage as DecodedUsage,
  decodeUsage,
  USAGE_ROWS,
  usageState,
} from '@tangle-network/harness-sessions'
import type { SandboxEvent } from '@tangle-network/sandbox'
import { recordValue as plainRecord } from '../record-value'
import type { RuntimeStreamEvent } from '../types'
import { claudeAssistantUsageFrame, decodeHarnessUsage, type HarnessUsage } from './harness-usage'
import { partSnapshotText, partTextKey, sandboxPart } from './sandbox-part-text'
import type { LoopTokenUsage } from './types'
import { addTokenUsage, cloneTokenUsage, promptCacheTokenClasses, zeroTokenUsage } from './util'

/** The canonical usage receipt every accounting path in the kernel reads. */
type LlmCallEvent = RuntimeStreamEvent & { type: 'llm_call' }

/**
 * Forward a sandbox event to an optional observer without letting observer
 * behavior affect the run. The observer receives a defensive copy, synchronous
 * throws are swallowed, and returned promises are deliberately not awaited.
 */
export function notifySandboxEventObserver<Meta>(
  event: SandboxEvent,
  observer: ((event: SandboxEvent, meta: Meta) => void | PromiseLike<void>) | undefined,
  meta: Meta,
): void {
  if (!observer) return
  try {
    const result = observer(cloneEventForObserver(event), meta)
    if (result && typeof result.then === 'function') {
      void result.then(undefined, () => {})
    }
  } catch {
    // Live observation is optional and must never interrupt the event stream.
  }
}

function cloneEventForObserver(event: SandboxEvent): SandboxEvent {
  try {
    return structuredClone(event)
  } catch {
    return copyPlainSpine(event, new WeakMap()) as SandboxEvent
  }
}

function copyPlainSpine(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== 'object') return value
  const existing = seen.get(value)
  if (existing !== undefined) return existing
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    seen.set(value, copy)
    for (const item of value) copy.push(copyPlainSpine(item, seen))
    return copy
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return {}
  const copy: Record<string, unknown> = {}
  seen.set(value, copy)
  for (const [key, child] of Object.entries(value)) {
    copy[key] = copyPlainSpine(child, seen)
  }
  return copy
}

/** The provider/model the platform reports it actually bound to a turn, when it reports one.
 *  `source` is the platform's own account of where that choice came from — `environment` means
 *  the platform chose, not the request. */
export interface SandboxServedBackend {
  readonly provider?: string
  readonly model?: string
  readonly source?: string
}

/**
 * Read the served execution identity off one Sandbox event: the platform reports `effectiveBackend`
 * on `execution.started` and again on the terminal event. Absence stays unknown — a request is
 * not a receipt, so nothing here may be inferred from what was asked for.
 */
export function sandboxEventServedBackend(event: SandboxEvent): SandboxServedBackend | undefined {
  const served = plainRecord(
    plainRecord((event as { data?: unknown } | null)?.data)?.effectiveBackend,
  )
  const named = (['provider', 'model', 'source'] as const).flatMap((key) => {
    const value = firstString(served?.[key])
    return value === undefined ? [] : [[key, value] as const]
  })
  if (!named.some(([key]) => key !== 'source')) return undefined
  return Object.fromEntries(named)
}

/**
 * Read the served models a CLI Bridge provider names on one event, from `provider_models` and
 * `provider_model` only. A chunk's `model` field is never read: Bridge run-event replay and
 * one-shot retained deltas set it to the literal `cli-bridge` (cli-bridge src/routes/runs.ts), so
 * it names the transport, not the served model.
 */
export function sandboxEventProviderModels(event: SandboxEvent): string[] {
  const data = plainRecord((event as { data?: unknown } | null)?.data)
  const listed = Array.isArray(data?.provider_models) ? data.provider_models : []
  const models = [...listed, data?.provider_model].filter(
    (model): model is string => typeof model === 'string' && model.trim().length > 0,
  )
  return [...new Set(models)]
}

/**
 * Fail the execution when the platform reports serving a model other than the exact one asked for.
 * Measured motive (agent-runtime#892): 6 of 6 boxes declaring `zai-coding-plan/glm-5.2` reported
 * `deepseek/deepseek-v4-flash` (`source: "environment"`) while the materialization receipt recorded
 * the declared model as known; only reading the report back detects the substitution.
 * Silent when the platform reports no served model: unobserved stays unobserved.
 */
export function assertSandboxServedModel(
  event: SandboxEvent,
  expected: { readonly provider?: string; readonly model?: string } | undefined,
): void {
  const wanted = expected?.model?.trim()
  const served = wanted ? sandboxEventServedBackend(event) : undefined
  if (!wanted || served?.model === undefined) return
  if (sameModelId(served.model, wanted, [served.provider, expected?.provider])) return
  const attribution = Object.entries({ provider: served.provider, source: served.source }).flatMap(
    ([key, value]) => (value === undefined ? [] : [`${key} ${JSON.stringify(value)}`]),
  )
  const detail = attribution.length > 0 ? ` (${attribution.join(', ')})` : ''
  throw new Error(
    `sandbox served model ${JSON.stringify(served.model)}${detail} instead of the exact profile model ${JSON.stringify(wanted)}`,
  )
}

/**
 * Do two model ids name the same model, allowing for routing prefixes?
 *
 * Either side may spell the model bare (`glm-5.2`), provider-qualified
 * (`zai-coding-plan/glm-5.2`), or route-qualified, and the platform reports the provider in its
 * own field rather than always in the id. So the comparison drops any known provider prefix and
 * then accepts a `/`-boundary suffix match: a longer route to the SAME leaf model is a routing
 * difference, not a substitution.
 *
 * What it deliberately does NOT absorb is a different leaf: `glm-5.2` against `glm-5.3` stays a
 * mismatch, which is the substitution measured directly against the provider API (a request for
 * `glm-5.2` was served `glm-5.3`). A version suffix is the whole difference between two
 * instruments, so nothing here may treat it as noise.
 */
export function sameModelId(
  served: string,
  wanted: string,
  providers: readonly (string | undefined)[],
): boolean {
  const a = stripProviderPrefix(served, providers)
  const b = stripProviderPrefix(wanted, providers)
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

function stripProviderPrefix(id: string, providers: readonly (string | undefined)[]): string {
  let out = id.trim().toLowerCase()
  for (const provider of providers) {
    const prefix = provider?.trim().toLowerCase()
    if (prefix && out.startsWith(`${prefix}/`)) out = out.slice(prefix.length + 1)
  }
  return out
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0)
}

/**
 * The sandbox event types that END a turn.
 *
 * One list, because two consumers ask this question about the same wire event and must agree: the
 * usage credit below, and the terminal-text lift in `sandbox-executor-output.ts`. Written separately they
 * drifted by exactly one member — `message.completed` credited tokens and dollars while its final
 * text was never lifted, so a backend whose terminal frame carries that type produced a run that
 * was billed and recorded no answer.
 */
const sandboxTerminalEventTypes = ['message.completed', 'result', 'final', 'done'] as const

type SandboxTerminalEventType = (typeof sandboxTerminalEventTypes)[number]

const terminalTypes: ReadonlySet<string> = new Set<string>(sandboxTerminalEventTypes)

/** True for an event type that ends a sandbox turn. */
export function isSandboxTerminalEvent(type: string): type is SandboxTerminalEventType {
  return terminalTypes.has(type)
}

/**
 * Which member of a terminal event's `data` carries its usage receipt.
 *
 * The one place the terminal types legitimately differ, stated rather than implied by two lists:
 * sandbox 0.4.0's `done` reports under `tokenUsage` with the cost at the top level, every other
 * terminal type reports under `usage`.
 */
export function sandboxTerminalUsageField(type: SandboxTerminalEventType): 'usage' | 'tokenUsage' {
  return type === 'done' ? 'tokenUsage' : 'usage'
}

/**
 * Extract a `RuntimeStreamEvent`-shaped `llm_call` from a sandbox event when
 * the event carries usage/cost data. Returns `undefined` for non-cost events
 * so the kernel can iterate the full stream without branching.
 *
 * Pure by contract: it never throws on a failed run. The terminal truth
 * boundary is the public Sandbox outcome tracker, applied after the complete
 * stream. Post-hoc readers — {@link sumSandboxUsage}, the
 * analyst trace store, the chat projection — must stay able to read a failed
 * turn's events, which is when reading them matters most.
 *
 * Canonical cost-carrying types observed in the wild:
 *   - `llm_call` — `data: { model, tokensIn, tokensOut, costUsd, ... }`
 *   - `message.completed` / `result` — `data: { usage: { inputTokens,
 *      outputTokens, totalCostUsd? } }`
 *   - `cost.usage` / `usage` — same shape under a dedicated type
 *
 * Numeric coercion is strict: `Number.isFinite` gates every accumulator write
 * so a sentinel `NaN` from a misbehaving backend cannot poison the ledger.
 */
export function extractLlmCallEvent(
  event: SandboxEvent,
  agentRunName: string,
): (RuntimeStreamEvent & { type: 'llm_call' }) | undefined {
  const data = canonicalUsageData(event)
  return data === undefined ? undefined : buildLlmCall(data, agentRunName)
}

function canonicalUsageData(event: SandboxEvent): Record<string, unknown> | undefined {
  if (!event || typeof event !== 'object') return undefined
  const type = String(event.type ?? '')
  const data =
    event.data && typeof event.data === 'object'
      ? (event.data as Record<string, unknown>)
      : ({} as Record<string, unknown>)

  if (type === 'llm_call' || type === 'cost.usage' || type === 'usage') {
    return usageReceiptData(data, plainRecord(data.usage))
  }
  if (type === 'error' || isSandboxTerminalEvent(type)) {
    const field = type === 'error' ? 'tokenUsage' : sandboxTerminalUsageField(type)
    const usage =
      plainRecord(data[field]) ?? plainRecord(data[field === 'usage' ? 'tokenUsage' : 'usage'])
    // A native TokenUsage marker is absent or literal false. Reject malformed
    // nested counters while retaining independent evidence from the envelope.
    if (usage?.tokensKnown !== undefined && usage.tokensKnown !== false)
      return { ...usageReceiptData(data), tokensKnown: false }
    // Completeness and cost provenance describe the receipt from its envelope.
    // Keep that envelope instead of projecting only counters from the nested usage.
    return usageReceiptData(data, usage)
  }
  return undefined
}

/**
 * Per-turn usage accounting over BOTH the canonical events and the harness-native ones.
 *
 * Some harnesses report a turn's tokens only inside their own event (`harness-usage.ts`), and a
 * stream may carry that report AND a canonical usage event for the same turn. Crediting both
 * counts one turn twice, so this ledger holds the precedence rule: a canonical usage event WINS,
 * and a harness-native report is credited only for a turn in which no canonical usage arrived.
 *
 * The harness-native report is held until the turn ends, because it can arrive before the
 * canonical answer is known — codex emits `turn.completed` ahead of the terminal transport
 * events. Call {@link SandboxUsageLedger.observe} for every event of a turn, then
 * {@link SandboxUsageLedger.settleTurn} once at the turn boundary; settling also resets the
 * ledger for the next turn, so one ledger serves a whole multi-turn session.
 *
 * A usage event that arrives while the turn is still running is a running count, not a total:
 * Claude Code opens a response with a few output tokens and reports what it wrote only when that
 * response closes. The turn is counted when its terminal event carries counts, or when the harness
 * reports its own turn receipt; a terminal event without counts says nothing about them. A turn
 * that ends uncounted keeps its last running count as a floor, marked `tokensKnown: false`. Its
 * price is a separate fact: a terminal event that bills the turn prices it, counted or not.
 *
 * The Sandbox sidecar's own running count (`{ usageMode: 'cumulative', tokenUsage }`) is held, not
 * answered: it restates the turn so far, so a stream that published it would count the turn again
 * at its end. It is credited at the turn boundary, and only when nothing better arrived.
 *
 * The ledger never throws on a receipt it cannot read: `observe` returns a receipt with
 * `tokensKnown: false` and `tokensUnknownReason`, so one policy serves every consumer.
 */
export interface SandboxUsageLedger {
  /** Cumulative worker tokens, including cache classifications reported after the prompt total. */
  tokenUsage(): LoopTokenUsage
  /** Read a detached snapshot of the latest settled turn, without settling the active turn.
   *  Absent/incomplete usage stays absent; cost is the reported number, not a billing-completeness
   *  claim or a catalog estimate. A later empty settlement replaces the snapshot with undefined. */
  settledUsage(): TokenUsage | undefined
  /** Account one event. Returns the canonical usage receipt to credit now, if the event is one. */
  observe(
    event: SandboxEvent,
    agentRunName: string,
  ): (RuntimeStreamEvent & { type: 'llm_call' }) | undefined
  /** End the turn. Returns the held harness-native receipt when no canonical usage arrived, or,
   *  for a turn that ended uncounted, what its last running count adds, marked unknown. */
  settleTurn(agentRunName: string): (RuntimeStreamEvent & { type: 'llm_call' }) | undefined
}

interface SandboxDollarLedger extends SandboxUsageLedger {
  /**
   * Whether the dollars of everything observed so far are known. Read this instead of folding the
   * receipts' `usdKnown` flags: a single model call often carries no price, and the turn's own
   * marked total ({@link isTurnReceipt}) then pays for every such call before it.
   */
  usdKnown(): boolean
}

/** A {@link SandboxUsageLedger} for one worker. Pass the worker's harness to decode with that
 *  harness's adapter; omit it to try every registered adapter. */
export function createSandboxUsageLedger(harness?: HarnessType): SandboxDollarLedger {
  let held: HarnessUsage[] = []
  let sawCanonical = false
  const credited: Record<string, number> = {}
  const receipts = new Map<string, string>()
  const settledTokens = zeroTokenUsage()
  let turnTokens = zeroTokenUsage()
  let turnUsageUnknown = false
  let settledUsage: TokenUsage | undefined
  // Whether credited counts are still running, and whether the turn itself reported its total.
  let running = false
  let final = false
  // Whether the turn's own end billed the whole of it, which holds without a token count.
  let priced = false
  let sidecarCount: SandboxEvent | undefined
  // A marked total settles the turn's unpriced calls. A doubted figure stays doubted.
  let receipted = false
  let unpriced = false
  let usdDoubted = false
  const noteDollars = (receipt: LlmCallEvent, turnReceipt = false): void => {
    if (turnReceipt) {
      receipted = true
      unpriced = false
    } else if (receipt.usdKnown === false) {
      if (receipt.costUsd !== undefined) usdDoubted = true
      else if (!receipted || addsUnpricedWork(receipt)) unpriced = true
    }
  }
  const credit = (event: SandboxEvent, call: LlmCallEvent): LlmCallEvent | undefined =>
    creditCanonicalUsage(event, call, credited, receipts, (receipt, mode) => {
      refineCanonicalTokens(turnTokens, call, receipt, mode)
    })
  return {
    settledUsage: () => (settledUsage === undefined ? undefined : { ...settledUsage }),
    tokenUsage() {
      const total = cloneTokenUsage(settledTokens)
      addTokenUsage(total, turnTokens)
      return total
    },
    usdKnown: () => !unpriced && !usdDoubted,
    observe(event, agentRunName) {
      let perResponse = false
      try {
        perResponse = claudeAssistantUsageFrame(event) !== undefined
        event = sandboxRequestUsage(event, harness, credited) ?? event
      } catch (error) {
        turnUsageUnknown = true
        unpriced = true
        turnTokens.tokensKnown = false
        return {
          type: 'llm_call',
          model: agentRunName,
          tokensKnown: false,
          usdKnown: false,
          tokensUnknownReason: error instanceof Error ? error.message : 'invalid native usage',
        }
      }
      const call = extractLlmCallEvent(event, agentRunName)
      if (call) {
        sawCanonical = true
        const receipt = credit(event, call)
        const cumulative = canonicalSandboxUsageMode(event) === 'cumulative'
        // A total that the receipt already covers, restated without the mark, is no new doubt.
        if (
          receipted &&
          cumulative &&
          receipt?.costUsd === 0 &&
          call.costUsd === credited.costUsd &&
          canonicalUsageData(event)?.costKnown !== false
        )
          delete receipt.usdKnown
        if (receipt) noteDollars(receipt, isTurnReceipt(event, receipt))
        const ends = event.type === 'error' || isSandboxTerminalEvent(event.type)
        if (ends && cumulative && receipt?.costUsd !== undefined && receipt.usdKnown !== false)
          priced = true
        if (receipt?.tokensKnown === false) {
          turnTokens.tokensKnown = false
          turnUsageUnknown = true
        } else if (call.tokensIn !== undefined && call.tokensOut !== undefined) {
          // A failure that carries counts reports the turn's total, as its terminal event would.
          if (ends) final = true
          else if (perResponse || cumulative) running = true
        }
        return receipt
      }
      const count = sidecarRunningCount(event)
      if (count) {
        sidecarCount = count
        return undefined
      }
      let usage: HarnessUsage | undefined
      try {
        usage = decodeHarnessUsage(event, harness)
      } catch (err) {
        turnUsageUnknown = true
        unpriced = true
        // A receipt the ledger cannot read is a measurement fact, not an outcome fact. It is
        // answered like any other receipt, marked unknown with the decode message, so every
        // consumer marks the spend unknown through the fold it already applies and none decides
        // on its own whether an unreadable counter fails the turn. Before the ledger owned this,
        // the leaf kernel failed the iteration and, as a ValidationError, the whole batch.
        return {
          type: 'llm_call',
          model: agentRunName,
          tokensKnown: false,
          usdKnown: false,
          tokensUnknownReason: err instanceof Error ? err.message : String(err),
        }
      }
      // Every report of the turn is kept: a stream carrying more than one is more than one
      // charge, and keeping only the last would drop tokens the provider billed.
      if (usage) {
        held.push(usage)
        final = true
      }
      return undefined
    },
    settleTurn(agentRunName) {
      const reports = held
      const canonical = sawCanonical
      held = []
      sawCanonical = false
      const count = final ? undefined : sidecarCount
      const uncounted = count !== undefined || (running && !final && !turnUsageUnknown)
      const billed = priced
      running = false
      final = false
      priced = false
      sidecarCount = undefined
      let receipt: LlmCallEvent | undefined
      if (uncounted) {
        const call = count && extractLlmCallEvent(count, agentRunName)
        const floor = count && call && credit(count, call)
        receipt = {
          ...floor,
          type: 'llm_call',
          model: floor?.model ?? agentRunName,
          tokensKnown: false,
          usdKnown: false,
          tokensUnknownReason: 'the turn ended before its harness reported a final count',
        }
        // The bill is already credited, so this count adds tokens and no dollars. A running cost
        // above the bill contradicts it: the difference stays, and the price is unknown.
        if (billed && !receipt.costUsd) {
          receipt.costUsd = 0
          delete receipt.usdKnown
        }
        turnTokens.tokensKnown = false
        turnUsageUnknown = true
      } else if (!canonical && reports.length > 0) {
        receipt = harnessUsageLlmCall(reports, agentRunName)
        if (receipt) credit({ type: 'llm_call', data: {} }, receipt)
      }
      if (receipt) noteDollars(receipt)
      // The next turn's receipt covers only its own calls.
      receipted = false
      usdDoubted ||= unpriced
      unpriced = false
      // The same credit pass owns totals, presence, replay and mode semantics for this projection.
      settledUsage =
        !turnUsageUnknown && credited.tokensIn !== undefined && credited.tokensOut !== undefined
          ? {
              inputTokens: credited.tokensIn,
              outputTokens: credited.tokensOut,
              ...(credited.totalTokens === undefined ? {} : { totalTokens: credited.totalTokens }),
              ...(credited.reasoningTokens === undefined
                ? {}
                : { reasoningTokens: credited.reasoningTokens }),
              ...(credited['promptCache.readTokens'] === undefined
                ? {}
                : { cacheReadInputTokens: credited['promptCache.readTokens'] }),
              ...(credited['promptCache.writeTokens'] === undefined
                ? {}
                : { cacheCreationInputTokens: credited['promptCache.writeTokens'] }),
              ...(credited.costUsd === undefined ? {} : { cost: credited.costUsd }),
            }
          : undefined
      for (const key of Object.keys(credited)) delete credited[key]
      receipts.clear()
      addTokenUsage(settledTokens, turnTokens)
      turnTokens = zeroTokenUsage()
      turnUsageUnknown = false
      return receipt
    },
  }
}

/** Whether a receipt reports work that carries no price of its own. */
const addsUnpricedWork = (receipt: LlmCallEvent): boolean =>
  (receipt.tokensIn ?? 0) > 0 ||
  (receipt.tokensOut ?? 0) > 0 ||
  receipt.tokensKnown === false ||
  receipt.estimatedCostUsd !== undefined

/**
 * Whether this event bills the whole turn so far, so every earlier call of the turn that carried no
 * price is paid by it. Only a marked cumulative total does: one without a mark is the runner's own
 * figure. `receipt` is what the ledger credited for the event.
 */
export function isTurnReceipt(event: SandboxEvent, receipt: LlmCallEvent): boolean {
  const provenance = canonicalUsageData(event)?.costProvenance
  return (
    canonicalSandboxUsageMode(event) === 'cumulative' &&
    receipt.costUsd !== undefined &&
    receipt.usdKnown !== false &&
    (provenance === 'billing-receipt' || provenance === 'provider-receipt')
  )
}

/** The Sandbox sidecar's running total of one turn, in the shape the canonical decoder reads. */
function sidecarRunningCount(event: SandboxEvent): SandboxEvent | undefined {
  if (event.type !== 'usage' || canonicalSandboxUsageMode(event) !== 'cumulative') return undefined
  const usage = plainRecord(plainRecord(event.data)?.tokenUsage)
  return usage && { ...event, data: { usageMode: 'cumulative', usage } }
}

/** Project the harness's own request updates onto the same ledger as terminal totals. */
function sandboxRequestUsage(
  event: SandboxEvent,
  harness: HarnessType | undefined,
  credited: Readonly<Record<string, number>>,
): SandboxEvent | undefined {
  if (event.type !== 'raw') return undefined
  const envelope = plainRecord(event.data)
  const raw = plainRecord(envelope?.event) ?? envelope
  if (!raw) return undefined
  if (raw.type === 'thread/tokenUsage/updated' && (!harness || harness === 'codex')) {
    const usage = plainRecord(raw.usage)
    const last = plainRecord(raw.last)
    if (!usage || !last) throw new Error('Codex usage has no verified request boundary')
    if (
      (usage.tokensKnown !== undefined && usage.tokensKnown !== false) ||
      (last.tokensKnown !== undefined && last.tokensKnown !== false)
    )
      throw new Error('Codex usage contains an invalid tokensKnown marker')
    if (usage.tokensKnown === false || last.tokensKnown === false)
      throw new Error('Codex provider could not establish the turn or request counters')
    // On a resumed thread, accepting its lifetime total as a single request can stop the
    // wrong turn. The adapter's turn subtotal must advance by exactly its native last row.
    let replay = true
    let matchesLast = true
    const counters: Record<string, number> = {}
    for (const [field, ledgerKey] of [
      ['inputTokens', 'tokensIn'],
      ['outputTokens', 'tokensOut'],
      ['cacheReadInputTokens', 'promptCache.readTokens'],
      ['cacheCreationInputTokens', 'promptCache.writeTokens'],
      ['reasoningTokens', 'reasoningTokens'],
    ] as const) {
      const value = usage[field]
      const increment = last[field]
      if (field === 'reasoningTokens' && (value === undefined || increment === undefined)) continue
      if (
        value === undefined &&
        increment === undefined &&
        field !== 'inputTokens' &&
        field !== 'outputTokens'
      )
        continue
      if (
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < 0 ||
        typeof increment !== 'number' ||
        !Number.isSafeInteger(increment) ||
        increment < 0
      )
        throw new Error(`Codex usage has an invalid ${field}`)
      counters[field] = value
      const delta = value - (credited[ledgerKey] ?? 0)
      replay &&= delta === 0
      matchesLast &&= delta === increment
    }
    if (!replay && !matchesLast) throw new Error('Codex turn usage disagrees with its last request')
    return { ...event, type: 'usage', data: { usageMode: 'cumulative', usage: counters } }
  }
  if (raw.type === 'assistant.usage' && (!harness || harness === 'claude-code')) {
    const decoded = decodeHarnessUsage(event, 'claude-code')
    if (!decoded) return undefined
    return {
      ...event,
      type: 'usage',
      data: {
        ...(typeof raw.model === 'string' && raw.model.trim() && { model: raw.model }),
        usageMode: 'delta',
        usage: {
          inputTokens: decoded.input,
          outputTokens: decoded.output,
          cacheReadInputTokens: decoded.cachedInput,
          cacheCreationInputTokens: decoded.cacheWriteInput,
        },
      },
    }
  }
  if (raw.type !== 'step_finish' || (harness && harness !== 'opencode')) return undefined
  const part = plainRecord(raw.part)
  if (typeof part?.id === 'string') event = { ...event, id: `opencode:step_finish:${part.id}` }
  if (!plainRecord(part?.tokens)) return undefined
  // One step is one call: a fresh state, so the receipt id above stays the only dedup.
  let usage: DecodedUsage | null
  try {
    usage = decodeUsage(USAGE_ROWS['opencode-json'], raw, usageState()).usage
  } catch {
    usage = null
  }
  if (usage === null || usage.input === null || usage.output === null) {
    return { ...event, type: 'usage', data: { usageMode: 'delta', tokensKnown: false } }
  }
  return {
    ...event,
    type: 'usage',
    data: {
      usageMode: 'delta',
      usage: {
        inputTokens: usage.input,
        outputTokens: usage.output,
        ...(usage.reasoning === null ? {} : { reasoningTokens: usage.reasoning }),
        ...(usage.cacheRead === null ? {} : { cacheReadInputTokens: usage.cacheRead }),
        ...(usage.cacheWrite === null ? {} : { cacheCreationInputTokens: usage.cacheWrite }),
      },
    },
  }
}

/** Shared receipt semantics; an undeclared nonterminal observation is not a cumulative total. */
export function canonicalSandboxUsageMode(event: SandboxEvent): 'delta' | 'cumulative' | undefined {
  const declaredMode = plainRecord(event.data)?.usageMode
  return declaredMode === 'delta' || declaredMode === 'cumulative'
    ? declaredMode
    : declaredMode === undefined && event.type === 'llm_call'
      ? 'delta'
      : declaredMode === undefined &&
          (event.type === 'error' || isSandboxTerminalEvent(String(event.type)))
        ? 'cumulative'
        : undefined
}

/** Terminal totals replace already credited usage; only per-call receipts add to it. */
function creditCanonicalUsage(
  event: SandboxEvent,
  call: LlmCallEvent,
  credited: Record<string, number>,
  receipts: Map<string, string>,
  onCredit: (receipt: LlmCallEvent, mode: 'delta' | 'cumulative' | undefined) => void,
): LlmCallEvent | undefined {
  const mode = canonicalSandboxUsageMode(event)
  const result: LlmCallEvent = { ...call }
  // A cost-only receipt says nothing about token completeness. A later complete token total
  // can still establish it; a stream containing only cost receipts stays unknown at its fold.
  const data = plainRecord(event.data) ?? {}
  const usageData = canonicalUsageData(event) ?? {}
  const supplemental = Object.fromEntries(
    ['totalTokens', 'reasoningTokens'].flatMap((key) => {
      const value = usageData[key]
      return value === undefined
        ? []
        : [[key, typeof value === 'number' && Number.isFinite(value) ? value : null]]
    }),
  )
  const explicitTokensUnknown = [
    usageData,
    data,
    plainRecord(data.usage),
    plainRecord(data.tokenUsage),
  ].some((receipt) =>
    ['tokensKnown', 'tokens_known'].some(
      (key) => receipt?.[key] !== undefined && receipt[key] !== true,
    ),
  )
  if (
    call.tokensIn === undefined &&
    call.tokensOut === undefined &&
    !call.tokensUnknownReason &&
    !explicitTokensUnknown
  ) {
    delete result.tokensKnown
  }
  // Tokens and dollars are doubted apart: a count that disagrees says nothing about the bill.
  let tokensReason =
    mode === undefined ? 'usage receipt has no declared delta or cumulative semantics' : undefined
  let usdDoubted = mode === undefined
  const doubt = (key: string, reason: string): void => {
    if (key === 'costUsd' || key === 'estimatedCostUsd') usdDoubted = true
    else tokensReason = reason
  }
  if (event.id) {
    const signature = JSON.stringify({ mode, call, supplemental })
    const previous = receipts.get(event.id)
    if (previous === signature) return undefined
    if (previous !== undefined) {
      return {
        type: 'llm_call',
        model: call.model,
        tokensKnown: false,
        usdKnown: false,
        tokensUnknownReason: `usage receipt ${event.id} changed after it was credited`,
      }
    }
    receipts.set(event.id, signature)
  }
  const credit = (key: string, value: number): number => {
    const previous = credited[key] ?? 0
    if (!Number.isFinite(value) || value < 0) {
      doubt(key, `usage receipt has an invalid ${key}`)
      return 0
    }
    if (mode === 'delta') {
      credited[key] = previous + value
      return value
    }
    if (value < previous) doubt(key, `cumulative usage ${key} is below already credited usage`)
    credited[key] = Math.max(previous, value)
    return Math.max(0, value - previous)
  }
  for (const key of ['tokensIn', 'tokensOut', 'costUsd', 'estimatedCostUsd'] as const) {
    if (call[key] !== undefined) result[key] = credit(key, call[key])
  }
  for (const [key, value] of Object.entries(supplemental)) {
    if (typeof value !== 'number') doubt(key, `usage receipt has an invalid ${key}`)
    else {
      const delta = credit(key, value)
      if (key === 'reasoningTokens') result.reasoningTokens = delta
    }
  }
  if (call.promptCache) {
    result.promptCache = Object.fromEntries(
      Object.entries(call.promptCache).map(([key, value]) => [
        key,
        typeof value === 'number' ? credit(`promptCache.${key}`, value) : value,
      ]),
    )
  }
  if (usdDoubted) result.usdKnown = false
  if (tokensReason !== undefined && (call.tokensIn !== undefined || call.tokensOut !== undefined)) {
    result.tokensKnown = false
    result.tokensUnknownReason = tokensReason
  }
  onCredit(result, mode)
  return result
}

/** Cache partitions belong to the original receipt, not the smaller incremental charge. */
function refineCanonicalTokens(
  tokens: LoopTokenUsage,
  call: LlmCallEvent,
  receipt: LlmCallEvent,
  mode: 'delta' | 'cumulative' | undefined,
): void {
  const input = receipt.tokensIn ?? 0
  const output = receipt.tokensOut ?? 0
  const cache = promptCacheTokenClasses(call.tokensIn, call.promptCache)
  if (mode !== 'cumulative') {
    addTokenUsage(tokens, { input, output, ...cache })
    return
  }
  tokens.input += input
  tokens.output += output
  const full = cache.freshInput !== undefined && call.tokensIn === tokens.input
  if (full && receipt.tokensKnown !== false) {
    tokens.freshInput = cache.freshInput
    tokens.cacheRead = cache.cacheRead
    tokens.cacheWrite = cache.cacheWrite
    delete tokens.cacheBreakdownKnown
    return
  }
  if (cache.cacheRead !== undefined)
    tokens.cacheRead = Math.max(tokens.cacheRead ?? 0, cache.cacheRead)
  if (cache.cacheWrite !== undefined)
    tokens.cacheWrite = Math.max(tokens.cacheWrite ?? 0, cache.cacheWrite)
  if (
    (tokens.freshInput ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0) >
    tokens.input
  ) {
    delete tokens.freshInput
    delete tokens.cacheRead
    delete tokens.cacheWrite
  }
  if (input > 0 || cache.cacheBreakdownKnown === false) tokens.cacheBreakdownKnown = false
}

/**
 * Fold harness-native usage reports into the canonical `llm_call` the accounting paths read.
 *
 * Every counter a `HarnessUsage` carries beside `input` and `output` CLASSIFIES one of those two
 * totals, so none of them is added to the total it describes:
 *
 *   - the prompt-cache counters classify `input` and ride `promptCache`, the convention the
 *     terminal `tokenUsage` branch above already follows and `promptCacheTokenClasses` folds,
 *     where `freshInput = input - cacheRead - cacheWrite`;
 *   - `reasoningOutput` classifies `output`. Codex counts its reasoning tokens INSIDE
 *     `output_tokens` — a turn reporting `output_tokens 1523` with `reasoning_output_tokens 1516`
 *     answered with about seven tokens of text — and `parseCodexUsageRecord` holds that as an
 *     invariant. The canonical `llm_call` carries no reasoning class, so the count is not
 *     forwarded to {@link buildLlmCall}. Canonical output totals already include reasoning.
 *
 * A counter no report carried stays absent, because a zero would claim the provider measured none.
 */
function harnessUsageLlmCall(
  reports: readonly HarnessUsage[],
  agentRunName: string,
): LlmCallEvent | undefined {
  let inputTokens = 0
  let outputTokens = 0
  let readTokens: number | undefined
  let writeTokens: number | undefined
  for (const report of reports) {
    inputTokens += report.input
    outputTokens += report.output
    if (report.cachedInput !== undefined) readTokens = (readTokens ?? 0) + report.cachedInput
    if (report.cacheWriteInput !== undefined)
      writeTokens = (writeTokens ?? 0) + report.cacheWriteInput
  }
  const promptCache: Record<string, number> = {}
  if (readTokens !== undefined) promptCache.readTokens = readTokens
  if (writeTokens !== undefined) promptCache.writeTokens = writeTokens
  return buildLlmCall(
    {
      inputTokens,
      outputTokens,
      ...(Object.keys(promptCache).length > 0 ? { promptCache } : {}),
    },
    agentRunName,
  )
}

/**
 * Sum the token usage + USD cost of a sandbox turn's events — the one honest way to meter an
 * `openSandboxRun` cell. Folds a {@link SandboxUsageLedger} over the stream, so it reads usage off
 * EVERY backend event shape — the canonical events plus a harness that reports usage only in its
 * own event — and a `runProfileMatrix` dispatch can report it to `ctx.cost`:
 *
 *     receipt: (turn) => {
 *       const u = sumSandboxUsage(turn.events)
 *       return { model, inputTokens: u.input, outputTokens: u.output,
 *         ...(u.tokensKnown === false ? { usageUnknown: true } : {}),
 *         ...(u.usdKnown !== false && u.costUsd > 0 ? { actualCostUsd: u.costUsd } : {}),
 *         ...(u.usdKnown === false ? { costUnknown: true } : {}),
 *         ...(u.estimatedCostUsd !== undefined ? { estimatedCostUsd: u.estimatedCostUsd } : {}) }
 *     }
 *
 * Without this a cell reads `{tokens:0, cost:0}` and the backend-integrity guard correctly aborts the
 * matrix as a stub. `agentRunName` is the fallback model label for cost-only events (default `'agent'`).
 *
 * Pure by contract, like the ledger it folds: it never throws. A harness receipt the ledger cannot
 * read leaves the result at `tokensKnown: false` with `tokensUnknownReason` carrying the decode
 * message — an unreadable receipt is a different fact from a turn that reported no usage, and a
 * post-hoc reader that threw would lose the whole failed turn it exists to report.
 */
export function sumSandboxUsage(
  events: readonly SandboxEvent[],
  agentRunName = 'agent',
): {
  input: number
  output: number
  costUsd: number
  tokensKnown?: false
  usdKnown?: false
  estimatedCostUsd?: number
  tokensUnknownReason?: string
} {
  let input = 0
  let output = 0
  let costUsd = 0
  let estimatedCostUsd = 0
  let sawEstimate = false
  let sawCall = false
  let sawTokenReceipt = false
  let tokensKnown = true
  let unreadable: string | undefined
  const ledger = createSandboxUsageLedger()
  const credit = (call: LlmCallEvent): void => {
    sawCall = true
    sawTokenReceipt ||= call.tokensIn !== undefined || call.tokensOut !== undefined
    input += call.tokensIn ?? 0
    output += call.tokensOut ?? 0
    costUsd += call.costUsd ?? 0
    if (call.tokensKnown === false) tokensKnown = false
    // The FIRST decode message is kept: it names the receipt the ledger could not read, and a
    // later one from the same turn does not make the answer any more unknown.
    unreadable ??= call.tokensUnknownReason
    if (call.estimatedCostUsd !== undefined) {
      estimatedCostUsd += call.estimatedCostUsd
      sawEstimate = true
    }
  }
  for (const ev of events) {
    const call = ledger.observe(ev, agentRunName)
    if (call) credit(call)
  }
  const harnessCall = ledger.settleTurn(agentRunName)
  if (harnessCall) credit(harnessCall)
  return {
    input,
    output,
    costUsd,
    ...(sawTokenReceipt && tokensKnown ? {} : { tokensKnown: false as const }),
    ...(sawCall && ledger.usdKnown() ? {} : { usdKnown: false as const }),
    ...(sawEstimate ? { estimatedCostUsd } : {}),
    ...(unreadable === undefined ? {} : { tokensUnknownReason: unreadable }),
  }
}

function usageReceiptData(
  envelope: Record<string, unknown>,
  usage: Record<string, unknown> = {},
): Record<string, unknown> {
  const merged = { ...usage, ...envelope }
  // An envelope overrides nested receipt fields even when their wire aliases differ.
  for (const aliases of [
    ['tokensIn', 'inputTokens', 'prompt_tokens'],
    ['tokensOut', 'outputTokens', 'completion_tokens'],
    ['costUsd', 'totalCostUsd', 'cost_usd', 'cost'],
    ['costProvenance', 'cost_provenance'],
  ]) {
    const key = aliases.find((alias) => envelope[alias] !== undefined)
    if (key === undefined) continue
    for (const alias of aliases) delete merged[alias]
    merged[key] = envelope[key]
  }
  // A complete flag cannot promote a conflicting, malformed, or partial observation.
  for (const aliases of [
    ['tokensKnown', 'tokens_known'],
    ['costKnown', 'cost_known', 'usdKnown', 'usd_known'],
  ] as const) {
    const values = [usage, envelope].flatMap((receipt) =>
      aliases.map((key) => receipt[key]).filter((value) => value !== undefined),
    )
    if (values.length > 0) merged[aliases[0]] = values.every((value) => value === true)
  }
  return merged
}

function buildLlmCall(
  data: Record<string, unknown>,
  agentRunName: string,
): (RuntimeStreamEvent & { type: 'llm_call' }) | undefined {
  const tokensIn = pickFiniteNumber(data, ['tokensIn', 'inputTokens', 'prompt_tokens'])
  const outputTokens = pickFiniteNumber(data, ['tokensOut', 'outputTokens', 'completion_tokens'])
  const reasoningTokens = pickFiniteNumber(data, ['reasoningTokens'])
  // Reasoning classifies the inclusive output total. Alone, it is only a lower bound.
  const tokensOut = outputTokens ?? reasoningTokens
  const reportedCostUsd = pickFiniteNumber(data, ['costUsd', 'totalCostUsd', 'cost_usd', 'cost'])
  const explicitTokensKnown = data.tokensKnown ?? data.tokens_known
  const explicitCostKnown = data.costKnown ?? data.cost_known ?? data.usdKnown ?? data.usd_known
  const costProvenance = data.costProvenance ?? data.cost_provenance
  const explicitEstimate = pickFiniteNumber(data, ['estimatedCostUsd', 'estimated_cost_usd'])
  const catalogEstimate =
    costProvenance === 'catalog-estimate' ? (explicitEstimate ?? reportedCostUsd) : explicitEstimate
  const costUsd = costProvenance === 'catalog-estimate' ? undefined : reportedCostUsd
  const promptCache = readPromptCacheUsage(data)
  const tokensKnown =
    explicitTokensKnown !== false && tokensIn !== undefined && outputTokens !== undefined
  // A total without a provenance mark is the agent program's own figure, which it may have computed
  // from token prices. It counts as known only because Sandbox does not mark its receipts yet.
  // Explicit estimates and explicit false-known markers remain unknown.
  const usdKnown =
    explicitCostKnown !== false &&
    costUsd !== undefined &&
    (costProvenance === undefined ||
      costProvenance === 'provider-receipt' ||
      costProvenance === 'billing-receipt')
  const tools = readOfferedTools(data.tools)
  if (
    tokensIn === undefined &&
    tokensOut === undefined &&
    costUsd === undefined &&
    catalogEstimate === undefined &&
    promptCache === undefined &&
    tools === undefined &&
    explicitTokensKnown !== false &&
    explicitCostKnown !== false
  ) {
    return undefined
  }
  const model = typeof data.model === 'string' && data.model.length > 0 ? data.model : agentRunName
  const event: RuntimeStreamEvent & { type: 'llm_call' } = {
    type: 'llm_call',
    model,
  }
  if (tokensIn !== undefined) event.tokensIn = tokensIn
  if (tokensOut !== undefined) event.tokensOut = tokensOut
  if (!tokensKnown) event.tokensKnown = false
  if (costUsd !== undefined) event.costUsd = costUsd
  if (!usdKnown) event.usdKnown = false
  if (catalogEstimate !== undefined) event.estimatedCostUsd = catalogEstimate
  if (promptCache !== undefined) event.promptCache = promptCache
  if (tools !== undefined) event.tools = tools
  return event
}

/** `data.tools`, when it is a non-empty array of non-empty tool-name strings. Anything else
 *  (absent, empty, wrong element type) is treated as "the producer did not report its offered
 *  set" — never a placeholder empty list, which would read as "offered zero tools" downstream. */
function readOfferedTools(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const names = value.filter((v): v is string => typeof v === 'string' && v.length > 0)
  return names.length === value.length ? names : undefined
}

/**
 * Every wire spelling of a prompt-cache READ counter, in precedence order: the canonical name
 * first, then the spellings observed on the paths that reach this extractor — the sandbox terminal
 * `tokenUsage` record, the cli-bridge OpenAI-compatible usage object (which normalizes every
 * backend to Anthropic's `cache_read_input_tokens`), Anthropic verbatim, OpenAI's
 * `prompt_tokens_details.cached_tokens`, and DeepSeek's `prompt_cache_hit_tokens`.
 */
const PROMPT_CACHE_READ_KEYS = [
  'readTokens',
  'read_tokens',
  'cacheReadInputTokens',
  'cache_read_input_tokens',
  'cacheRead',
  'cache_read',
  'cachedInputTokens',
  'cachedTokens',
  'cached_tokens',
  'prompt_cache_hit_tokens',
]

/**
 * Every wire spelling of a prompt-cache WRITE counter. OpenAI reports no write counter at all, so
 * an OpenAI-shaped usage record matches nothing here and the write stays absent — which is the
 * point: absent is not zero.
 */
const PROMPT_CACHE_WRITE_KEYS = [
  'writeTokens',
  'write_tokens',
  'cacheWriteInputTokens',
  'cache_write_input_tokens',
  'cacheCreationInputTokens',
  'cache_creation_input_tokens',
  'cacheWrite',
  'cache_write',
]

const PROMPT_CACHE_MISS_KEYS = ['missTokens', 'miss_tokens', 'prompt_cache_miss_tokens']

const PROMPT_CACHE_SAVINGS_KEYS = ['readSavingsUsd', 'read_savings_usd']

/**
 * Read the provider's own prompt-cache accounting off one usage-bearing event payload, in the
 * `PromptCacheUsage` vocabulary the router, driver, and chat-client paths already speak.
 *
 * Two sources, one record. A payload that already carries a `promptCache` / `prompt_cache` object
 * is forwarded VERBATIM — those fields are the provider's own report, and an unrecognized one must
 * stay visible rather than be bucketed away. On top of that, flat provider counters are translated
 * to the canonical names, filling only the names the verbatim object did not already define.
 *
 * A counter the payload does not carry is left out. Defaulting it to zero would assert the provider
 * measured no cache, which is a different fact from a provider that reported nothing — and it is
 * the fact the budget reads to decide whether its charge is a measurement or a bound.
 */
function readPromptCacheUsage(
  data: Record<string, unknown>,
): Record<string, number | string> | undefined {
  const declared = finiteMetadata(data.promptCache ?? data.prompt_cache)
  const nested = plainRecord(data.promptCache) ?? plainRecord(data.prompt_cache)
  const details = plainRecord(data.prompt_tokens_details)
  const sources = [nested, data, details].filter(
    (s): s is Record<string, unknown> => s !== undefined,
  )

  const canonical: Record<string, number | string> = {}
  const readTokens = pickTokenCount(sources, PROMPT_CACHE_READ_KEYS)
  const writeTokens = pickTokenCount(sources, PROMPT_CACHE_WRITE_KEYS)
  const missTokens = pickTokenCount(sources, PROMPT_CACHE_MISS_KEYS)
  const readSavingsUsd = pickNonNegativeNumber(sources, PROMPT_CACHE_SAVINGS_KEYS)
  const status =
    nested !== undefined && typeof nested.status === 'string' ? nested.status : undefined
  if (readTokens !== undefined) canonical.readTokens = readTokens
  if (writeTokens !== undefined) canonical.writeTokens = writeTokens
  if (missTokens !== undefined) canonical.missTokens = missTokens
  if (readSavingsUsd !== undefined) canonical.readSavingsUsd = readSavingsUsd
  if (status !== undefined) canonical.status = status

  const merged = { ...canonical, ...declared }
  return Object.keys(merged).length > 0 ? merged : undefined
}

function pickTokenCount(
  sources: readonly Record<string, unknown>[],
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    for (const source of sources) {
      const value = source[key]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
    }
  }
  return undefined
}

function pickNonNegativeNumber(
  sources: readonly Record<string, unknown>[],
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    for (const source of sources) {
      const value = source[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
    }
  }
  return undefined
}

function finiteMetadata(value: unknown): Record<string, number | string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const result: Record<string, number | string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if ((typeof entry === 'number' && Number.isFinite(entry)) || typeof entry === 'string') {
      result[key] = entry
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function pickFiniteNumber(data: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = data[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

/**
 * Collect one turn's events, keeping only the newest snapshot of each streamed text or
 * reasoning part.
 *
 * opencode sends `message.part.updated` once per token, and every frame carries the part's
 * whole cumulative text, so keeping every frame holds O(L²) bytes per turn: two concurrent
 * audit workflows took the platform API from 459 MB to an OOM at 1.95 GB in 11 minutes.
 * A snapshot (a frame whose part carries `text`) whose text extends the previous snapshot
 * of the same part replaces it and moves to the newest position, which is the rule the
 * Sandbox SDK's text collectors already apply, so the collected text is unchanged. The kept
 * frame drops its `delta`, because its text already holds every earlier increment and a
 * reader that joins `delta ?? part.text` across frames would otherwise read only the last
 * one. Delta-only frames and every other event are kept as they arrived.
 */
export function createSandboxTurnEventCollector() {
  const slots: (SandboxEvent | undefined)[] = []
  const snapshots = new Map<string, { at: number; text: string }>()
  return {
    push(event: SandboxEvent) {
      const snapshot = partSnapshot(event)
      if (!snapshot) {
        slots.push(event)
        return
      }
      const previous = snapshots.get(snapshot.key)
      const extends_ = previous !== undefined && snapshot.text.startsWith(previous.text)
      if (extends_) slots[previous.at] = undefined
      snapshots.set(snapshot.key, { at: slots.length, text: snapshot.text })
      slots.push(extends_ ? withoutDelta(event) : event)
    },
    events(): SandboxEvent[] {
      return slots.filter((event): event is SandboxEvent => event !== undefined)
    },
  }
}

function partSnapshot(event: SandboxEvent): { key: string; text: string } | undefined {
  if (event?.type !== 'message.part.updated') return undefined
  const part = sandboxPart(plainRecord(event.data) ?? {})
  if (!part) return undefined
  if (part.type !== 'text' && part.type !== 'reasoning' && part.type !== 'thinking')
    return undefined
  const key = partTextKey(part)
  const text = partSnapshotText(part)
  return key === undefined || text === undefined ? undefined : { key, text }
}

function withoutDelta(event: SandboxEvent): SandboxEvent {
  const data = plainRecord(event.data)
  if (!data) return event
  const properties = plainRecord(data.properties)
  if (properties && 'delta' in properties) {
    const { delta: _inner, ...fields } = properties
    const { delta: _outer, ...rest } = data
    return { ...event, data: { ...rest, properties: fields } }
  }
  if (!('delta' in data)) return event
  const { delta: _delta, ...rest } = data
  return { ...event, data: rest }
}
