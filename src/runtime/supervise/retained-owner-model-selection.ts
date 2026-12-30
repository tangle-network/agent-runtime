import {
  type AgentExactRunControlRef,
  AgentRunModelChangeCapabilitySchema,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import { exactSession } from '../retained-run-binding'
import type { RetainedRunHandle } from '../retained-run-types'
import type { AcceptedModelChange, CarriedModelSelection } from './retained-executor'
import type { OwnerState } from './retained-owner-state'
import type { SpawnEvent } from './types'

/**
 * The model the next turn of a native session runs on, or undefined when nobody changed it. A
 * choice staged for the next turn wins: the provider refuses a successor that names another model.
 * Then the last model the harness accepted during the turn, then the choice that turn itself ran
 * on. An accepted choice whose session can no longer be read is an error, never a silent return to
 * the registered model.
 */
export async function carriedModelSelection(turn: {
  readonly run: AgentExactRunControlRef
  readonly session: Pick<RetainedRunHandle, 'modelChangeCapability'> | undefined
  /** What the harness accepted during that turn, in order. */
  readonly accepted: readonly AcceptedModelChange[] | undefined
  /** The choice that turn ran on. */
  readonly inherited: AcceptedModelChange | undefined
  readonly signal: AbortSignal
}): Promise<CarriedModelSelection | undefined> {
  const { run, signal } = turn
  const latest = turn.accepted?.at(-1) ?? turn.inherited
  const observed = await turn.session?.modelChangeCapability?.(run, { signal })
  signal.throwIfAborted()
  if (observed === undefined) {
    if (latest !== undefined)
      throw new Error('cannot carry a selected model across an unverified native session boundary')
    return undefined
  }
  const capability = AgentRunModelChangeCapabilitySchema.parse(observed)
  if (!sameAgentRunControlRef(capability.run, run))
    throw new Error('provider returned a model selection for another execution')
  const modelSelection = capability.selection ?? latest
  return modelSelection ? { modelSelection, previousRun: run } : undefined
}

/** The prior exact session owns its accepted selection until the ordinary supervisor drive seals
 * the next input. A replay reads that sealed input. It never asks a newer execution to choose. */
export async function nextNativeModelSelection(
  state: OwnerState,
  owned: readonly SpawnEvent[],
  priorInput: Extract<SpawnEvent, { kind: 'execution-input' }> | undefined,
  signal: AbortSignal,
): Promise<CarriedModelSelection | undefined> {
  const prior = state.priorSession
  if (!prior || state.freshSessions || !priorInput || !state.provider?.get) return undefined
  const attempt = owned.slice(owned.indexOf(priorInput) + 1)
  const dispatch = attempt.find(
    (event) => event.kind === 'execution-admitted' && event.admission.phase === 'dispatched',
  )
  if (dispatch?.kind !== 'execution-admitted' || dispatch.admission.phase !== 'dispatched')
    return undefined
  const run = dispatch.admission.controlRef
  const tail = attempt.slice(attempt.indexOf(dispatch) + 1)
  const result = tail.find((row) => row.kind === 'execution-result')
  if (
    run.provider !== state.provider.name ||
    run.environmentId !== prior.environmentId ||
    run.sessionId !== prior.sessionId ||
    run.executionId !== prior.executionId ||
    result?.kind !== 'execution-result' ||
    tail.some(
      (row) =>
        row.kind === 'execution-abandoned' ||
        row.kind === 'seat-segment' ||
        row.kind === 'root-segment',
    )
  )
    return undefined
  const environment = await state.provider.get(run.environmentId, { signal })
  return carriedModelSelection({
    run,
    session: environment ? exactSession(environment, run).session : undefined,
    accepted: result.modelChanges,
    inherited: priorInput.modelSelection,
    signal,
  })
}
