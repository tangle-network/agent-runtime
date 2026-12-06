import type { DriveHarness } from './supervisor-agent-contracts'
import type { ExecutorContext } from './types'

type Binding = 'bound' | 'unavailable' | 'closed'

/** A provider manager's exact native inbox can bind minutes after its drive starts. The
 * supervisor still owns each admitted message until it chooses native delivery or coordination. */
export class ProviderManagerInbox {
  private held: Array<(binding: Binding) => void> | undefined

  prepare(): void {
    this.held ??= []
  }

  defer(route: (binding: Binding) => void): boolean {
    if (!this.held) return false
    this.held.push(route)
    return true
  }

  finish(binding: Binding): void {
    const held = this.held
    this.held = undefined
    for (const route of held ?? []) route(binding)
  }

  /** A late callback from an ended acquisition cannot release its successor's inbox. */
  forExecutor(): (binding: Binding) => void {
    const held = this.held
    return (binding) => {
      if (held === this.held) this.finish(binding)
    }
  }
}

export const providerManagerInboxes = new WeakMap<DriveHarness, ProviderManagerInbox>()
export const managerInboxBindingSeam = 'runtime.managerInboxBinding'

export function resolveManagerInboxBinding(
  ctx: ExecutorContext,
  binding: 'bound' | 'unavailable',
): void {
  const resolve = ctx.seams[managerInboxBindingSeam]
  if (typeof resolve === 'function') resolve(binding)
}
