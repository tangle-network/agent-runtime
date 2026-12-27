import { AgentTurnResultSchema } from '@tangle-network/agent-interface'
import {
  type AgentTurnFailure,
  AgentTurnFailureSchema,
} from '@tangle-network/agent-interface/environment-provider'
import { z } from 'zod'
import { holdsStoredList, jsonTexts } from '../../durable/stored-list'
import { jsonContentText } from '../json-content-hash'
import { fnv1a32Hex } from '../util'
import { causeChain } from './error-message'
import type { ExecutorResult } from './types'

/** @internal Canonical producer-supplied remediation, shared by transport and read models. */
export const runtimeFailureRemediationSchema = z.object({
  cause: z.enum([
    'api_key_selected',
    'provider_unresolved',
    'subscription_unverified',
    'not_authenticated',
  ]),
  fix: z.string().min(1).max(256),
  harness: z.string().min(1).max(64),
  provider: z.string().min(1).max(128).nullable(),
})

/** Zoned retry instant shared by provider wire envelopes. */
export const providerResetAtSchema = z.string().datetime({ offset: true })

const outcomeSchema = AgentTurnResultSchema.pick({ success: true, error: true, failure: true })
  .extend({
    errorCode: AgentTurnResultSchema.shape.error,
    statusCode: z.number().int().min(400).max(599).optional(),
    remediation: runtimeFailureRemediationSchema.readonly().optional(),
    resetAt: providerResetAtSchema.optional(),
  })
  .strict()

/** Why the executor envelope says the execution failed, including a provider machine code. */
export interface ExecutorFailure {
  readonly failure?: AgentTurnFailure
  readonly error: string
  readonly errorCode?: string
  readonly statusCode?: number
  readonly remediation?: z.infer<typeof runtimeFailureRemediationSchema>
  /** When the producer's exhausted quota resets: Sandbox's `AgentRunOutcome.resetAt`. */
  readonly resetAt?: string
}

/** Read only the executor envelope; application output and grades are not execution status. */
export function executorFailure(
  result: Pick<ExecutorResult<unknown>, 'outcome'>,
): ExecutorFailure | undefined {
  if (result.outcome === undefined) return undefined
  const outcome = outcomeSchema.parse(result.outcome)
  if (outcome.success) return undefined
  return {
    error: outcome.error ?? 'Agent execution failed',
    ...(outcome.failure === undefined ? {} : { failure: outcome.failure }),
    ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
    ...(outcome.statusCode === undefined ? {} : { statusCode: outcome.statusCode }),
    ...(outcome.remediation === undefined ? {} : { remediation: outcome.remediation }),
    ...(outcome.resetAt === undefined ? {} : { resetAt: outcome.resetAt }),
  }
}

/** The failure text alone, for callers that record a settlement reason. */
export function executorFailureReason(
  result: Pick<ExecutorResult<unknown>, 'outcome'>,
): string | undefined {
  return executorFailure(result)?.error
}

/** Canonical producer classifications take precedence over the legacy code/message vocabulary. */
const TURN_FAILURE_POLICY = {
  capacity: {
    classification: 'unavailable',
    failureKind: 'infra',
    infra: true,
    code: 'upstream-unavailable',
    owner: 'platform',
  },
  caller: {
    classification: 'terminal',
    failureKind: 'deterministic',
    infra: undefined,
    code: 'request-rejected',
    owner: 'caller',
  },
  infra: {
    classification: 'transient',
    failureKind: 'infra',
    infra: true,
    code: 'transport',
    owner: 'platform',
  },
  work: {
    classification: 'transient',
    failureKind: 'deterministic',
    infra: undefined,
    code: 'work-failed',
    owner: 'work',
  },
} as const

export const turnFailurePolicy = (failure: AgentTurnFailure) => TURN_FAILURE_POLICY[failure.kind]

/** Validate the shared contract on an envelope or any wrapped cause; malformed legacy data falls back. */
export function turnFailureOf(value: unknown): AgentTurnFailure | undefined {
  for (const link of causeChain(value)) {
    try {
      const parsed = AgentTurnFailureSchema.safeParse(Reflect.get(link, 'failure'))
      if (parsed.success) return parsed.data
    } catch {
      /* A foreign getter cannot replace the original failure. */
    }
  }
  return undefined
}

/** The producer's structured subscription remedy in a failure chain; message text is never read. */
export function turnRemediationOf(
  value: unknown,
): z.infer<typeof runtimeFailureRemediationSchema> | undefined {
  for (const link of causeChain(value)) {
    try {
      const parsed = runtimeFailureRemediationSchema
        .readonly()
        .safeParse(Reflect.get(link, 'remediation'))
      if (parsed.success) return parsed.data
    } catch {
      /* A foreign getter cannot replace the original remedy. */
    }
  }
  return undefined
}

export const PLATFORM_FAILURE_CODES: ReadonlySet<string> = new Set(
  [
    'QUOTA_EXCEEDED', // the Sandbox interactive status failed (HTTP 429; code QUOTA_EXCEEDED): 3
    'provider_quota_exceeded', // No provider served model "kimi-k2" (provider_quota_exceeded): 7
    'provider_quota_exhausted', // the router's current code for the same refusal
    'buffer.overflow', // agent-container#7730: the 10,000-event buffer dropped the stream
    'EXECUTION_INTERRUPTED', // agent-container#16844: the sidecar stalled and aborted the turn
    'TURN_PREEMPTED', // the computer moved to another host mid-turn; its session continues there
    'TIMEOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EPIPE',
    'EADDRINUSE', // listen EADDRINUSE: address already in use: 2
  ].map((code) => code.toLowerCase()),
)

/**
 * A harness process died mid-step (#2778). Any signal death (`killed by SIG…` or the Bridge's
 * `terminated by SIG…`) and the OpenCode mid-step exit share this class: infra, and the dead
 * execution is released so a same-session replacement can run. The sandbox can still name that
 * execution as the session owner until Runtime cancels it.
 */
const HARNESS_PROCESS_DEATH =
  /killed by SIG[A-Z]+|terminated by SIG[A-Z]+|OpenCode exited while a model step was still in progress/u

export function harnessProcessDied(text: string): boolean {
  return HARNESS_PROCESS_DEATH.test(text)
}

const PLATFORM_FAILURE_MESSAGES: ReadonlyArray<RegExp> = [
  /^terminated$/u,
  /Execution exceeded its time limit/u,
  /Platform key[- ]verification/u,
  /Platform key delegation failed/u,
  /Bad Gateway/iu,
  /Cannot connect to API/u,
  /Failed to connect to Sandbox API/u,
  /fetch failed/u,
  /A sandbox lifecycle operation is already in progress/u,
  /exceeded its string bound/u,
  /exceeds its JSON bound/u,
  /No provider served model/u,
  /Invalid API key/u,
  /provider_quota_exceeded|provider_quota_exhausted|QUOTA_EXCEEDED|rate limit/iu,
  /is at its box cap/u,
  /could not materialize the seat credential/u,
  HARNESS_PROCESS_DEATH,
]

/** The errno a harness ends its failure text with, as Claude Code's `API Error: Connection refused
 *  — a firewall or proxy may be blocking it (ECONNREFUSED)`. Text that goes on after it, or names
 *  the errno without brackets, is about something else. */
const PRINTED_ERRNO = /\((E[A-Z]+)\)\s*$/u

/** Producer-owned classification first; legacy platform codes/messages otherwise leave attribution unknown. */
export function executorFailureInfra(failure: ExecutorFailure): true | undefined {
  if (failure.failure) return turnFailurePolicy(failure.failure).infra
  const printed =
    failure.statusCode === undefined ? PRINTED_ERRNO.exec(failure.error)?.[1] : undefined
  const code = (failure.errorCode ?? printed)?.toLowerCase()
  if (code !== undefined && PLATFORM_FAILURE_CODES.has(code)) return true
  return PLATFORM_FAILURE_MESSAGES.some((pattern) => pattern.test(failure.error)) ? true : undefined
}

/** Deterministic result pointer. FNV-1a identifies the value. It is not an integrity check. */
export function contentRef(prefix: string, value: unknown): string {
  const text = holdsStoredList(value) ? jsonTexts(value) : [jsonContentText(value)]
  return `${prefix}:${fnv1a32Hex(text)}`
}
