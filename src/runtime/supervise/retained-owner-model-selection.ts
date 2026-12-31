import {
  type AgentExactRunControlRef,
  AgentRunModelChangeCapabilitySchema,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { environmentLookupDeadline } from '../retained-interactive-lifecycle'
import { exactSession } from '../retained-run-binding'
import { runAbortable } from './abortable'
import { HOST_RESTART_WINDOW_MS, hostRestartReconnect } from './host-restart'
import type {
  AcceptedModelChange,
  CarriedModelSelection,
  RetainedExecutorContext,
} from './retained-executor'
import { unusableEnvironmentIds } from './retained-owner-evidence'
import type { OwnerState } from './retained-owner-state'
import type { SpawnEvent } from './types'

/** The turn whose session may hold a choice for the next one. */
interface ContinuedTurn {
  readonly run: AgentExactRunControlRef
  readonly provider: Pick<AgentEnvironmentProvider, 'get' | 'capabilities'>
  /** The choice Runtime already holds: the last one that turn accepted, else the one it ran on. */
  readonly known: AcceptedModelChange | undefined
  readonly signal: AbortSignal
  /** A missing environment is a failed read while no choice is known, not "nobody chose". */
  readonly mustExist?: true
}

/**
 * A provider that names the model boundary of a session did not name this one. The Tangle provider
 * answers so when it could not ask: a failed capability request leaves the environment without
 * retained control. That is a failed read, never proof that nobody chose a model.
 */
class UnansweredModelRead extends Error {
  readonly code = 'NETWORK_ERROR'

  constructor() {
    super('the provider did not say which model was chosen for the next turn')
  }
}

/**
 * The model the next turn runs on, or undefined when nobody changed it. A choice staged for the
 * next turn wins: the provider refuses a successor that names another model. An accepted choice
 * whose session cannot be read is an error, never a silent return to the registered model. A turn
 * that left no native session identity, or whose environment is gone, keeps the choice without the
 * predecessor the provider could not verify.
 */
async function carriedModelSelection(
  turn: ContinuedTurn,
): Promise<CarriedModelSelection | undefined> {
  const { run, provider, known, signal } = turn
  // The lookup says whether the environment still exists and what it supports. It need not wake a
  // suspended computer: Tangle does so only for native capture or a retained output schema.
  const environment = await provider.get?.(run.environmentId, { signal })
  if (!environment) {
    if (turn.mustExist && !known) throw new Error('its session went unread')
    return known && { modelSelection: known }
  }
  const retained = environment.capabilities?.retainedControl
  if (
    environment.capabilities !== undefined &&
    retained === undefined &&
    (await provider.capabilities()).retainedControl !== undefined
  )
    throw new UnansweredModelRead()
  const { session } = exactSession(environment, run)
  const observed = await session.modelChangeCapability?.(run, { signal })
  signal.throwIfAborted()
  if (observed === undefined) {
    // A service that fences a predecessor names a boundary for every latest run. An older one
    // never does, so there is nothing to wait for.
    if (retained?.previousRun && session.modelChangeCapability) throw new UnansweredModelRead()
    if (known !== undefined)
      throw new Error('cannot carry a selected model across an unverified native session boundary')
    return undefined
  }
  const capability = AgentRunModelChangeCapabilitySchema.parse(observed)
  if (!sameAgentRunControlRef(capability.run, run))
    throw new Error('provider returned a model selection for another execution')
  const modelSelection = capability.selection ?? known
  if (!modelSelection) return undefined
  return capability.boundary === 'unsupported'
    ? { modelSelection }
    : { modelSelection, previousRun: run }
}

/** Journal that the next turn starts without knowing whether a model was staged for it. */
async function recordUnread(
  { run }: ContinuedTurn,
  error: unknown,
  onEvidence: RetainedExecutorContext['onEvidence'],
): Promise<void> {
  await onEvidence?.({
    kind: 'model-selection-unread',
    executionId: run.executionId,
    // Only the reason is kept; a provider's own error text is private.
    reason: error instanceof UnansweredModelRead ? 'unanswered' : 'failed',
  })
}

/**
 * Read the model the next turn runs on, waiting while its provider cannot say. A choice Runtime
 * already holds waits for its session as every read does, and an expired wait is an error. Without
 * one, the read only looks for a choice staged between the turns, so a session that stays
 * unreadable for a host restart continues on the model it has, and the journal says so.
 */
export async function nextModelSelection(
  turn: ContinuedTurn,
  wait: {
    readonly deadlineMs?: number
    readonly capacityRetryWindowMs?: number
    readonly onEvidence: RetainedExecutorContext['onEvidence']
    /** The caller retries a refused read under its own limits, so only an unanswered one waits
     *  here, for no longer than a host restart. */
    readonly callerRetries?: true
  },
): Promise<CarriedModelSelection | undefined> {
  const { run, known, signal } = turn
  const { capacityRetryWindowMs, onEvidence, callerRetries } = wait
  const patience = Date.now() + Math.min(HOST_RESTART_WINDOW_MS, capacityRetryWindowMs ?? Infinity)
  const deadlineMs =
    known !== undefined && !callerRetries
      ? wait.deadlineMs
      : Math.min(patience, wait.deadlineMs || Infinity)
  const read = async (): Promise<{ selection?: CarriedModelSelection } | { refused: unknown }> => {
    try {
      return { selection: await carriedModelSelection(turn) }
    } catch (error) {
      if (!callerRetries || error instanceof UnansweredModelRead) throw error
      return { refused: error }
    }
  }
  let answer: Awaited<ReturnType<typeof read>>
  try {
    answer = await hostRestartReconnect(signal, deadlineMs, capacityRetryWindowMs).read(
      'model-selection',
      run.executionId,
      onEvidence,
      read,
    )
  } catch (error) {
    signal.throwIfAborted()
    if (known !== undefined) throw error
    await recordUnread(turn, error, onEvidence)
    return undefined
  }
  if ('refused' in answer) throw answer.refused
  return answer.selection
}

/** Whether an operator or the seat chain placed the agent anew after `since`. The same seat resumed
 * after a pause is no new placement. */
function placedAnew(owned: readonly SpawnEvent[], since: readonly SpawnEvent[]): boolean {
  if (since.some((row) => row.kind === 'root-segment')) return true
  const seats = owned.flatMap((row) =>
    row.kind === 'seat-segment' && row.phase === 'started'
      ? [{ row, seat: JSON.stringify([row.seat, row.harness, row.provider, row.model]) }]
      : [],
  )
  const before = seats.filter(({ row }) => !since.includes(row)).at(-1)
  return seats.some(({ row, seat }) => since.includes(row) && seat !== before?.seat)
}

/**
 * The model a manager's next input is sealed with. An operator's choice belongs to the manager, not
 * to the environment or session it ran in: the journal carries it into a new environment, a fresh
 * session and the turn after an abandoned one. Only a new seat or root segment ends it. The prior
 * session, while it can be read, may hold a later choice staged for this turn. A replay reads the
 * sealed input; it never asks a newer execution to choose.
 */
export async function nextNativeModelSelection(
  state: OwnerState,
  owned: readonly SpawnEvent[],
  priorInput: Extract<SpawnEvent, { kind: 'execution-input' }> | undefined,
  signal: AbortSignal,
): Promise<CarriedModelSelection | undefined> {
  const { provider, priorSession: prior } = state
  if (!priorInput || !provider) return undefined
  const attempt = owned.slice(owned.indexOf(priorInput) + 1)
  const dispatched = attempt.findIndex(
    (event) => event.kind === 'execution-admitted' && event.admission.phase === 'dispatched',
  )
  const tail = attempt.slice(dispatched + 1)
  const run = dispatchedRun(attempt[dispatched])
  if (placedAnew(owned, tail) || (run && run.provider !== provider.name)) return undefined
  const result = tail.find((row) => row.kind === 'execution-result')
  const accepted = result?.kind === 'execution-result' ? result.modelChanges : state.modelChanges
  const known = journaledChoice(tail) ?? accepted?.at(-1) ?? priorInput.modelSelection
  const kept = known && { modelSelection: known }
  if (!run || !provider.get || prior?.environmentId !== run.environmentId) return kept
  const turn = { run, provider, known, signal }
  const { onEvidence } = state.context
  if (
    result !== undefined &&
    !state.freshSessions &&
    prior.sessionId === run.sessionId &&
    prior.executionId === run.executionId &&
    !tail.some((row) => row.kind === 'execution-abandoned')
  )
    return nextModelSelection(turn, { onEvidence, callerRetries: true })
  // The next turn does not continue this run, and its session may be what failed: look once.
  const once = AbortSignal.any([signal, environmentLookupDeadline()])
  try {
    const found = await runAbortable(
      () => carriedModelSelection({ ...turn, signal: once }),
      once,
      'the look for a staged model timed out',
    )
    return found && { modelSelection: found.modelSelection }
  } catch (error) {
    signal.throwIfAborted()
    await recordUnread(turn, error, onEvidence)
    return kept
  }
}

/** The last choice a give-back read in the session of the turn that `tail` follows. */
function journaledChoice(tail: readonly SpawnEvent[]): AcceptedModelChange | undefined {
  return tail
    .flatMap((row) =>
      row.kind === 'environment-teardown' && row.modelSelection ? [row.modelSelection] : [],
    )
    .at(-1)
}

function dispatchedRun(event: SpawnEvent | undefined): AgentExactRunControlRef | undefined {
  return event?.kind === 'execution-admitted' && event.admission.phase === 'dispatched'
    ? event.admission.controlRef
    : undefined
}

/** How long a give-back looks for a staged model before it deletes the environment anyway. */
const STAGED_READ_MS = 10_000

/**
 * The model staged in the session of an environment Runtime is about to delete, unless an earlier
 * try already journaled that choice. A choice sent since then is a new one. `unread` when this try
 * could not learn what the session held, also because an earlier delete removed it.
 */
export async function stagedModelSelection(
  provider: AgentEnvironmentProvider,
  owned: readonly SpawnEvent[],
  environmentId: string,
  signal: AbortSignal,
): Promise<{ readonly modelSelection?: AcceptedModelChange; readonly unread?: true }> {
  const last = owned.map((event) => dispatchedRun(event) !== undefined).lastIndexOf(true)
  const run = dispatchedRun(owned[last])
  if (
    run?.environmentId !== environmentId ||
    run.provider !== provider.name ||
    unusableEnvironmentIds(owned).has(environmentId)
  )
    return {}
  const known = journaledChoice(owned.slice(last + 1))
  const bound = AbortSignal.any([signal, AbortSignal.timeout(STAGED_READ_MS)])
  const turn: ContinuedTurn = { run, provider, known, signal: bound, mustExist: true }
  try {
    const found = await runAbortable(
      () =>
        hostRestartReconnect(bound, Date.now() + STAGED_READ_MS).read(
          'model-selection',
          run.executionId,
          undefined,
          () => carriedModelSelection(turn),
        ),
      bound,
      'the look for a staged model timed out',
    )
    const modelSelection = found?.modelSelection
    return modelSelection && modelSelection.request.operationId !== known?.request.operationId
      ? { modelSelection }
      : {}
  } catch {
    signal.throwIfAborted()
    return { unread: true }
  }
}
