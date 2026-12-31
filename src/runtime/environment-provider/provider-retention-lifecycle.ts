import { randomUUID } from 'node:crypto'
import type { AgentExactRunControlRef } from '@tangle-network/agent-interface'
import type { AgentEnvironmentProvider } from '@tangle-network/agent-interface/environment-provider'
import {
  describeRetainedNativeStops,
  type RetainedNativeStop,
  stopRetainedNativeExecution,
} from '../retained-native-stop'
import { awaitAbortable, sameControlCoordinates } from '../retained-run-binding'
import type { RetainedRunHandle } from '../retained-run-types'
import { bindRuntimeLimits, limitTimeoutSignal, runtimeLimitMs } from '../runtime-limits'
import { armAcceptedResultGrace, isDeadlineAbortReason } from '../supervise/deadline'
import type { RetainedExecutorContext } from '../supervise/retained-executor'
import type { EnvironmentTeardownReceipt } from '../supervise/types'
import { admittedEnvironmentId } from './provider-environment-teardown'

interface ProviderNativeControlState {
  readonly retained: RetainedRunHandle | undefined
  readonly retainedSuperseded: boolean
  readonly currentRun: AgentExactRunControlRef | undefined
  harnessStopped: boolean
  workspacePreservationRequired: boolean
  workspaceRunActive: boolean
  /** When the execution's last provider event arrived (epoch ms): the turn's progress signal. */
  readonly lastEventAt: number | undefined
  cancelledExplicitly(): boolean
}

export function createProviderNativeControl(
  provider: AgentEnvironmentProvider,
  retention: RetainedExecutorContext | undefined,
  managerStop: AbortSignal | undefined,
  state: ProviderNativeControlState,
) {
  let nativeStop:
    | { readonly run: AgentExactRunControlRef; readonly answer: Promise<RetainedNativeStop> }
    | undefined
  const cancelRetainedOnManagerStop = (handle: RetainedRunHandle): void => {
    if (managerStop === undefined) return
    const cancel = (): void => {
      if (state.retained !== handle || !state.workspaceRunActive || state.harnessStopped) return
      void handle
        .cancel({
          operationId: `manager-stop:${randomUUID()}`,
          reason: String(managerStop.reason ?? 'the manager stopped'),
        })
        .catch(() => undefined)
    }
    // Bound to the run's limits: whoever stops the manager runs this in their context.
    const stop = bindRuntimeLimits((): void =>
      managerStop.reason === 'result-accepted'
        ? void armAcceptedResultGrace(() => state.lastEventAt, cancel)
        : cancel(),
    )
    if (managerStop.aborted) stop()
    else managerStop.addEventListener('abort', stop, { once: true })
  }
  /** Stop the native harness of this executor's retained execution, which local observation ending
   *  never stops. Undefined when nothing was dispatched. A turn whose dispatch was not answered
   *  cannot be named: the turn before it is stopped then, so that a release can go on. */
  const stopNativeExecution = (signal?: AbortSignal): Promise<RetainedNativeStop | undefined> => {
    const controlRef =
      state.currentRun ?? state.retained?.controlRef ?? admittedControlRef(retention)
    if (controlRef === undefined) return Promise.resolve(undefined)
    if (nativeStop !== undefined && sameControlCoordinates(nativeStop.run, controlRef))
      return nativeStop.answer
    const handle =
      state.retained !== undefined && sameControlCoordinates(state.retained.controlRef, controlRef)
        ? state.retained
        : undefined
    state.workspacePreservationRequired = true
    const timeout = limitTimeoutSignal(runtimeLimitMs('native-stop-seconds'))
    const answer: Promise<RetainedNativeStop> = stopRetainedNativeExecution({
      now: retention?.now,
      provider,
      controlRef,
      ...(handle === undefined ? {} : { handle }),
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    }).then((stop) => {
      if (stop.effect === 'cancelled' || stop.effect === 'not_live') {
        // A turn dispatched since then is not stopped by this answer.
        if (
          state.currentRun === undefined ||
          sameControlCoordinates(state.currentRun, controlRef)
        ) {
          state.harnessStopped = true
          state.workspacePreservationRequired = false
        }
      } else if (nativeStop?.answer === answer) nativeStop = undefined
      return stop
    })
    nativeStop = { run: controlRef, answer }
    return answer
  }
  /** Stop a retained harness when its turn's deadline or explicit cancellation ends it. */
  const stopEndedHarness = async (signal: AbortSignal): Promise<void> => {
    if (!isDeadlineAbortReason(signal.reason) && !state.cancelledExplicitly()) return
    await stopNativeExecution()
  }
  /**
   * A release that keeps an environment keeps its files, never its running harness. The root has
   * settled and no process will reconcile this execution, so its native process stops before the
   * release records what it kept.
   */
  const withoutRunningHarness =
    (release: (signal: AbortSignal) => Promise<ReadonlyArray<EnvironmentTeardownReceipt>>) =>
    async (signal: AbortSignal): Promise<ReadonlyArray<EnvironmentTeardownReceipt>> => {
      if (state.harnessStopped && nativeStop === undefined) return release(signal)
      const stop = await awaitAbortable(stopNativeExecution(signal), signal).catch(() => undefined)
      const stopped =
        stop === undefined
          ? 'native stop unconfirmed: no exact dispatch or cleanup interrupted'
          : describeRetainedNativeStops([stop])
      const controlRef = state.retained?.controlRef ?? admittedControlRef(retention)
      const environmentId = controlRef?.environmentId ?? admittedEnvironmentId(retention)
      if (environmentId !== undefined && !state.harnessStopped) {
        state.workspacePreservationRequired = true
        return [
          {
            provider: provider.name,
            environmentId,
            destroyed: false,
            detail: stopped,
            permanent: true,
          },
        ]
      }
      const receipts = await release(signal)
      return receipts.map((receipt) => ({
        ...receipt,
        detail: receipt.detail ? `${receipt.detail}; ${stopped}` : stopped,
      }))
    }
  return {
    cancelRetainedOnManagerStop,
    stopNativeExecution,
    stopEndedHarness,
    withoutRunningHarness,
  }
}

/** The exact run the latest durable dispatch names, when dispatch got that far. */
export function admittedControlRef(
  retention: RetainedExecutorContext | undefined,
): AgentExactRunControlRef | undefined {
  for (const admission of [...(retention?.admissions ?? [])].reverse()) {
    if (admission.phase === 'dispatched') return admission.controlRef
  }
  return undefined
}
