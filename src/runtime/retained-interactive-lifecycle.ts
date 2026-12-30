import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { assertProvenClose, unprovenCloseOf } from './environment-close-answer'
import { awaitAbortable } from './retained-run-binding'
import { limitTimeoutSignal, runtimeLimitMs } from './runtime-limits'
import { abortError } from './util'

const INTERACTIVE_CLEANUP_TIMEOUT_MS = 30_000
/** Bound on one lookup that asks the provider whether it still holds an environment:
 *  the run's `environment-lookup-seconds`; never aborts when unlimited. */
export function environmentLookupDeadline(): AbortSignal {
  return limitTimeoutSignal(runtimeLimitMs('environment-lookup-seconds'))
}

/**
 * Whether the provider no longer holds `environmentId`, asked after a destroy failed.
 *
 * A delete that ran on the server but whose answer was lost, or that a cancel aborted in flight,
 * fails on every later delete with not-found: the Tangle SDK throws `NotFoundError` on a 404. A
 * retry that only re-sends the delete then never confirms, and names for a sweeper an environment
 * that no longer exists. The provider's lookup is the confirmation left: `get` answering `null`
 * means the environment is gone, the same rule a retained release applies. A lookup that fails,
 * times out or finds the environment confirms nothing. Nor does `null` after a close that left an
 * agent unproven: the environment is gone, its agent may not be.
 */
export async function environmentGone(
  provider: Pick<AgentEnvironmentProvider, 'get' | 'name'>,
  environmentId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (unprovenCloseOf({ provider: provider.name, id: environmentId }) !== undefined) return false
  return await environmentMissing(provider, environmentId, signal)
}

/** Whether the provider's lookup says it no longer holds the environment, whatever its agent does. */
export async function environmentMissing(
  provider: { get?: (id: string) => Promise<unknown> },
  environmentId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (provider.get === undefined) return false
  const bound = environmentLookupDeadline()
  try {
    const found = await awaitAbortable(
      Promise.resolve().then(() => provider.get!(environmentId)),
      signal === undefined ? bound : AbortSignal.any([signal, bound]),
    )
    return found === null
  } catch {
    return false
  }
}

/** Create one environment while retaining ownership if cancellation wins the race. */
export async function createInteractiveEnvironment(
  create: () => Promise<AgentEnvironment>,
  signal?: AbortSignal,
): Promise<AgentEnvironment> {
  if (signal?.aborted) throw abortError(signal.reason)
  const creation = Promise.resolve().then(create)
  if (signal === undefined) return creation

  return new Promise<AgentEnvironment>((resolve, reject) => {
    let owner: 'pending' | 'caller' | 'runtime' = 'pending'
    const removeAbortListener = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      if (owner !== 'pending') return
      owner = 'runtime'
      removeAbortListener()
      disposeInteractiveEnvironment(creation, signal.reason)
      reject(abortError(signal.reason))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    creation.then(
      (environment) => {
        if (owner !== 'pending') return
        owner = 'caller'
        removeAbortListener()
        resolve(environment)
      },
      (error) => {
        if (owner !== 'pending') return
        owner = 'runtime'
        removeAbortListener()
        reject(error)
      },
    )
  })
}

/** Start one process while destroying its unreturned environment on cancellation. */
export async function startInteractiveProcess<T>(
  environment: AgentEnvironment,
  start: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    disposeInteractiveEnvironment(Promise.resolve(environment), signal.reason)
    throw abortError(signal.reason)
  }
  const pending = Promise.resolve().then(start)
  if (signal === undefined) return pending

  return new Promise<T>((resolve, reject) => {
    let owner: 'pending' | 'caller' | 'runtime' = 'pending'
    const removeAbortListener = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      if (owner !== 'pending') return
      owner = 'runtime'
      removeAbortListener()
      disposeInteractiveEnvironment(Promise.resolve(environment), signal.reason)
      reject(abortError(signal.reason))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (result) => {
        if (owner !== 'pending') return
        owner = 'caller'
        removeAbortListener()
        resolve(result)
      },
      (error) => {
        if (owner !== 'pending') return
        owner = 'runtime'
        removeAbortListener()
        reject(error)
      },
    )
  })
}

/** Destroy an environment with fresh, bounded cleanup authority. */
export async function destroyInteractiveEnvironment(environment: AgentEnvironment): Promise<void> {
  if (!environment.destroy) {
    throw new Error(`provider environment "${environment.id}" does not expose destroy()`)
  }

  const controller = new AbortController()
  const timeout = new Error('interactive environment cleanup timed out')
  let timer: ReturnType<typeof setTimeout> | undefined
  const destruction = Promise.resolve()
    .then(() => environment.destroy?.({ signal: controller.signal }))
    .then((answer) => assertProvenClose(environment, answer))
  void destruction.catch(() => undefined)
  try {
    await Promise.race([
      destruction,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort(timeout)
          reject(timeout)
        }, INTERACTIVE_CLEANUP_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function disposeInteractiveEnvironment(
  environment: Promise<AgentEnvironment>,
  abortReason: unknown,
): void {
  void environment
    .then(
      (value) => (value.creation === 'created' ? destroyInteractiveEnvironment(value) : undefined),
      () => undefined,
    )
    .catch((cleanupError: unknown) => {
      const reason = abortReason instanceof Error ? abortReason : new Error(String(abortReason))
      const failure = new AggregateError(
        [reason, cleanupError],
        'cancelled interactive environment cleanup failed',
      )
      process.emitWarning(failure, {
        code: 'AGENT_RUNTIME_INTERACTIVE_CLEANUP_FAILED',
      })
    })
}
