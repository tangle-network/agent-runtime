import type { SandboxInstance } from '@tangle-network/sandbox'
import { ValidationError } from '../../errors'
import { environmentLookupDeadline } from '../retained-interactive-lifecycle'
import { runAbortable } from '../supervise/abortable'
import type { StoppedWorkerHandIn } from '../supervise/retained-executor'
import type { ProviderSeam } from '../supervise/runtime-seams'

/** Stop the exact filesystem while a manager reviews the hand-in. Cold reconstruction with a
 * different incarnation cannot prove that the native conversation store survived. */
export async function parkReviewSandbox(
  client: NonNullable<ProviderSeam['reviewSandbox']>,
  source: StoppedWorkerHandIn['source'],
  previousRun: StoppedWorkerHandIn['previousRun'],
  signal: AbortSignal,
): Promise<StoppedWorkerHandIn> {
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
  const sameSource = (found: SandboxInstance | null): found is SandboxInstance =>
    !!found &&
    found.id === box.id &&
    found.createdAt.getTime() === createdAt &&
    found.filesystemIncarnationId === incarnation
  await box.stop({ wait: true, signal })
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
