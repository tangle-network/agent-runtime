import type { AgentRunOutcome } from '@tangle-network/sandbox/runtime'
import type { AgentTaskStatus, BackendErrorDetail } from '../types'
import { type RuntimeFailureCause, reportedFailureCause } from './failure-cause'
import { turnRemediationOf } from './supervise/executor-outcome'
import type { DefaultVerdict } from './supervise/types'

/** The outcome carried by Runtime-owned Sandbox artifacts. */
export interface SandboxOutcomeCarrier {
  outcome?: AgentRunOutcome
}

/** Runtime's terminal projection of the public Sandbox outcome contract. */
interface SandboxOutcomeProjection {
  status: AgentTaskStatus
  reason: string
  verdict: DefaultVerdict
  error?: BackendErrorDetail
  /** Present when the run failed: the reported failure's code and owner, read from its
   *  `errorCode` and `statusCode`. */
  failure?: RuntimeFailureCause
}

/**
 * Sandbox's code for a run that finished while the end of its answer did not arrive. The work is
 * done and its answer is in the session's messages, so Runtime never starts it a second time: that
 * would double its cost and whatever it sent or pushed.
 */
export const ANSWER_INCOMPLETE = 'ANSWER_INCOMPLETE'

/** Map the public Sandbox outcome to Runtime's stream and verdict vocabulary. */
export function projectSandboxOutcome(outcome: AgentRunOutcome): SandboxOutcomeProjection {
  if (outcome.errorCode === ANSWER_INCOMPLETE) {
    return {
      status: 'completed',
      reason: outcome.error ?? 'turn completed; the end of its answer did not arrive',
      verdict: { valid: true, score: 1 },
    }
  }
  if (outcome.status === 'success') {
    return {
      status: 'completed',
      reason: 'turn completed',
      verdict: { valid: true, score: 1 },
    }
  }

  const reason = outcome.error ?? 'Sandbox agent run failed'
  if (outcome.status === 'failed') {
    return {
      status: 'failed',
      reason,
      verdict: { valid: false, score: 0 },
      error: { kind: 'backend', message: reason },
      failure: reportedFailureCause({
        error: reason,
        errorCode: outcome.errorCode,
        statusCode: outcome.statusCode,
        remediation: turnRemediationOf(outcome),
      }),
    }
  }

  return {
    status: 'blocked',
    reason,
    verdict: { valid: false, score: 0 },
  }
}

/** Read an outcome that Runtime attached to one of its own executor artifacts. */
export function readSandboxOutcome(value: unknown): AgentRunOutcome | undefined {
  if (!value || typeof value !== 'object') return undefined
  const outcome = (value as SandboxOutcomeCarrier).outcome
  if (!outcome || typeof outcome !== 'object') return undefined
  return outcome
}
