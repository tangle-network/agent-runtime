import { contentAddress } from '../../durable/content-address'
import { loadNodeEvents } from '../../durable/spawn-journal/journal-store'
import {
  type ContextHandoffVerdict,
  type ContextOverflow,
  MODEL_REQUEST_FLAGGED,
} from './context-overflow'
import { errMessage } from './error-message'
import { executorFailureReason } from './executor-outcome'
import { reconcileScopeRetainedOwnerEnvironment } from './retained-owner-environment-recovery'
import { owners } from './retained-owner-state'
import { detachedSnapshot } from './snapshot'
import type { Scope, SpawnEvent } from './types'

/** How much of the last committed answer the new conversation is given, from its end. */
const LAST_TURN_EXCERPT_CHARS = 4_000

type Result = Extract<SpawnEvent, { kind: 'execution-result' }>

/**
 * Verify what a new conversation would start from after a retained owner's conversation
 * overflowed, before it starts: the overflowed turn's admission and committed refusal, the last
 * turn this node committed (read back and matched to its content address), and the environment,
 * which the provider must still hold. Nothing is created and no credential is asked for: the new
 * conversation runs in that environment, on the seat the drive already holds. Any part missing
 * or failing verification refuses the transition with why.
 */
export async function verifyScopeContextHandoff(
  scope: Scope<unknown>,
  {
    task,
    journalRows,
    overflow,
  }: { readonly task: unknown; readonly journalRows: number; readonly overflow: ContextOverflow },
): Promise<ContextHandoffVerdict> {
  const state = owners.get(scope)
  if (state?.provider === undefined)
    return { refused: 'the node has no retained provider environment for a new conversation' }
  const { args } = state
  const owned = await loadNodeEvents(args.journal, args.rootId, args.nodeId)
  const latestInput = [...owned].reverse().find((event) => event.kind === 'execution-input')
  if (latestInput === undefined) return { refused: 'no input of the overflowed turn was committed' }
  const turn = owned.slice(owned.indexOf(latestInput))
  const admitted = turn.flatMap((event) =>
    event.kind === 'execution-admitted' ? [event.admission] : [],
  )
  const environment = admitted.find((admission) => admission.phase === 'environment')
  if (environment?.phase !== 'environment')
    return { refused: 'the overflowed turn was never admitted to an environment' }
  const environmentId = environment.environmentId
  const intent = admitted.find((admission) => admission.phase === 'intent')
  const refusal = [...turn]
    .reverse()
    .find((event): event is Result => event.kind === 'execution-result')
  if (refusal === undefined)
    return { refused: "the provider's refusal of the overflowed turn was not committed" }
  const lastTurn =
    [...owned]
      .reverse()
      .find(
        (event): event is Result =>
          event.kind === 'execution-result' && executorFailureReason(event) === undefined,
      ) ??
    // A flag comes mid-turn as well: the work done before it stands in the environment.
    (overflow.code === MODEL_REQUEST_FLAGGED ? refusal : undefined)
  // Refused before any turn committed, a new conversation would restart from the refused input.
  if (lastTurn === undefined)
    return { refused: 'no turn of this node committed, so nothing records where it left off' }
  const stored = new Map<string, unknown>()
  for (const { outRef } of [refusal, lastTurn]) {
    const out = await args.blobs.get(outRef)
    if (out === undefined || contentAddress(out) !== outRef)
      return { refused: `committed result ${outRef} is missing or does not match its address` }
    stored.set(outRef, out)
  }
  let held: Awaited<ReturnType<typeof reconcileScopeRetainedOwnerEnvironment>>
  try {
    held = await reconcileScopeRetainedOwnerEnvironment(scope)
  } catch (error) {
    scope.signal.throwIfAborted()
    const why = errMessage(error).slice(0, 300)
    return { refused: `the provider could not confirm environment ${environmentId}: ${why}` }
  }
  if (held.state !== 'live' || held.environmentId !== environmentId) {
    const found = held.state === 'live' ? `continues ${held.environmentId} instead` : held.state
    return {
      refused: `environment ${environmentId}: ${found}; a new conversation runs only where the overflowed one ran`,
    }
  }
  const snapshot = detachedSnapshot(task, 'context handoff task')
  const taskRef = contentAddress(snapshot)
  await args.blobs.put(taskRef, snapshot)
  const { tokensLeft, deadlineMs } = scope.budget
  return {
    handoff: {
      environmentId,
      from: {
        sessionId: environment.sessionId,
        executionId: environment.executionId,
        resultRef: refusal.outRef,
        ...(intent?.phase === 'intent' ? { profileDigest: intent.requestedProfileDigest } : {}),
      },
      lastTurn: { resultRef: lastTurn.outRef, at: lastTurn.at },
      taskRef,
      journalRows,
      budget: { tokensLeft, deadlineMs },
    },
    lastTurn: lastTurnExcerpt(lastTurn, stored.get(lastTurn.outRef)),
  }
}

/** Where the overflowed conversation left off: its last committed answer, from its end. */
function lastTurnExcerpt(event: Result, out: unknown): string {
  const field = out !== null && typeof out === 'object' ? Reflect.get(out, 'content') : undefined
  const content = typeof field === 'string' ? field : ''
  const tail = content.slice(-LAST_TURN_EXCERPT_CHARS)
  return [
    `Your last committed turn ended at ${event.at} (result ${event.outRef}).`,
    tail.length === 0
      ? 'It recorded no answer text.'
      : `${tail.length < content.length ? 'The end of its answer' : 'Its answer'}:\n\n${tail}`,
  ].join('\n')
}
