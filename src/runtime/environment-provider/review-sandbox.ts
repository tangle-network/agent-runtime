import type { SandboxInstance } from '@tangle-network/sandbox'
import { ValidationError } from '../../errors'
import { environmentLookupDeadline } from '../retained-interactive-lifecycle'
import { runAbortable } from '../supervise/abortable'
import type { RetainedExecutorContext } from '../supervise/retained-executor'
import type { ProviderSeam } from '../supervise/runtime-seams'

/** Stop the exact filesystem while a manager reviews the hand-in. Cold reconstruction with a
 * different incarnation cannot prove that the native conversation store survived. */
export function parkReviewSandbox(
  client: NonNullable<ProviderSeam['reviewSandbox']>,
): NonNullable<RetainedExecutorContext['parkHandIn']> {
  const lookup = (id: string, signal: AbortSignal) => {
    const bound = AbortSignal.any([signal, environmentLookupDeadline()])
    return runAbortable(() => client.get(id, { signal: bound }), bound, 'hand-in sandbox lookup timed out')
  }
  return async (source, previousRun, signal) => {
    const box = await lookup(source.id, signal)
    signal.throwIfAborted()
    const incarnation = box?.filesystemIncarnationId
    if (!box || box.id !== previousRun.environmentId || source.provider !== previousRun.provider ||
      !incarnation || box.status !== 'running' || box.filesystemIncarnationReadiness !== 'ready') {
      throw new ValidationError('the provider did not confirm the hand-in filesystem')
    }
    const createdAt = box.createdAt.getTime()
    const sameSource = (found: SandboxInstance | null): found is SandboxInstance =>
      !!found && found.id === box.id && found.createdAt.getTime() === createdAt &&
      found.filesystemIncarnationId === incarnation
    await box.stop({ wait: true, signal })
    const stopped = await lookup(box.id, signal)
    if (!sameSource(stopped) || stopped.status !== 'stopped')
      throw new ValidationError('Sandbox did not confirm the stopped hand-in')
    return {
      source,
      previousRun,
      async resume(signal) {
        const found = await lookup(box.id, signal)
        signal.throwIfAborted()
        if (!sameSource(found) || found.status !== 'stopped')
          throw new ValidationError('the stopped hand-in is no longer available')
        await found.resume({ signal })
        const running = await lookup(box.id, signal)
        if (!sameSource(running) || running.status !== 'running' ||
          running.filesystemIncarnationReadiness !== 'ready') {
          throw new ValidationError('Sandbox did not resume the original hand-in filesystem')
        }
      },
    }
  }
}
