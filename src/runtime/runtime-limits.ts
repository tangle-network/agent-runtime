/**
 * Named runtime limits: the per-call bounds a run's caller may set, each under one kebab-case name.
 *
 * A caller sets them once per run, as `supervise({ runtimeLimits })` or around any other entry with
 * {@link withRuntimeLimits}; every call the run makes reads its value through this module, so no
 * site needs the run's options. The scope is the run's async context: two runs in one process keep
 * their own limits, and a call made outside every scope reads the default.
 *
 * Values are in the unit the name ends with: `-seconds` (a positive number, fractions allowed),
 * `-attempts` and `-bytes` (a positive integer). `null` or an omitted name keeps the default.
 * `'unlimited'` removes the bound: no timer is armed, no attempt count or size is enforced. A
 * finite duration is refused above {@link MAX_LIMIT_SECONDS}, because Node fires a longer timer at
 * once instead of waiting; a longer wait is `'unlimited'`.
 *
 * `-silence-seconds` bounds the time since the call's last progress; `-seconds` alone bounds the
 * whole call. The registry below owns every default; the constants at each site derive from it.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { ValidationError } from '../errors'

/** One named limit: its default, its unit, and what reaching it does. */
export interface RuntimeLimitSpec {
  readonly name: string
  readonly unit: 'seconds' | 'attempts' | 'bytes'
  /** `silence`: time since the call's last progress; `total`: the whole call; `count`/`size`: no clock. */
  readonly bound: 'silence' | 'total' | 'count' | 'size'
  /** Today's value, in `unit`. */
  readonly default: number
  /** What the bound limits and what happens when a call reaches it. */
  readonly description: string
}

const spec = <const Name extends string>(
  name: Name,
  unit: RuntimeLimitSpec['unit'],
  bound: RuntimeLimitSpec['bound'],
  value: number,
  description: string,
) => Object.freeze({ name, unit, bound, default: value, description })

/** Every runtime limit, in the order a caller would print them. */
export const RUNTIME_LIMITS = Object.freeze([
  spec(
    'durable-writer-silence-seconds',
    'seconds',
    'silence',
    180,
    'How long a run-directory write waits while the durable writer finishes no operation. ' +
      'Reached: that write fails; the writer keeps running. Below this limit, ' +
      'AGENT_RUNTIME_DURABLE_WRITER_STALL_MS still sets the default.',
  ),
  spec(
    'successful-shutdown-seconds',
    'seconds',
    'total',
    5,
    "An executor's teardown grace after its attempt completed, when the scope names none. " +
      'Reached: the teardown is recorded unacknowledged; the completed result stands.',
  ),
  spec(
    'accepted-result-grace-seconds',
    'seconds',
    'total',
    300,
    'How long a manager whose result was accepted has to end its submitting turn before its ' +
      'harness is stopped. Reached: the harness is cancelled; the accepted result stands.',
  ),
  spec(
    'retained-status-read-seconds',
    'seconds',
    'total',
    60,
    "One provider status read, and one exact-tail replay, of a retained execution's observation. " +
      'Reached: the observation records the stop as pending; a later reconciliation resumes it.',
  ),
  spec(
    'native-stop-seconds',
    'seconds',
    'total',
    30,
    "One provider stop of a retained execution's native harness: reconnect, cancel, status read. " +
      'Reached: the stop is unconfirmed and the next stop request asks again.',
  ),
  spec(
    'harness-transcript-settle-seconds',
    'seconds',
    'total',
    360,
    "How long a settle waits for an executor's final transcript, and a stopped source's " +
      'transcript read. Reached: the transcript read records what was kept.',
  ),
  spec(
    'environment-lookup-seconds',
    'seconds',
    'total',
    30,
    'One lookup asking the provider whether it still holds an environment. ' +
      'Reached: the lookup confirms nothing; the teardown stays unconfirmed and is retried.',
  ),
  spec(
    'release-checkpoint-cleanup-seconds',
    'seconds',
    'total',
    900,
    "A release's budget for its checkpoint lookups, deletes and fork cleanup. " +
      'Reached: the work cut short keeps its checkpoint and source.',
  ),
  spec(
    'release-destroy-seconds',
    'seconds',
    'total',
    90,
    "A release's wait for its environment destroys, and the default teardown-confirm window. " +
      'Reached: the destroy is recorded unconfirmed and retried within the window.',
  ),
  spec(
    'workspace-checkpoint-seconds',
    'seconds',
    'total',
    120,
    'One workspace checkpoint: environment lookup, marker write and provider operation. A ' +
      'checkpoint request unanswered for ten times this was never created. Reached: the ' +
      'checkpoint fails and the run continues from the previous one.',
  ),
  spec(
    'bridge-route-probe-silence-seconds',
    'seconds',
    'silence',
    30,
    "How long one bridge model-route probe's socket may stay silent. Reached: the probe " +
      'refuses the spawn or driver turn as retryable; three refusals in a row end the run.',
  ),
  spec(
    'sandbox-transient-attempts',
    'attempts',
    'count',
    5,
    'Attempts for one Sandbox API call that fails on the way to the box (502, 503, a reset). ' +
      'Reached: the call fails with the last error.',
  ),
  spec(
    'sandbox-ready-seconds',
    'seconds',
    'total',
    600,
    'How long acquiring a sandbox waits for it to reach running, cold start included, when ' +
      'the acquire names no readyTimeoutMs. Reached: the acquire fails and the box is destroyed.',
  ),
  spec(
    'peer-mail-body-bytes',
    'bytes',
    'size',
    4_096,
    'Largest peer mail body, in UTF-8 bytes, when peerMail.limits names none. ' +
      'Reached: the send is refused body-too-large; the sender reads the refusal.',
  ),
  spec(
    'peer-mail-subject-bytes',
    'bytes',
    'size',
    200,
    'Largest peer mail subject, in UTF-8 bytes, when peerMail.limits names none. ' +
      'Reached: the send is refused subject-too-large; the sender reads the refusal.',
  ),
] as const)

/** A runtime limit's name. */
export type RuntimeLimitName = (typeof RUNTIME_LIMITS)[number]['name']

/** A limit's value: a number in its unit, `'unlimited'`, or `null` for the default. */
export type RuntimeLimitValue = number | 'unlimited' | null

/** The limits a caller sets for one run; an omitted name keeps its default. */
export type RuntimeLimits = { readonly [Name in RuntimeLimitName]?: RuntimeLimitValue }

/** Longest finite duration a limit accepts: Node's largest timer delay (2**31-1 ms), in seconds. */
export const MAX_LIMIT_SECONDS = Math.floor(2_147_483_647 / 1000)

const specs: ReadonlyMap<string, (typeof RUNTIME_LIMITS)[number]> = new Map(
  RUNTIME_LIMITS.map((limit) => [limit.name, limit]),
)

/** Each limit's default, in its unit, by name. */
export const RUNTIME_LIMIT_DEFAULTS = Object.freeze(
  Object.fromEntries(RUNTIME_LIMITS.map((limit) => [limit.name, limit.default])),
) as { readonly [Name in RuntimeLimitName]: number }

/** Refuse anything that is not a valid {@link RuntimeLimits}, naming the offending name or value. */
export function assertRuntimeLimits(
  limits: unknown,
  context = 'runtimeLimits',
): asserts limits is RuntimeLimits {
  if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) {
    throw new ValidationError(`${context} must be an object of limit names to values`)
  }
  for (const [name, value] of Object.entries(limits)) {
    const limit = specs.get(name)
    if (limit === undefined) {
      throw new ValidationError(
        `${context}: unknown limit ${JSON.stringify(name)}; the limits are ${[...specs.keys()].join(', ')}`,
      )
    }
    if (value === null || value === undefined || value === 'unlimited') continue
    const valid =
      typeof value === 'number' &&
      (limit.unit === 'seconds'
        ? Number.isFinite(value) && value > 0 && value <= MAX_LIMIT_SECONDS && value * 1000 >= 1
        : Number.isSafeInteger(value) && value > 0)
    if (!valid) {
      const expected =
        limit.unit === 'seconds'
          ? `a number of seconds from 0.001 to ${MAX_LIMIT_SECONDS}`
          : `a positive integer of ${limit.unit}`
      throw new ValidationError(
        `${context}: ${name} is ${JSON.stringify(value) ?? String(value)}; expected ${expected}, ` +
          "'unlimited', or null for the default",
      )
    }
  }
}

const scoped = new AsyncLocalStorage<RuntimeLimits>()

/**
 * Run `fn` with `limits` set for every call it makes, sync or async. An enclosing scope's limits
 * apply to the names this one omits. Refuses an invalid value before `fn` runs.
 */
export function withRuntimeLimits<T>(limits: RuntimeLimits | undefined, fn: () => T): T {
  if (limits === undefined) return fn()
  assertRuntimeLimits(limits)
  return scoped.run({ ...scoped.getStore(), ...limits }, fn)
}

/** Every limit in effect here, in its unit; `'unlimited'` where unbounded. */
export function runtimeLimitsInEffect(): {
  readonly [Name in RuntimeLimitName]: number | 'unlimited'
} {
  const store = scoped.getStore()
  return Object.fromEntries(
    RUNTIME_LIMITS.map((limit) => [limit.name, store?.[limit.name] ?? limit.default]),
  ) as { readonly [Name in RuntimeLimitName]: number | 'unlimited' }
}

/**
 * `fn`, bound to the limits in effect where it is bound. An abort listener runs in the context of
 * whoever aborts, so a caller aborting a run's signal from outside it, or another run, would
 * otherwise read the wrong limits in every listener the abort runs. Bind a listener that reads
 * a limit, or starts work that does, where the run registers it. @internal
 */
export function bindRuntimeLimits<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  const bound = scoped.getStore()
  return (...args) =>
    bound === undefined ? scoped.exit(() => fn(...args)) : scoped.run(bound, () => fn(...args))
}

/** The caller's value for `name` here, or undefined when it set none. */
function configured(name: RuntimeLimitName): number | 'unlimited' | undefined {
  return scoped.getStore()?.[name] ?? undefined
}

/** A duration limit in milliseconds here; `Infinity` when unlimited. @internal */
export function runtimeLimitMs(name: RuntimeLimitName, fallbackMs?: number): number {
  const value = configured(name)
  if (value === 'unlimited') return Number.POSITIVE_INFINITY
  if (value !== undefined) return Math.round(value * 1000)
  return fallbackMs ?? RUNTIME_LIMIT_DEFAULTS[name] * 1000
}

/** A count or size limit here; `Infinity` when unlimited. @internal */
export function runtimeLimitCount(name: RuntimeLimitName): number {
  const value = configured(name)
  if (value === 'unlimited') return Number.POSITIVE_INFINITY
  return value ?? RUNTIME_LIMIT_DEFAULTS[name]
}

const never = new AbortController().signal

/** `AbortSignal.timeout(ms)`, or a signal that never aborts when `ms` is unlimited. @internal */
export function limitTimeoutSignal(ms: number): AbortSignal {
  return Number.isFinite(ms) ? AbortSignal.timeout(ms) : never
}

/** `setTimeout(fn, ms)` that arms nothing when `ms` is unlimited; returns its clear. @internal */
export function setLimitTimeout(fn: () => void, ms: number): () => void {
  if (!Number.isFinite(ms)) return () => {}
  const timer = setTimeout(fn, ms)
  return () => clearTimeout(timer)
}
