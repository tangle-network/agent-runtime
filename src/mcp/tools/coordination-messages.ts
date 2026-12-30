import type { NodeExecutionIdentity } from '../../runtime'

/**
 * Why one parent→child delivery did not land, in the words the MANAGER needs.
 *
 * `DownMessageDeliveryOutcome` is the machine code; this is the sentence beside it. A code alone
 * left the manager to guess whether to retry, spawn, or give up — `already-settled` and
 * `scope-stopped` look alike and need opposite moves. Every refusal a coordination verb returns
 * carries a sentence like these, because the manager cannot see the state that produced it.
 */
export const downMessageRefusalReasons: Readonly<Record<DownMessageDeliveryOutcome, string>> =
  Object.freeze({
    delivered: 'the message reached the worker',
    'unknown-worker':
      'no worker of this manager has that id — check observe_agent for the live ids',
    'already-settled':
      'that worker has settled. This call cannot reopen its workspace and conversation. Read its committed result with observe_agent before assigning follow-up work.',
    'not-started':
      'that worker is live but its inbox is not open at this moment, so it cannot receive a message right now — try again shortly, and read the worker first',
    'runtime-has-no-inbox':
      'that worker runs on an executor with no inbox, so it can never receive a message — re-spawn it on a steerable executor if it must be corrected mid-run',
    'scope-stopped': 'this manager’s scope has stopped, so no further message may be sent from it',
    'runtime-error':
      'the executor threw while accepting the message; the worker may or may not have received it',
  })

/** Why nobody received a message Runtime keeps for a worker that has not started. */
export const HELD_MESSAGE_REASON =
  'that worker has not started, so its inbox is not open at this moment. The message is held and ' +
  'reaches it when it starts; do not send it again. observe_agent says what the worker waits for'

/** How a spawn CONTINUES a node's prior work: `'fresh'` starts a brand-new session (the default,
 *  and the only pre-continuity behavior); `'resume'` re-attaches to the node's most recent
 *  SETTLED worker — a NEW live worker is spawned whose spawn context carries the prior worker's
 *  identity ({@link WorkerResumeContext}), and the executor seam owns the actual session
 *  re-attachment. */
export type ContinuityMode = 'fresh' | 'resume'

/** The resume lineage a `'resume'` spawn hands the executor seam
 *  ({@link WorkerSpawnContext.resume}). The kernel owns identity, ordering, ledger truth, and
 *  spend continuity (the resumed worker reserves from the same conserved pool); the seam owns the
 *  re-attachment itself — e.g. mapping `ofWorker` to a backend session id. */
export interface WorkerResumeContext {
  /** The new assignment must reopen the predecessor's workspace as well as its conversation. */
  readonly handIn?: true
  /** Who asked by name to continue this worker. `'steer'` returned work to it, so only its verified
   *  workspace and conversation will do. `'spawn'` passed `continuity: 'resume'`, so a seam that
   *  would lose its files refuses. Absent for a route or a declared default, which takes whatever
   *  session the seam can reopen. */
  readonly demand?: 'steer' | 'spawn'
  /** The prior SETTLED worker whose session the new worker continues. */
  readonly ofWorker: string
  /** 1-based position of the NEW worker in the node's continuity chain: a node spawned once and
   *  resumed once hands the resumed worker `sequence: 2`. */
  readonly sequence: number
}

/** The exact result of one parent→child delivery attempt. */
export type DownMessageDeliveryOutcome =
  | 'delivered'
  | 'unknown-worker'
  | 'already-settled'
  | 'not-started'
  | 'runtime-has-no-inbox'
  | 'scope-stopped'
  | 'runtime-error'

/** A durable marker written after authorization and immediately before Runtime calls `Scope.send`.
 * If a process dies with this marker but no matching outcome, delivery is unknown and is never
 * replayed automatically. */
export interface DownMessageDeliveryAttempt {
  readonly receiptId: string
  readonly kind: 'steer' | 'answer'
  readonly toWorker: string
  readonly instructionDigest: string
  readonly interrupt: boolean
  readonly questionId?: string
}

/** A parent→child delivery result (the down-leg): recorded for observability, never pulled back by
 * the parent. `receiptId` and `instructionDigest` link it to the pre-delivery authorization receipt
 * and attempt marker. */
export interface DownMessageEvent {
  readonly receiptId: string
  readonly toWorker: string
  readonly instruction: string
  readonly instructionDigest: string
  readonly delivered: boolean
  readonly outcome: DownMessageDeliveryOutcome
  /** Runtime keeps the message and sends it when the worker starts. That delivery is recorded
   *  under the same `receiptId`. */
  readonly held?: true
  readonly error?: string
}

/** What a steer is meant to change, in the sender's words. Recorded beside the instruction and never
 *  sent to the worker; Runtime neither acts on it nor scores it. */
export interface SteerExpectation {
  /** One observable thing that will be different if the steer works. */
  readonly change: string
  /** A command in the worker's workspace that exits 0 once the change has happened. */
  readonly check?: string
  /** Minutes after sending by which the change should be visible. */
  readonly withinMinutes?: number
  /** What else the sender considered doing instead. */
  readonly alternatives?: ReadonlyArray<string>
}

/** Durable authorization receipt written before a continuation reaches a worker. */
export interface ContinuationInstruction {
  readonly receiptId: string
  readonly kind: 'steer' | 'answer'
  readonly toWorker: string
  readonly instruction: string
  readonly instructionDigest: string
  readonly workerIdentity?: NodeExecutionIdentity
  readonly interrupt: boolean
  readonly questionId?: string
  /** What the sender said this steer should change. Absent: the sender named nothing. */
  readonly expect?: SteerExpectation
}

/** Detached continuation bytes and exact worker identity presented to product authorization before
 * Runtime records or delivers a steer/answer. */
export interface DownMessageAuthorizationInput {
  readonly kind: 'steer' | 'answer'
  readonly workerId: string
  readonly workerIdentity: NodeExecutionIdentity
  readonly instruction: string
  readonly interrupt: boolean
  readonly questionId?: string
}

/** Product-authorized continuation bytes. Returning a narrowed instruction replaces the proposed
 * bytes; throwing refuses delivery. */
export interface AuthorizedDownMessage {
  readonly instruction: string
}

/** Product decision over an exact continuation before it is durably recorded or delivered. */
export type AuthorizeDownMessage = (input: DownMessageAuthorizationInput) => AuthorizedDownMessage
