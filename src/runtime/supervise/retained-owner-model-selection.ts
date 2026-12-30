import {
  type AgentExactRunControlRef,
  AgentRunModelChangeCapabilitySchema,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import { exactSession } from '../retained-run-binding'
import type { AcceptedModelChange, CarriedModelSelection } from './retained-executor'
import type { OwnerState } from './retained-owner-state'
import type { SpawnEvent } from './types'

/**
 * The model the next turn of a native session runs on, or undefined when nobody changed it. A
 * choice staged for the next turn wins: the provider refuses a successor that names another model.
 * Then the last model the harness accepted during the turn, then the choice that turn itself ran
 * on. An accepted choice whose session can no longer be read is an error, never a silent return to
 * the registered model. A turn that left no native session identity keeps the choice, without the
 * predecessor the provider could not verify.
 */
export async function carriedModelSelection(turn: {
  readonly run: AgentExactRunControlRef
  readonly provider: Pick<AgentEnvironmentProvider, 'get'>
  /** What the harness accepted during that turn, in order. */
  readonly accepted: readonly AcceptedModelChange[] | undefined
  /** The choice that turn ran on. */
  readonly inherited: AcceptedModelChange | undefined
  readonly signal: AbortSignal
}): Promise<CarriedModelSelection | undefined> {
  const { run, signal } = turn
  const latest = turn.accepted?.at(-1) ?? turn.inherited
  // Look the environment up first: that is where a provider wakes a suspended computer, which a
  // session read cannot do.
  const environment = await turn.provider.get?.(run.environmentId, { signal })
  const session = environment ? exactSession(environment, run).session : undefined
  const observed = await session?.modelChangeCapability?.(run, { signal })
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
  if (!modelSelection) return undefined
  return capability.boundary === 'unsupported'
    ? { modelSelection }
    : { modelSelection, previousRun: run }
}

/** The prior exact session owns its accepted selection until the ordinary supervisor drive seals
 * the next input. A replay reads that sealed input. It never asks a newer execution to choose.
 * When the environment was given back between the two turns its session is gone too, so the journal
 * alone answers, and the next turn names no predecessor. */
export async function nextNativeModelSelection(
  state: OwnerState,
  owned: readonly SpawnEvent[],
  priorInput: Extract<SpawnEvent, { kind: 'execution-input' }> | undefined,
  signal: AbortSignal,
): Promise<CarriedModelSelection | undefined> {
  const prior = state.priorSession
  if (state.freshSessions || !priorInput || !state.provider?.get) return undefined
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
    result?.kind !== 'execution-result' ||
    tail.some(
      (row) =>
        row.kind === 'execution-abandoned' ||
        row.kind === 'seat-segment' ||
        row.kind === 'root-segment',
    )
  )
    return undefined
  if (prior === undefined) {
    const modelSelection = result.modelChanges?.at(-1) ?? priorInput.modelSelection
    const givenBack = tail.some(
      (row) =>
        row.kind === 'environment-teardown' &&
        row.destroyed &&
        row.environmentId === run.environmentId,
    )
    return givenBack && modelSelection ? { modelSelection } : undefined
  }
  if (
    run.environmentId !== prior.environmentId ||
    run.sessionId !== prior.sessionId ||
    run.executionId !== prior.executionId
  )
    return undefined
  return carriedModelSelection({
    provider: state.provider,
    run,
    accepted: result.modelChanges,
    inherited: priorInput.modelSelection,
    signal,
  })
}
