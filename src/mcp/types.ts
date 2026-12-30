/**
 *
 * MCP delegation tool surface — the typed inputs/outputs the product agent
 * sees over the wire. These types are the contract; the JSON schemas under
 * `tools/*` mirror them for the MCP `tools/list` advertisement.
 *
 * Async semantics: a consumer's own submit to the queue returns a `taskId`
 * immediately. The agent polls `delegation_status` until the task transitions to
 * `completed` | `failed` | `cancelled`. `delegate_feedback` +
 * `delegation_history` are synchronous reads / writes against the local
 * task queue + feedback store.
 *
 * @experimental
 */

import type { ResearchSource } from '../profiles/researcher'
import type { DelegationTraceSpan } from './delegation-trace'
import type { CoderOutput } from './detached-coder'

/**
 * Every delegation profile a queued record can carry. One owner: the tool schemas and validators
 * that filter on a profile read this list, so a profile added here cannot be one a tool refuses.
 * `ui-auditor` is retired: records written before 18.0 carry it, and nothing submits it.
 * @experimental
 */
export const delegationProfiles = ['coder', 'researcher', 'ui-auditor'] as const

/** @experimental */
export type DelegationProfile = (typeof delegationProfiles)[number]

/** @experimental */
export type DelegationStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'

/**
 * Minimal `CoderTask` overrides exposed over the MCP wire. The full
 * `CoderTask` carries fields the kernel synthesizes from `goal` +
 * `repoRoot` — the agent only edits the few that materially gate
 * validator behavior.
 *
 * @experimental
 */
export interface DelegateCodeConfig {
  testCmd?: string
  typecheckCmd?: string
  forbiddenPaths?: string[]
  maxDiffLines?: number
}

/** @experimental */
export interface DelegateCodeArgs {
  /** Natural-language description of what the coder must accomplish. */
  goal: string
  /** Absolute path inside the sandbox where the repo lives. */
  repoRoot: string
  /** Optional free-form context the agent surfaces in the prompt prelude. */
  contextHint?: string
  /**
   * When > 1, dispatches `multiHarnessCoderFanout` across the delegate's configured exact profiles
   * and picks the highest-scoring passing patch. Default 1.
   */
  variants?: number
  /** Validator + prompt overrides the agent knows for this repo. */
  config?: DelegateCodeConfig
  /** Multi-tenant scope (customer-id, workspace-id). */
  namespace?: string
}

export type { ResearchSource }

/** @experimental */
export interface DelegateResearchConfig {
  recencyWindow?: { since?: string; until?: string }
  maxItems?: number
  minConfidence?: number
}

/** @experimental */
export interface DelegateResearchArgs {
  question: string
  namespace: string
  scope?: string
  sources?: ResearchSource[]
  variants?: number
  config?: DelegateResearchConfig
}

/** @experimental */
export interface FeedbackRefersTo {
  kind: 'delegation' | 'artifact' | 'outcome'
  /** For `'delegation'`, this is the taskId. */
  ref: string
}

/** @experimental */
export interface FeedbackRating {
  /** [0, 1]. */
  score: number
  label?: 'good' | 'bad' | 'neutral' | 'mixed'
  notes: string
}

/** @experimental */
export interface DelegateFeedbackArgs {
  refersTo: FeedbackRefersTo
  rating: FeedbackRating
  by: 'agent' | 'user' | 'downstream-judge'
  /** ISO timestamp; defaults to server clock when omitted. */
  capturedAt?: string
  namespace?: string
}

/** @experimental */
export interface DelegateFeedbackResult {
  recorded: true
  id: string
}

/** @experimental */
export interface DelegationStatusArgs {
  taskId: string
  /**
   * Return the delegation's compact loop-trace span tree alongside the
   * status. Default false — status polls stay light; opt in when you need
   * the topology (which iterations ran, where they were placed, what each
   * cost) rather than just the state machine.
   */
  includeTrace?: boolean
}

/** @experimental */
export interface DelegationProgress {
  iteration: number
  phase: string
}

/** @experimental */
export interface DelegationError {
  message: string
  kind: string
}

/**
 * Polymorphic `result` field: `CoderOutput` when the underlying profile
 * is `'coder'`, a structurally-typed research output when `'researcher'`.
 * The MCP wire carries it as JSON either way.
 *
 * @experimental
 */
export type DelegationResultPayload =
  | { profile: 'coder'; output: CoderOutput }
  | { profile: 'researcher'; output: ResearchOutputShape }
  | { profile: 'ui-auditor'; output: Readonly<Record<string, unknown>> }

/**
 * Provider-neutral research output carried over the MCP boundary. The MCP
 * layer accepts this structural shape instead of coupling its wire contract to
 * one research implementation.
 *
 * @experimental
 */
export interface ResearchOutputShape {
  items: unknown[]
  citations: unknown[]
  proposedWrites: unknown[]
  gaps?: string[]
  notes?: string
  [key: string]: unknown
}

/** @experimental */
export interface DelegationStatusResult {
  taskId: string
  profile: DelegationProfile
  status: DelegationStatus
  progress?: DelegationProgress
  result?: DelegationResultPayload
  error?: DelegationError
  costUsd?: number
  startedAt: string
  completedAt?: string
  /** Compact loop-trace span tree; present only when `includeTrace: true` was passed and spans were recorded. */
  trace?: DelegationTraceSpan[]
  /** Present when oldest trace spans were dropped to honor the trace caps. */
  traceTruncated?: true
  /** Inherited trace identity recorded at submit — join key into the caller's trace. */
  traceId?: string
  /** Caller span that dispatched the delegation, when one was inherited. */
  parentSpanId?: string
}

/** @experimental */
export interface DelegationHistoryArgs {
  namespace?: string
  profile?: DelegationProfile
  /** ISO date — only delegations started at-or-after `since` are returned. */
  since?: string
  /** Default 50. Hard cap 500. */
  limit?: number
}

/** @experimental */
export interface DelegationFeedbackSnapshot {
  id: string
  score: number
  label?: FeedbackRating['label']
  by: DelegateFeedbackArgs['by']
  notes: string
  capturedAt: string
}

/** @experimental */
export interface DelegationHistoryEntry {
  taskId: string
  profile: DelegationProfile
  namespace?: string
  /** A retired profile's record keeps the arguments it was written with. */
  args: DelegateCodeArgs | DelegateResearchArgs | Readonly<Record<string, unknown>>
  status: DelegationStatus
  feedback?: DelegationFeedbackSnapshot[]
  costUsd?: number
  startedAt: string
  completedAt?: string
  /**
   * True when the record carries a journaled loop trace. History stays
   * light by design — fetch the spans via
   * `delegation_status { taskId, includeTrace: true }`.
   */
  hasTrace: boolean
  /** Inherited trace identity recorded at submit — join key into the caller's trace. */
  traceId?: string
}

/** @experimental */
export interface DelegationHistoryResult {
  delegations: DelegationHistoryEntry[]
}

/**
 * Re-export `CoderTask` so callers wiring custom delegates don't have to
 * import from `./profiles` themselves.
 *
 * @experimental
 */
export type { CoderOutput }
