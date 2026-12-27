import { HARNESS_TRANSCRIPT_DENY } from '@tangle-network/harness-sessions'
import {
  type RetainedWorkspacePublication,
  type SandboxInstance,
  SDK_TIMEOUTS,
} from '@tangle-network/sandbox'
import { ValidationError } from '../../errors'
import { environmentLookupDeadline } from '../retained-interactive-lifecycle'
import { runAbortable } from '../supervise/abortable'
import type { StoppedWorkerHandIn } from '../supervise/retained-executor'
import type { ProviderSeam } from '../supervise/runtime-seams'

/** Only the caller's explicitly retained, visible workspace paths can become file evidence. */
export function handInFilePaths(paths: readonly string[] = []): string[] {
  return [
    ...new Set(
      paths.filter(
        (path) =>
          !path.includes('\\') &&
          !HARNESS_TRANSCRIPT_DENY.test(path) &&
          path.split('/').every((part) => part.length > 0 && !part.startsWith('.')),
      ),
    ),
  ]
}

/** Stop the exact filesystem while a manager reviews the hand-in. Cold reconstruction with a
 * different incarnation cannot prove that the native conversation store survived. */
export async function parkReviewSandbox(
  client: NonNullable<ProviderSeam['reviewSandbox']>,
  source: StoppedWorkerHandIn['source'],
  previousRun: StoppedWorkerHandIn['previousRun'],
  parentSignal: AbortSignal,
  paths: string[],
  onPublication?: (publication: RetainedWorkspacePublication) => Promise<void>,
  beforeStop?: (identity: {
    sourceCreatedAt: string
    filesystemIncarnationId: string
  }) => Promise<void>,
): Promise<StoppedWorkerHandIn> {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(SDK_TIMEOUTS.snapshot)])
  const lookup = (id: string, signal: AbortSignal) => {
    const bound = AbortSignal.any([signal, environmentLookupDeadline()])
    return runAbortable(
      () => client.get(id, { signal: bound }),
      bound,
      'hand-in sandbox lookup timed out',
    )
  }
  const box = await lookup(source.id, signal)
  signal.throwIfAborted()
  const incarnation = box?.filesystemIncarnationId
  if (
    !box ||
    box.id !== previousRun.environmentId ||
    source.provider !== previousRun.provider ||
    !incarnation ||
    box.status !== 'running' ||
    box.filesystemIncarnationReadiness !== 'ready'
  ) {
    throw new ValidationError('the provider did not confirm the hand-in filesystem')
  }
  const createdAt = box.createdAt.getTime()
  await beforeStop?.({
    sourceCreatedAt: box.createdAt.toISOString(),
    filesystemIncarnationId: incarnation,
  })
  signal.throwIfAborted()
  const sameSource = (found: SandboxInstance | null): found is SandboxInstance =>
    !!found &&
    found.id === box.id &&
    found.createdAt.getTime() === createdAt &&
    found.filesystemIncarnationId === incarnation
  let publication: RetainedWorkspacePublication | undefined
  if (paths.length > 0) {
    try {
      // The SDK verifies immutable revisions of exact regular files from this incarnation.
      // A role that declared no deliverable paths never exports its working directory.
      const receipt = await runAbortable(
        () => box.stop({ wait: true, signal, retain: { paths, publication: true } }),
        signal,
        'hand-in file publication timed out',
      )
      if (
        receipt.sandboxId === source.id &&
        Date.parse(receipt.sourceCreatedAt) === createdAt &&
        receipt.filesystemIncarnationId === incarnation &&
        receipt.files.length === paths.length &&
        receipt.files.every(
          (file) =>
            paths.includes(file.sourcePath) &&
            file.path === `workspace/files/${file.sourcePath}` &&
            file.sandboxId === source.id &&
            file.runId === receipt.runId &&
            file.workspaceSnapshot === receipt.workspaceSnapshot &&
            file.sourceKind === 'regular' &&
            file.preserved === true &&
            !!file.etag &&
            file.sourceSha256 === file.storedSha256 &&
            file.sourceBytes === file.storedBytes,
        ) &&
        new Set(receipt.files.map((file) => file.sourcePath)).size === paths.length
      )
        publication = receipt
    } catch (error) {
      signal.throwIfAborted()
      // A missing file or lost publication acknowledgement is not a lost workspace.
      // Observe the original source before asking for a plain stop; never recapture.
      const current = await lookup(box.id, signal)
      if (!sameSource(current)) throw error
      if (current.status === 'running')
        await runAbortable(
          () => current.stop({ wait: true, signal }),
          signal,
          'hand-in stop timed out',
        )
      else if (current.status !== 'stopped') throw error
    }
  } else {
    await runAbortable(() => box.stop({ wait: true, signal }), signal, 'hand-in stop timed out')
  }
  // A read of the stopped source can fail after the provider published the actual files.
  // Retain their immutable addresses even when the worker cannot be offered for another turn.
  if (publication) await onPublication?.(publication)
  const stopped = async (signal: AbortSignal) => {
    const found = await lookup(box.id, signal)
    signal.throwIfAborted()
    if (!sameSource(found) || found.status !== 'stopped')
      throw new ValidationError('the original stopped hand-in filesystem is unavailable')
    return found
  }
  await stopped(signal)
  return {
    source,
    previousRun,
    async check(signal) {
      await stopped(signal)
    },
    async resume(signal) {
      const found = await stopped(signal)
      // Sandbox 1.0.1135 has no resume capacity retry. When the pin gains it, pass
      // retry: { capacity: false } here so only the supervisor paces full-region wakes.
      await found.resume({ signal })
      await found.waitFor('running', { signal })
      const running = await lookup(box.id, signal)
      if (
        !sameSource(running) ||
        running.status !== 'running' ||
        running.filesystemIncarnationReadiness !== 'ready'
      ) {
        throw new ValidationError('Sandbox did not resume the original hand-in filesystem')
      }
    },
  }
}
