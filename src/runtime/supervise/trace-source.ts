/**
 *
 * `TraceSource` — the ONE substrate-agnostic source of a worker's tool-call trace. The online
 * detectors and the settle-time analyzers consume agent-eval `ToolSpan`s from here, regardless of
 * whether the worker is:
 *   - an OWNED tool loop (router-tools, cli-bridge tool dispatch) → push spans as we dispatch them;
 *   - a SANDBOX / fleet box → read the harness's tool calls off the session (`streamPrompt` parts
 *     live, `session.messages()` / `findCompletedTurn` at settle).
 *
 * The common currency is agent-eval's `ToolSpan` (so the same detectors + `buildTrajectory`/
 * `stuckLoopView`/`toolWasteView` run over any source). A source exposes two lanes:
 *   - `onSpan` — live spans for ONLINE detection (best-effort; a black-box box may only collect).
 *   - `collect` — the full span set at settle for the BATCH analyzers (always available).
 *
 * This module imports NO substrate SDK — it decodes generic message parts / OpenAI tool-call shapes.
 * The sandbox wiring (`sandboxSessionTraceSource`) is the thin adapter that feeds box session parts in.
 *
 * @experimental
 */

import type { ToolSpan } from '@tangle-network/agent-eval'
import type { HarnessType, ToolPart, ToolState } from '@tangle-network/agent-interface'
import { createHeldListWriter } from '../../durable/stored-list'
import { defaultRedactor } from '../../redact'
import type { ResultBlobStore } from './types'

export interface ToolStepInput {
  readonly toolName: string
  readonly args: unknown
  /** False when the call was observed but its original arguments were unavailable. */
  readonly argsCaptured?: boolean
  readonly status?: 'ok' | 'error'
  readonly exitCode?: number
  /**
   * False when the source observed the call being MADE but never observed it finishing — so no
   * outcome is knowable, not even by default. Some wires (cli-bridge's OpenAI-shaped `tool_calls`
   * deltas) report the model's DECISION to call a tool and never report the call's result at all.
   * Without this marker such a call would project as `status: 'ok'` and be counted as a success in
   * every downstream error-rate read. Set it and the span carries NO status, which is the truth.
   */
  readonly statusCaptured?: boolean
  readonly result?: unknown
  readonly error?: string
  /** Stable id of the tool call — used to de-duplicate the repeated state transitions a harness
   *  streams for one call (opencode emits pending→running→completed, plus a `raw`-wrapped copy). */
  readonly callId?: string
  /** Real per-call wall-clock when the source has it (owned tool-loop; opencode parts with `time`).
   *  When omitted the span collapses to a single instant (`at`) — order + counts only, no duration. */
  readonly startedAt?: number
  readonly endedAt?: number
}

export interface TraceSource {
  /** Subscribe to tool spans as they are produced (ONLINE). Returns an unsubscribe. A source that
   *  only exposes its trace at the end registers nothing and returns a no-op. */
  onSpan(handler: (span: ToolSpan) => void): () => void
  /** The full set of tool spans for the run (SETTLE / batch). Always available. */
  collect(): Promise<ToolSpan[]>
}

/** Project a normalized tool step into the canonical agent-eval `ToolSpan`. When the step carries
 *  real wall-clock (`startedAt`/`endedAt`) the span gets a true duration; otherwise it collapses to
 *  the single instant `at` (order + counts only — the historical behavior). A step whose source
 *  never saw the call finish (`statusCaptured: false`) gets NO `status` — `ToolSpan.status` is
 *  optional precisely so an unobserved outcome can stay unstated rather than defaulting to 'ok'. */
export function toToolSpan(input: ToolStepInput, runId: string, seq: number, at: number): ToolSpan {
  const startedAt = typeof input.startedAt === 'number' ? input.startedAt : at
  const endedAt = typeof input.endedAt === 'number' ? input.endedAt : startedAt
  const status = input.statusCaptured === false ? undefined : (input.status ?? 'ok')
  return {
    spanId: `${runId}-t${seq}`,
    runId,
    kind: 'tool',
    name: input.toolName,
    toolName: input.toolName,
    args: input.args,
    ...(input.argsCaptured === false ? { argsCaptured: false } : {}),
    ...(status === undefined ? {} : { status }),
    ...(input.callId === undefined && input.exitCode === undefined
      ? {}
      : {
          attributes: {
            ...(input.callId === undefined ? {} : { toolCallId: input.callId }),
            ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
          },
        }),
    ...(input.error !== undefined ? { error: input.error } : {}),
    startedAt,
    endedAt,
    ...(input.result !== undefined ? { result: input.result } : {}),
  }
}

/** Decode one harness message part into a tool step, or `undefined` if it is not a (completed) tool
 *  call. ONE adapter per harness family — each owns its real wire shape; the flow downstream is
 *  identical. Add a harness = add a decoder + register it; no other code changes. */
type ToolPartDecoder = (part: Record<string, unknown>) => ToolStepInput | undefined

const obj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

/** opencode parts ARE agent-interface's canonical `ToolPart` (`{ type:'tool', tool, callID?,
 *  state: ToolState }`) — the shape every adc sdk-provider normalizes its harness output into. We
 *  decode against that published type (single source of truth) rather than a re-derived shape; the
 *  `ToolState` union drives the status mapping, so a status that adc adds/renames is a compile error
 *  here, not a silent miss. The same call streams pending→running→terminal; only a terminal state
 *  (`completed` / `error` / `failed`) is a finished call. */
const decodeOpencodePart: ToolPartDecoder = (raw) => {
  if (str(raw.type)?.toLowerCase() !== 'tool' || !str(raw.tool)) return undefined
  const part = raw as Partial<ToolPart>
  const state = obj(part.state) as ToolState | undefined
  if (
    !state ||
    (state.status !== 'completed' && state.status !== 'error' && state.status !== 'failed')
  )
    return undefined
  const argsCaptured = state.metadata?.argsCaptured !== false
  const result = state.metadata?.outputCaptured === false ? undefined : state.output
  const failure = state.status === 'completed' ? undefined : state.error
  const exitCode = state.metadata?.exitCode
  return {
    toolName: part.tool as string,
    args: argsCaptured ? defaultRedactor(state.input ?? {}) : undefined,
    ...(argsCaptured ? {} : { argsCaptured: false }),
    // ToolStateError carries 'error' OR 'failed' — the reverse-engineered decoder missed 'failed'.
    status: state.status === 'completed' ? 'ok' : 'error',
    ...(typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? { exitCode } : {}),
    ...(str(part.callID) ? { callId: part.callID as string } : {}),
    ...(result === undefined ? {} : { result: defaultRedactor(result) }),
    ...(typeof failure === 'string' ? { error: String(defaultRedactor(failure)) } : {}),
    ...(Number.isFinite(state.time?.start) ? { startedAt: state.time?.start } : {}),
    ...(Number.isFinite(state.time?.end) ? { endedAt: state.time?.end } : {}),
  }
}

/** Anthropic / claude-code (also kimi's tool_use variant): a `{ type:'tool_use', id|tool_use_id,
 *  name|tool, input }` content block. CONFIRMED against the cli-bridge's authoritative parsers
 *  (claude.ts reads `block.type==='tool_use', block.id, block.name, block.input`; kimi.ts adds the
 *  `tool_use_id`/`tool` fallbacks) — the canonical readers of these harnesses' real native output. */
const decodeAnthropicPart: ToolPartDecoder = (p) => {
  if (str(p.type)?.toLowerCase() !== 'tool_use') return undefined
  const name = str(p.name) ?? str(p.tool)
  if (!name) return undefined
  const id = str(p.id) ?? str(p.tool_use_id)
  return {
    toolName: name,
    args: p.input ?? {},
    ...(id ? { callId: id } : {}),
  }
}

/** OpenAI-compatible (router / kimi's top-level form / glm): `{ type:'function'|'tool_call', id,
 *  function:{ name, arguments:<JSON string> } }`. CONFIRMED against the cli-bridge (kimi.ts surfaces
 *  kimi's top-level `tool_calls:[{type:'function', id, function:{name,arguments}}]` exactly this way).
 */
export const decodeOpenAiPart: ToolPartDecoder = (p) => {
  const type = str(p.type)?.toLowerCase()
  const fn = obj(p.function)
  // Match on the type OpenAI always sets — not the mere presence of a `.function` field (a
  // `{type:'text', function:{…}}` part must not decode). Name is required below.
  if (type !== 'function' && type !== 'tool_call') return undefined
  const name = str(fn?.name) ?? str(p.name)
  if (!name) return undefined
  const rawArgs = fn?.arguments ?? p.arguments
  return {
    toolName: name,
    args: typeof rawArgs === 'string' ? safeParse(rawArgs) : (rawArgs ?? {}),
    ...(str(p.id) ? { callId: p.id as string } : str(fn?.id) ? { callId: fn?.id as string } : {}),
  }
}

/** The tool-call wire shapes, one decoder each. A harness is not a shape: kimi-code streams two. */
type ToolWireShape = 'opencode-part' | 'anthropic-tool-use' | 'openai-tool-call'
const toolShapeDecoders: Readonly<Record<ToolWireShape, ToolPartDecoder>> = {
  'opencode-part': decodeOpencodePart,
  'anthropic-tool-use': decodeAnthropicPart,
  'openai-tool-call': decodeOpenAiPart,
}

/** The shapes each harness emits, one Map get per part. kimi-code streams BOTH an Anthropic
 *  `tool_use` content block AND a top-level OpenAI `tool_calls` entry (cli-bridge `kimi.ts`
 *  surfaces each from a different part of the wire); reading one drops half its calls silently.
 *  `codex` is registered although the bridge's `codex.ts` never yields `tool_calls`; the entry
 *  states which shape it would emit. */
const harnessToolShapes = new Map<HarnessType, readonly ToolPartDecoder[]>([
  ['opencode', [toolShapeDecoders['opencode-part']]],
  ['claude-code', [toolShapeDecoders['anthropic-tool-use']]],
  ['codex', [toolShapeDecoders['openai-tool-call']]],
  ['kimi-code', [toolShapeDecoders['anthropic-tool-use'], toolShapeDecoders['openai-tool-call']]],
])
const allToolShapes = Object.values(toolShapeDecoders)

/** Decode a part with a named harness's shapes, else with every shape (the composite, for an
 *  unknown or mixed stream). Never throws. */
export function decodeToolPart(part: unknown, harness?: HarnessType): ToolStepInput | undefined {
  const p = obj(part)
  if (!p) return undefined
  const shapes = (harness ? harnessToolShapes.get(harness) : undefined) ?? allToolShapes
  for (const decode of shapes) {
    const step = decode(p)
    if (step) return step
  }
  return undefined
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s)
  } catch {
    return s
  }
}

let runSeq = 0

/** A push source for OWNED tool loops (router-tools / cli-bridge tool dispatch): the loop calls
 *  `record(step)` for each tool call; it becomes a span, fan-out to live subscribers + buffered for
 *  `collect`. */
export function createPushTraceSource(
  opts: {
    runId?: string
    now?: () => number
    /** Where the spans are kept until they are collected; in memory by default. */
    openList?: ResultBlobStore['openList']
  } = {},
): {
  source: TraceSource
  record: (input: ToolStepInput) => ToolSpan
} {
  const { record, source } = createToolTraceRecorder(opts)
  return { record, source }
}

/** @internal Bridge can report a result separately, sometimes in a later frame of the turn. */
export function createToolTraceRecorder(opts: {
  runId?: string
  now?: () => number
  openList?: ResultBlobStore['openList']
}) {
  const runId = opts.runId ?? `push-${runSeq++}`
  const now = opts.now ?? Date.now
  const spans = opts.openList?.<ToolSpan>() ?? createHeldListWriter<ToolSpan>()
  const subs = new Set<(span: ToolSpan) => void>()
  const source: TraceSource = {
    onSpan(handler) {
      subs.add(handler)
      return () => subs.delete(handler)
    },
    collect: async () => spans.list() as ToolSpan[],
  }
  function record(input: ToolStepInput) {
    const span = toToolSpan(input, runId, spans.length, now())
    spans.push(span)
    for (const fn of subs) {
      try {
        fn(span)
      } catch {
        // A throwing detector must never break the producer loop.
      }
    }
    return span
  }
  function openTurn() {
    // Reused IDs across turns are common. Two outstanding calls sharing an ID are ambiguous.
    const pending = new Map<string, number | null>()
    const settled = new Set<string>()
    return {
      call(input: ToolStepInput) {
        const id = input.callId
        if (id !== undefined) {
          settled.delete(id)
          pending.set(id, pending.has(id) ? null : spans.length)
        }
        record(input)
      },
      result(outcome: Omit<ToolStepInput, 'args'>) {
        const id = outcome.callId
        if (id !== undefined && settled.has(id)) return
        const index = id === undefined ? undefined : pending.get(id)
        if (index === null) return
        if (id === undefined || index === undefined) {
          // A replay can start after dispatch. Preserve its result without notifying
          // live call detectors or inventing arguments for the missed call.
          if (id !== undefined) settled.add(id)
          const input = { ...outcome, args: undefined, argsCaptured: false }
          spans.push(toToolSpan(input, runId, spans.length, now()))
          return
        }
        const call = spans.item(index)!
        if (call.toolName !== outcome.toolName) return
        pending.delete(id)
        settled.add(id)
        // Replace just the stored copy. A detector already saw this call once. Arrival
        // times of two frames do not establish how long the command actually ran.
        const result = toToolSpan({ ...outcome, args: call.args }, runId, index, call.startedAt)
        spans.fill(index, { ...call, ...result })
      },
    }
  }
  return { record, source, openTurn }
}

/** A source backed by harness message PARTS (sandbox session, cli-bridge). `collect` reads the full
 *  part list and decodes the tool calls; `subscribe`, when given, streams parts live for online
 *  detection. The caller supplies how to get parts (e.g. `box.session(id).messages()` flat-mapped to
 *  parts) — keeping this module free of any substrate SDK. */
function createPartsTraceSource(opts: {
  collectParts: () => Promise<ReadonlyArray<unknown>>
  subscribeParts?: (onPart: (part: unknown) => void) => () => void
  /** The harness whose decoder to use (e.g. 'opencode'); omit to try every registered adapter. */
  harness?: HarnessType
  /** How one part becomes a tool step; defaults to the harness's adapter (or every adapter). */
  decode?: (part: unknown) => ToolStepInput | undefined
  runId?: string
  now?: () => number
}): TraceSource {
  const runId = opts.runId ?? `parts-${runSeq++}`
  const now = opts.now ?? Date.now
  const decode = opts.decode ?? ((part: unknown) => decodeToolPart(part, opts.harness))
  const subs = new Set<(span: ToolSpan) => void>()
  // De-dup the repeated transitions a harness streams for one call (pending/running/completed + a
  // `raw`-wrapped copy all decode to the same terminal step) — one span per callId.
  const seenLive = new Set<string>()
  let liveSeq = 0
  let unsub: (() => void) | undefined
  const startLive = () => {
    if (unsub || !opts.subscribeParts) return
    unsub = opts.subscribeParts((part) => {
      const step = decode(part)
      if (!step) return
      if (step.callId) {
        if (seenLive.has(step.callId)) return
        seenLive.add(step.callId)
      }
      const span = toToolSpan(step, runId, liveSeq++, now())
      for (const fn of subs) {
        try {
          fn(span)
        } catch {
          // a throwing subscriber (e.g. a detector onSignal) must never break the producer loop
        }
      }
    })
  }
  return {
    onSpan(handler) {
      subs.add(handler)
      startLive()
      return () => {
        subs.delete(handler)
        if (subs.size === 0 && unsub) {
          unsub()
          unsub = undefined
        }
      }
    },
    async collect() {
      const parts = await opts.collectParts()
      const spans: ToolSpan[] = []
      const seen = new Set<string>()
      for (const part of parts) {
        const step = decode(part)
        if (!step) continue
        if (step.callId) {
          if (seen.has(step.callId)) continue
          seen.add(step.callId)
        }
        spans.push(toToolSpan(step, runId, spans.length, now()))
      }
      return spans
    },
  }
}

/** A harness session message carrying parts (the shape `box.messages()` returns). Structurally typed
 *  so this works with the real `@tangle-network/sandbox` box AND a test double, no SDK import. */
export interface SessionMessageLike {
  readonly parts?: ReadonlyArray<unknown>
}

/** The minimal box surface this needs: list a session's messages (incl. mid-turn partials). */
export interface SessionTraceBox {
  messages(opts: { sessionId: string }): Promise<ReadonlyArray<SessionMessageLike>>
}

/**
 * Decode one part a BOX published. A box publishes every harness's tool calls in the canonical
 * `ToolPart` shape (the sandbox normalizes them), so that decoder runs first for any harness; the
 * harness's own raw wire shape is the second reading, for a session that streams unnormalized
 * parts. Both the session source (`messages()`) and the live stream (`streamPrompt` events) read
 * box parts, so both decode through here.
 */
export function decodeBoxPart(part: unknown, harness?: HarnessType): ToolStepInput | undefined {
  const p = obj(part)
  if (!p) return undefined
  return decodeOpencodePart(p) ?? decodeToolPart(part, harness)
}

/** The SANDBOX / fleet trace source: read a box session's message parts and decode the harness's tool
 *  calls into spans. `collect` (settle) is the solid path — `box.messages({sessionId})` → parts → spans;
 *  black-box harnesses aren't mid-step interruptible, so online steering is the owned-loop's job and a
 *  live `subscribe` is opt-in (pass `subscribeParts` from `streamPrompt` when the harness streams parts). */
export function sandboxSessionTraceSource(
  box: SessionTraceBox,
  sessionId: string,
  opts: {
    /** The box's harness (e.g. 'opencode', 'claude-code') → selects its decoder adapter. */
    harness?: HarnessType
    subscribeParts?: (onPart: (part: unknown) => void) => () => void
    runId?: string
    now?: () => number
  } = {},
): TraceSource {
  const decode = (part: unknown): ToolStepInput | undefined => decodeBoxPart(part, opts.harness)
  return createPartsTraceSource({
    collectParts: async () => {
      const msgs = await box.messages({ sessionId })
      return msgs.flatMap((m) => (m.parts ? [...m.parts] : []))
    },
    ...(opts.harness ? { harness: opts.harness } : {}),
    decode,
    ...(opts.subscribeParts ? { subscribeParts: opts.subscribeParts } : {}),
    runId: opts.runId ?? `box-${sessionId}`,
    ...(opts.now ? { now: opts.now } : {}),
  })
}
