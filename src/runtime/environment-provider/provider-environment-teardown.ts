import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import {
  assertProvenClose,
  UnprovenCloseError,
  unprovenCloseIsFinal,
  unprovenCloseOf,
} from '../environment-close-answer'
import { environmentGone, environmentMissing } from '../retained-interactive-lifecycle'
import { awaitAbortable } from '../retained-run-binding'
import { releaseTarget } from '../retained-run-start'
import type { TeardownAnswer } from '../supervise/deadline'
import { environmentPlaceOf } from '../supervise/environment-places'
import type { RetainedExecutorContext } from '../supervise/retained-executor'
import type { EnvironmentTeardownReceipt } from '../supervise/types'
import type { ProviderExecutorScope } from './provider-executor-state'
import {
  captureProviderHarnessTranscript,
  holdsUnsavedWholeTranscript,
  persistProviderHarnessTranscript,
  saveTranscriptAgain,
} from './provider-harness-transcript'

/** The environment id the latest durable admission names, when creation got that far. */
export function admittedEnvironmentId(
  retention: RetainedExecutorContext | undefined,
): string | undefined {
  for (const admission of [...(retention?.admissions ?? [])].reverse()) {
    if (admission.phase === 'dispatched') return admission.controlRef.environmentId
    if (admission.phase === 'environment') return admission.environmentId
  }
  return retention?.moneyWait?.keptEnvironment?.environmentId
}

const destroyFailed = (scope: ProviderExecutorScope, error: unknown): string =>
  `providerAsExecutor(${scope.provider.name}): environment.destroy() failed — ${error instanceof Error ? error.message : String(error)}`

/** Destroy the environment once, however many callers ask; a failed attempt may be retried. */
export async function destroyExecutorEnvironment(
  scope: ProviderExecutorScope,
  cleanupSignal?: AbortSignal,
): Promise<TeardownAnswer> {
  const { state } = scope
  // This debt can clear on a later exact status read; do not cache a refusal for it.
  if (state.workspacePreservationRequired)
    return {
      destroyed: false,
      detail: 'native stop unconfirmed; source preserved',
      permanent: true,
    }
  // Before the cached refusal: a transcript that is saved now opens the way for the delete.
  if (state.transcriptPersistenceFailed) await saveTranscriptAgain(scope)
  if (state.workspaceCleanupPromise !== undefined) return await state.workspaceCleanupPromise
  const cleanupPromise = attemptDestroy(scope, cleanupSignal)
  let cleanupReference!: Promise<TeardownAnswer>
  cleanupReference = cleanupPromise.then((result) => {
    // A provider destroy can fail transiently after a verified capture. Keep the snapshot
    // single-flight, but allow a later caller to retry the release. Capture failures and
    // unsettled execution failures stay cached so retries cannot bypass preservation.
    if (
      !result.destroyed &&
      state.workspaceCleanupPromise === cleanupReference &&
      (state.workspacePreservationRequired || !state.sourcePreservationRequired)
    ) {
      state.workspaceCleanupPromise = undefined
    }
    return result
  })
  state.workspaceCleanupPromise = cleanupReference
  return await cleanupReference
}

async function attemptDestroy(
  scope: ProviderExecutorScope,
  cleanupSignal: AbortSignal | undefined,
): Promise<TeardownAnswer> {
  const { state, provider } = scope
  if (state.keptForItsFiles)
    return {
      destroyed: false,
      detail: "kept with its files for the run's owner",
      permanent: true,
    }
  if (
    !state.destroyed &&
    !state.environment &&
    scope.retention?.continued &&
    state.kept &&
    environmentPlaceOf(scope.ctx)?.handBack === undefined
  ) {
    // It ended before it reached the environment it was to go on in. A run that bounds its
    // environments hands that one back to the worker before, whose workspace receipt decides.
    const { environmentId } = state.kept.at
    try {
      const options = cleanupSignal && { signal: cleanupSignal }
      const found = Promise.resolve(provider.get?.(environmentId, options))
      const environment = await awaitAbortable(found, cleanupSignal)
      if (environment === undefined) throw new Error(`it cannot look up ${environmentId}`)
      state.environment = environment ?? undefined
    } catch (error) {
      return { destroyed: false, detail: destroyFailed(scope, error) }
    }
  }
  const target = state.environment
  if (target === undefined) return { destroyed: true }
  await state.fileOutput?.settled()
  // `sourcePreservationRequired` covers the transcript debts too, so the narrower one answers first.
  if (state.transcriptPreservationRequired || state.transcriptPersistenceFailed) {
    return {
      destroyed: false,
      detail: 'provider native transcript retention is incomplete; source environment preserved',
      permanent: true,
    }
  }
  if (state.sourcePreservationRequired) {
    return {
      destroyed: false,
      detail: 'provider source custody is unresolved; environment preserved',
      permanent: true,
    }
  }
  if (state.destroyed) return { destroyed: true }
  const name = { provider: provider.name, id: target.id }
  const isLastAsk = unprovenCloseIsFinal(name)
  try {
    const owner = releaseTarget(state.retained, target)
    // Taken inside the awaited work: an answer that comes after this wait was cut short still counts.
    const closed = Promise.resolve(owner.destroy?.()).then((answer: unknown) =>
      assertProvenClose(name, answer),
    )
    await awaitAbortable(closed, cleanupSignal)
    state.destroyed = true
    return { destroyed: true }
  } catch (error) {
    // Closed, or no longer found, with its agent unproven. An agent that had its time to stop is
    // not asked for again, unless this ask got no answer: a lost connection settles nothing.
    const unproven = unprovenCloseOf(name)
    if (unproven !== undefined) {
      const permanent =
        isLastAsk &&
        (error instanceof UnprovenCloseError ||
          (await environmentMissing(provider, target.id, cleanupSignal)))
      return {
        destroyed: false,
        detail: unproven,
        ...(permanent ? { permanent } : {}),
        stopUnproven: true,
      }
    }
    // An earlier delete may have run on the server with its answer lost; every later delete
    // then fails not-found, so the provider's own lookup is what confirms the environment gone.
    if (await environmentGone(provider, target.id, cleanupSignal)) {
      state.destroyed = true
      return { destroyed: true }
    }
    return { destroyed: false, detail: destroyFailed(scope, error) }
  }
}

/** Release the environment of a retained execution once no process will reconcile it. */
export async function releaseRetainedExecution(
  scope: ProviderExecutorScope,
  signal: AbortSignal | undefined,
): Promise<ReadonlyArray<EnvironmentTeardownReceipt>> {
  const { state, provider, retention } = scope
  scope.controller.abort()
  // `teardown` keeps a pending retained execution alive so a resumed process can reconcile the
  // paid work inside it. The supervisor calls this once no process will: the root has settled.
  if (!state.pending && !state.transcriptPreservationRequired && !state.transcriptPersistenceFailed)
    return []
  const environmentId =
    state.retained?.controlRef.environmentId ??
    state.environment?.id ??
    admittedEnvironmentId(retention)
  // An intent-phase admission names no environment yet; if `create` never returned there is
  // nothing this process can name, and the node stays unconfirmed rather than receipted.
  if (environmentId === undefined) return []
  const receipt = (
    destroyed: boolean,
    detail?: string,
    permanent?: boolean,
  ): EnvironmentTeardownReceipt => ({
    provider: provider.name,
    environmentId,
    destroyed,
    ...(detail === undefined ? {} : { detail }),
    ...(permanent === true ? { permanent } : {}),
  })
  if (state.retainedReleasePromise !== undefined) return await state.retainedReleasePromise
  const releasePromise = releaseReceipts(scope, environmentId, signal, receipt)
  let releaseReference!: Promise<ReadonlyArray<EnvironmentTeardownReceipt>>
  releaseReference = releasePromise.then((receipts) => {
    if (
      state.retainedReleasePromise === releaseReference &&
      !receipts.every((entry) => entry.destroyed) &&
      !state.sourcePreservationRequired
    ) {
      state.retainedReleasePromise = undefined
    }
    return receipts
  })
  state.retainedReleasePromise = releaseReference
  return await releaseReference
}

async function releaseReceipts(
  scope: ProviderExecutorScope,
  environmentId: string,
  signal: AbortSignal | undefined,
  receipt: (destroyed: boolean, detail?: string, permanent?: boolean) => EnvironmentTeardownReceipt,
): Promise<ReadonlyArray<EnvironmentTeardownReceipt>> {
  const { state, provider } = scope
  try {
    const target =
      state.environment ??
      (provider.get === undefined
        ? undefined
        : await awaitAbortable(provider.get(environmentId), signal))
    if (target === undefined) {
      return [
        receipt(
          false,
          `providerAsExecutor(${provider.name}): no environment handle and the provider exposes no get()`,
          true,
        ),
      ]
    }
    // `null` is the provider saying it no longer holds the environment: nothing remains to
    // destroy, which is the same answer `recoverRetainedRun` reads as `not_found`. It says nothing
    // about an agent that the last close left unproven.
    if (target === null) {
      const name = { provider: provider.name, id: environmentId }
      const unproven = unprovenCloseOf(name)
      if (unproven !== undefined) return [receipt(false, unproven, unprovenCloseIsFinal(name))]
      state.pending = false
      state.destroyed = true
      return [receipt(true)]
    }
    if (target.destroy === undefined) {
      return [
        receipt(
          false,
          `providerAsExecutor(${provider.name}): environment exposes no destroy()`,
          true,
        ),
      ]
    }
    if (state.environment === undefined) {
      state.environment = target
      state.resetWorkspace(target)
    }
    await captureBeforeDestroy(scope, target, signal)
    const result = await destroyExecutorEnvironment(scope, signal)
    if (!result.destroyed) return [receipt(false, result.detail, result.permanent)]
    state.pending = false
    return [receipt(true)]
  } catch (error) {
    return [receipt(false, destroyFailed(scope, error))]
  }
}

/**
 * The release is the last moment the box exists. The failure path read this child's session while
 * its box was out of reach: of the 150 dispatched children whose slot never closed on the
 * Discovery fleet of 2026-09-23/24, 105 carry `enumeration-failed`. A box the release can reach
 * is read once more before it is destroyed.
 */
async function captureBeforeDestroy(
  scope: ProviderExecutorScope,
  target: AgentEnvironment,
  signal: AbortSignal | undefined,
): Promise<void> {
  const { state } = scope
  if (holdsUnsavedWholeTranscript(scope)) {
    await persistProviderHarnessTranscript(scope, state.transcriptTask, state.transcriptResult)
    return
  }
  // Only a capture replaces the earlier receipt; a second failure keeps the reason the first one
  // named. One try per executor: the read shares the release's bound, and a retry of a refused
  // destroy must not wait on a box that already failed to answer.
  if (
    (state.harnessTranscript.status === 'unavailable' ||
      state.transcriptPreservationRequired ||
      state.transcriptPersistenceFailed) &&
    !state.releaseReadTried
  ) {
    state.releaseReadTried = true
    const capture = await captureProviderHarnessTranscript(scope, target, signal)
    if (capture.status !== 'unavailable') {
      state.harnessTranscript = capture
      await persistProviderHarnessTranscript(scope, state.transcriptTask, state.transcriptResult)
    }
  }
}
