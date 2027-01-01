import {
  type AgentExactRunControlRef,
  AgentExactRunControlRefSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
  sameAgentRunControlRef,
  workspaceCwdPathForBase,
} from '@tangle-network/agent-interface'
import type { AgentEnvironment } from '@tangle-network/agent-interface/environment-provider'
import { agentHarness } from '../harness-role'
import {
  captureHarnessTranscript,
  environmentNativeSession,
  type HarnessTranscriptCapture,
  harnessTranscriptSettleMs,
} from '../harness-transcript'
import type { RetainedRunHandle } from '../retained-run-types'
import { limitTimeoutSignal, runtimeLimitMs } from '../runtime-limits'
import { runAbortable } from '../supervise/abortable'
import type { RetainedExecutorContext } from '../supervise/retained-executor'
import { detachedSnapshot } from '../supervise/snapshot'
import type { ExecutorResult } from '../supervise/types'
import type { ProviderExecutorScope } from './provider-executor-state'

/**
 * What the provider says about this exact run. `ended` proves that its native session is whole.
 * `unknown` proves nothing: its agent may still run, or the provider could not say.
 */
async function exactRunEnding(
  handle: RetainedRunHandle,
  control: AgentExactRunControlRef,
  signal: AbortSignal,
): Promise<'ended' | 'unknown' | 'unproven'> {
  const { status, controlRef } = await handle.status({ signal })
  if (canonicalCandidateDigest(controlRef) !== canonicalCandidateDigest(control)) return 'unproven'
  if (status === 'unknown') return 'unknown'
  return ['completed', 'failed', 'cancelled'].includes(status ?? '') ? 'ended' : 'unproven'
}

const ENDING_UNKNOWN =
  'The provider does not know how this run ended, and the host gave no proof that its agent stopped'

/** Without a trusted port, read the environment and bind it to the exact admitted dispatch. */
async function readEnvironmentHarnessTranscript(
  scope: ProviderExecutorScope,
  environment: AgentEnvironment,
  sourceSignal?: AbortSignal,
): Promise<HarnessTranscriptCapture> {
  // A turn's abort fires its signal before the turn's failure reads the session, and a box's
  // `exec` refuses an aborted signal at once: record-first-autocorrelation-inequality-20261127a's
  // keeper abort recorded `enumeration-failed` while its box still answered, and the box was
  // destroyed 7 s later. As on the native path, a stopped source reads under its own bound.
  const signal = sourceSignal?.aborted
    ? limitTimeoutSignal(harnessTranscriptSettleMs())
    : sourceSignal
  const handle = scope.state.retained
  const control = AgentExactRunControlRefSchema.safeParse(scope.state.workspaceControlRef)
  // Before the read: a session still being written is evidence, but not a whole one to name.
  const settle = limitTimeoutSignal(runtimeLimitMs('retained-status-read-seconds'))
  const ended =
    handle !== undefined &&
    control.success &&
    scope.profile.harness === 'opencode' &&
    (await runAbortable(
      () => exactRunEnding(handle, control.data, settle),
      settle,
      'Provider run status read stopped',
    ).catch(() => undefined)) === 'ended'
  const fallback = await captureHarnessTranscript(
    environment as Parameters<typeof captureHarnessTranscript>[0],
    scope.profile.harness,
    signal,
  )
  const controlRef = scope.state.workspaceControlRef
  if (fallback.status !== 'captured' || !scope.node || controlRef?.environmentId !== environment.id)
    return fallback
  // Environment-wide bytes have exact dispatch provenance. They name a native session only when the
  // environment's own record does and the whole of it was read.
  const native = ended
    ? await environmentNativeSession(fallback.artifact, controlRef.sessionId, signal)
    : undefined
  const capture = native?.capture ?? fallback
  return detachedSnapshot(
    {
      ...capture,
      artifact: {
        ...capture.artifact,
        source: {
          executionId: scope.state.workspaceExecutionId,
          controlRef,
          node: scope.node,
          environmentId: environment.id,
          profileDigest: canonicalAgentProfileDigest(scope.createProfile),
          providerSessionId: controlRef.sessionId,
          nativeSessionId: native?.nativeSessionId ?? null,
          coverageComplete: native !== undefined,
        },
      },
    },
    'provider environment transcript source',
  )
}

/** Select the existing reader or trusted host port; Scope alone persists its result. */
async function readProviderHarnessTranscript(
  scope: ProviderExecutorScope,
  environment: AgentEnvironment,
  sourceSignal?: AbortSignal,
): Promise<HarnessTranscriptCapture> {
  const capture = scope.options.harnessTranscript
  if (!capture) return readEnvironmentHarnessTranscript(scope, environment, sourceSignal)
  let endingUnknown = false
  const refused = (reason: string): HarnessTranscriptCapture => ({
    status: 'unavailable',
    reason: 'capture-failed',
    skipped: [reason, ...(endingUnknown ? [ENDING_UNKNOWN] : [])].map((why) => ({
      path: scope.executionId,
      reason: why,
    })),
  })
  const handle = scope.state.retained
  // The provider offered no retained run for this execution, so no exact native read exists now
  // or later; `captureProviderHarnessTranscript` owes no custody for this refusal.
  if (!handle) return refused('Native capture requires a retained provider execution')
  const control = AgentExactRunControlRefSchema.safeParse(handle.controlRef)
  const expected = scope.state.workspaceControlRef
  const harness = agentHarness(scope.createProfile.harness)
  if (
    !control.success ||
    !expected ||
    !scope.node ||
    !harness ||
    control.data.provider !== scope.provider.name ||
    environment.provider !== scope.provider.name ||
    control.data.environmentId !== environment.id ||
    control.data.sessionId !== scope.state.providerSessionId ||
    canonicalCandidateDigest(control.data) !== canonicalCandidateDigest(expected)
  )
    return refused(
      'Native capture requires the exact admitted provider, session, execution and Scope identity',
    )
  // A stopped source signal must not discard an already-ended native process's evidence.
  const signal = limitTimeoutSignal(harnessTranscriptSettleMs())
  try {
    return await runAbortable(
      async () => {
        const ending = await exactRunEnding(handle, control.data, signal)
        if (ending === 'unproven')
          return refused('Native capture requires exact terminal provider proof')
        endingUnknown = ending === 'unknown'
        const cwd = workspaceCwdPathForBase(
          scope.options.defaults?.workspace?.cwd,
          'host',
          'provider native capture',
        )
        if (!cwd) return refused('Native capture requires the admitted host working directory')
        const identity = detachedSnapshot(
          {
            sessionId: control.data.sessionId,
            harness,
            profileDigest: canonicalAgentProfileDigest(scope.createProfile),
            cwd,
            node: scope.node,
            runs: [{ runId: control.data.runId, requestDigest: control.data.requestDigest }],
            controlRef: control.data,
          },
          'provider native capture identity',
        )
        const request = Object.freeze({
          ...identity,
          ...(endingUnknown && { ending: 'unknown' as const }),
          signal,
        })
        const result = await capture(request)
        if (result.status === 'unavailable')
          return endingUnknown
            ? {
                ...result,
                skipped: [
                  ...(result.skipped ?? []),
                  { path: scope.executionId, reason: ENDING_UNKNOWN },
                ],
              }
            : result
        const artifact = result.status === 'captured' ? result.artifact : undefined
        const binding = artifact?.binding
        if (
          result.status !== 'captured' ||
          !artifact ||
          artifact.harness !== harness ||
          !binding ||
          (binding.kind !== 'bridge' && binding.kind !== 'provider') ||
          (binding.controlRef !== undefined &&
            !sameAgentRunControlRef(binding.controlRef, control.data)) ||
          binding.sessionId !== request.sessionId ||
          binding.profileDigest !== request.profileDigest ||
          canonicalCandidateDigest(binding.node ?? null) !==
            canonicalCandidateDigest(request.node) ||
          canonicalCandidateDigest(binding.runs) !== canonicalCandidateDigest(request.runs)
        )
          return refused('Native capture returned a different or unsupported execution binding')
        // After an unknown ending only the host's word that the agent stopped makes this record
        // whole; its word that the agent did not stop counts after every ending. The source
        // environment is then kept, as after a refused capture.
        const agentMayRun =
          result.agentStopped === false || (endingUnknown && result.agentStopped !== true)
        return detachedSnapshot(
          {
            ...result,
            ...(agentMayRun && {
              coverageComplete: false,
              missing: [...(result.missing ?? []), 'agent-stop-unproven'],
            }),
            artifact: {
              ...artifact,
              binding: { ...binding, kind: 'provider' as const, controlRef: control.data },
            },
          },
          'provider native capture',
        )
      },
      signal,
      'Provider native capture stopped',
    )
  } catch {
    // A trusted port can close over credentials; its exception text is not public evidence.
    return refused('Trusted provider native capture failed or exceeded its bound')
  }
}

/**
 * Retain failed capture as evidence debt until an exact repair has been persisted. Custody is owed
 * only when a later exact repair could succeed: without a retained provider run, Runtime refuses
 * before any native read and no repair can bind one, so the explicit failure is the whole record.
 */
export async function captureProviderHarnessTranscript(
  scope: ProviderExecutorScope,
  environment: AgentEnvironment,
  signal?: AbortSignal,
): Promise<HarnessTranscriptCapture> {
  const repairable = scope.state.retained !== undefined
  const capture = await readProviderHarnessTranscript(scope, environment, signal)
  if (scope.options.harnessTranscript) {
    scope.state.transcriptPreservationRequired =
      repairable &&
      (capture.status === 'unavailable' ||
        (capture.status === 'captured'
          ? capture.coverageComplete !== true ||
            capture.skippedCount > 0 ||
            !!capture.missing?.length
          : !capture.descriptor.source.coverageComplete ||
            capture.descriptor.skipped.length > 0 ||
            capture.descriptor.missing.length > 0))
  }
  return capture
}

/** A whole copy that could not be saved only needs to be saved again. Another read could come back
 *  incomplete, and must not replace it. */
export function holdsUnsavedWholeTranscript({ state, options }: ProviderExecutorScope): boolean {
  const held = state.harnessTranscript
  if (!state.transcriptPersistenceFailed || held.status === 'unavailable') return false
  return options.harnessTranscript
    ? !state.transcriptPreservationRequired
    : held.status === 'captured' && held.artifact.source?.coverageComplete === true
}

/** A repaired read repays evidence debt only after its exact invocation receipt is durable. */
export async function persistProviderHarnessTranscript(
  scope: ProviderExecutorScope,
  task: unknown,
  result: ExecutorResult<unknown> | undefined,
  retention: RetainedExecutorContext | undefined = scope.retention,
): Promise<void> {
  scope.state.transcriptResult = result
  try {
    await retention?.onHarnessTranscript?.(
      task,
      scope.state.harnessTranscript,
      result,
      scope.trace.source,
    )
    if (retention?.onHarnessTranscript) {
      scope.state.transcriptPersistenceFailed = false
      // A prior cleanup cached its evidence-custody refusal. Only durable repair can reopen it.
      if (!scope.state.sourcePreservationRequired) scope.state.workspaceCleanupPromise = undefined
    }
  } catch (error) {
    scope.state.transcriptPersistenceFailed = true
    throw error
  }
}

/** Save the copy that could not be saved. While that fails, the debt keeps the environment. */
export async function saveTranscriptAgain(scope: ProviderExecutorScope): Promise<void> {
  const { state } = scope
  if (state.harnessTranscript.status === 'unavailable') return
  state.transcriptRepair ??= persistProviderHarnessTranscript(
    scope,
    state.transcriptTask,
    state.transcriptResult,
  )
    .catch(() => undefined)
    .finally(() => {
      state.transcriptRepair = undefined
    })
  await state.transcriptRepair
}
