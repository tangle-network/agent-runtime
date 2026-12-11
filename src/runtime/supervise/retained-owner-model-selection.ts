import {
  AgentRunModelChangeCapabilitySchema,
  sameAgentRunControlRef,
} from '@tangle-network/agent-interface'
import { exactSession } from '../retained-run-binding'
import type { OwnerState } from './retained-owner-state'
import type { SpawnEvent } from './types'

/** The prior exact session owns its accepted selection until the ordinary supervisor drive seals
 * the next input. A replay reads that sealed input. It never asks a newer execution to choose. */
export async function nextNativeModelSelection(
  state: OwnerState,
  owned: readonly SpawnEvent[],
  priorInput: Extract<SpawnEvent, { kind: 'execution-input' }> | undefined,
  signal: AbortSignal,
): Promise<Pick<OwnerState, 'modelSelection' | 'previousRun'> | undefined> {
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
  if (
    run.provider !== state.provider.name ||
    run.environmentId !== prior.environmentId ||
    run.sessionId !== prior.sessionId ||
    run.executionId !== prior.executionId ||
    !tail.some((row) => row.kind === 'execution-result') ||
    tail.some(
      (row) =>
        row.kind === 'execution-abandoned' ||
        row.kind === 'seat-segment' ||
        row.kind === 'root-segment',
    )
  )
    return undefined
  const environment = await state.provider.get(run.environmentId, { signal })
  if (!environment) return undefined
  const { session } = exactSession(environment, run)
  const observed = await session.modelChangeCapability?.(run, { signal })
  signal.throwIfAborted()
  if (observed === undefined) {
    if (priorInput.modelSelection !== undefined)
      throw new Error('cannot carry a selected model across an unverified native session boundary')
    return undefined
  }
  const capability = AgentRunModelChangeCapabilitySchema.parse(observed)
  if (!sameAgentRunControlRef(capability.run, run))
    throw new Error('provider returned a model selection for another execution')
  const modelSelection = capability.selection ?? priorInput.modelSelection
  return modelSelection ? { modelSelection, previousRun: run } : undefined
}
