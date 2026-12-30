import { AsyncLocalStorage } from 'node:async_hooks'
import type { CoordinationTools } from '../../mcp/tools/coordination-contracts'
import type { LeadMessage } from '../../mcp/tools/coordination-events'
import {
  createCancelAcknowledger,
  createSteerAcknowledger,
  pollControlStamp,
  type RootSteer,
} from './driver-control-acknowledgers'
import type { WorkerSteerAcknowledgement } from './run-layout'
import type { Scope } from './types'

type Poll = () => boolean

// Managers share only the wakeup. Every delivery, claim and retry runs in the owning
// manager's context. A new subscriber always gets a pass even on an unchanged inbox.
const polls = new Map<
  string,
  { all: Set<Poll>; busy: Set<Poll>; timer: ReturnType<typeof setInterval> }
>()

function subscribe(dir: string | undefined, steerDir: string | undefined, poll: Poll): () => void {
  const key = JSON.stringify([dir, steerDir])
  let group = polls.get(key)
  if (!group) {
    const all = new Set<Poll>()
    const busy = new Set<Poll>()
    let previous: string | undefined
    const timer = setInterval(() => {
      const stamp = pollControlStamp(dir, steerDir)
      const due = stamp === previous ? busy : all
      previous = stamp
      for (const check of due) {
        if (check() && all.has(check)) busy.add(check)
        else busy.delete(check)
      }
    }, 100)
    timer.unref()
    group = { all, busy, timer }
    polls.set(key, group)
  }
  const check = AsyncLocalStorage.bind(poll)
  group.all.add(check)
  group.busy.add(check)
  return () => {
    group.busy.delete(check)
    if (group.all.delete(check) && !group.all.size) {
      clearInterval(group.timer)
      polls.delete(key)
    }
  }
}

/** Observe durable worker controls while the native harness owns the manager's turn loop. */
export function observeWorkerControls(options: {
  dir?: string
  steerDir?: string
  coord: CoordinationTools
  scope: Scope<unknown>
  signal: AbortSignal
  controlScope: 'run' | 'subtree'
  /** Root's existing inbox only; omitted for every nested manager. */
  deliverRoot?: (message: RootSteer) => boolean
  rootPause?: () => WorkerSteerAcknowledgement['pausedOn']
  rootRefusal?: (messageId: string) => string | undefined
  onError: (error: unknown) => void
}): {
  pass(): Promise<void>
  close(): Promise<void>
  flushRootSteers(): Promise<void>
  pendingRootSteer(message: LeadMessage): boolean
  confirmRootSteerInput(operationId: string, executionId: string): Promise<void>
} {
  const { dir, coord, scope, signal, controlScope, onError } = options
  const steerDir = options.steerDir ?? dir
  const deps = { coord, scope, signal, now: Date.now, ownerId: scope.view.root, controlScope }
  const steers =
    steerDir === undefined
      ? undefined
      : createSteerAcknowledger({
          ...deps,
          dir: steerDir,
          deliverRoot: options.deliverRoot,
          rootPause: options.rootPause,
          rootRefusal: options.rootRefusal,
        })
  const cancellations = dir === undefined ? undefined : createCancelAcknowledger({ ...deps, dir })
  let active = true
  let unsubscribe: (() => void) | undefined
  let steering = false
  let inFlight = Promise.resolve()
  let failure: { error: unknown } | undefined
  let closing: Promise<void> | undefined

  const stop = (): void => {
    active = false
    unsubscribe?.()
    signal.removeEventListener('abort', stop)
  }
  const fail = (error: unknown): void => {
    failure = { error }
    stop()
    onError(error)
  }
  const poll = (visit: 'poll' | 'turn'): void => {
    if (!active) return
    try {
      // Cancellation stays available while an earlier steer awaits durable event capture.
      cancellations?.pass(visit)
      if (steers === undefined || steering) return
      const delivery = steers.pass(visit)
      if (!delivery) return
      steering = true
      inFlight = delivery.catch(fail).finally(() => {
        steering = false
      })
    } catch (error) {
      fail(error)
    }
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  else {
    if (dir !== undefined || steerDir !== undefined) {
      unsubscribe = subscribe(dir, steerDir, () => {
        poll('poll')
        // The run inbox can have queued root input. A subtree can be waiting for capture,
        // settlement or a late descendant death even if no new request is written.
        return controlScope === 'run' || steering || cancellations?.pending() === true
      })
    }
    poll('turn')
  }

  const finish = async (): Promise<void> => {
    stop()
    await inFlight
    try {
      await steers?.pass('final')
      cancellations?.pass('final')
    } finally {
      cancellations?.finish()
    }
    if (failure) throw failure.error
  }
  return {
    // A native turn boundary, before the loop chooses the next wake or pause. Reconciles what
    // live polls applied and admits a steer addressed to the root's own inbox — the one
    // destination still live between turns. A control first seen here is never APPLIED: the
    // live timer owns that while the run continues, and close expires it once the run ends, so
    // an already-finished worker is never retroactively terminated at a boundary.
    async pass() {
      if (!active) return
      try {
        cancellations?.pass('boundary')
        // Root-only admission is synchronous up to its durable claim and inbox delivery. It
        // may run while a worker steer waits for capture; that worker keeps its own inFlight
        // promise so close still joins it after the manager aborts the coordination lifetime.
        await steers?.pass('boundary')
      } catch (error) {
        fail(error)
      }
      if (failure) throw failure.error
    },
    pendingRootSteer: (message) =>
      options.controlScope === 'run' && steers?.pendingRootSteer(message) === true,
    async flushRootSteers() {
      if (active && options.deliverRoot) await steers?.flushRootSteers()
      if (failure) throw failure.error
    },
    async confirmRootSteerInput(operationId, executionId) {
      await steers?.confirmRootSteerInput(operationId, executionId)
    },
    close: () => (closing ??= finish()),
  }
}
