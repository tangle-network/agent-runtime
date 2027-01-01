/**
 * Named runtime limits: the per-call bounds a run's caller may set, each under one kebab-case name.
 *
 * A caller sets them once per run, as `supervise({ runtimeLimits })` or around any other entry with
 * {@link withRuntimeLimits}; every call the run makes reads its value through this module, so no
 * site needs the run's options. The scope is the run's async context: two runs in one process keep
 * their own limits, and a call made outside every scope reads the default.
 *
 * Values are in the unit the name ends with: `-seconds` (a positive number, fractions allowed),
 * `-attempts` (a positive integer). `null` or an omitted name keeps the default.
 * `'unlimited'` removes the bound: no timer is armed, no attempt count or size is enforced. A
 * finite duration is refused above {@link MAX_LIMIT_SECONDS}, because Node fires a longer timer at
 * once instead of waiting; a longer wait is `'unlimited'`. Peer mail sizes are not here: they are
 * `peerMail.limits`, off unless a run sets them.
 *
 * `-silence-seconds` bounds the time since the call's last progress; `-seconds` alone bounds the
 * whole call, and is used only where the call has no progress signal. Each bound detects a dead
 * call; reaching one retries the call or records the failure, and the run continues by its
 * existing recovery. The registry below owns every default; the constants at each site derive
 * from it.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { ValidationError } from '../errors'

/** One named limit: its default, its unit, and what reaching it does. */
export interface RuntimeLimitSpec {
  readonly name: string
  readonly unit: 'seconds' | 'attempts'
  /** `silence`: time since the call's last progress; `total`: the whole call; `count`: no clock. */
  readonly bound: 'silence' | 'total' | 'count'
  /** Today's value, in `unit`, or `'unlimited'` for a bound that is off unless a caller sets it. */
  readonly default: number | 'unlimited'
  /** What the bound limits and what happens when a call reaches it. */
  readonly description: string
}

const spec = <const Name extends string, const Value extends number | 'unlimited'>(
  name: Name,
  unit: RuntimeLimitSpec['unit'],
  bound: RuntimeLimitSpec['bound'],
  value: Value,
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
      'Reached by an awaited write (journal appends, file writes): the stall is recorded as a ' +
      'process warning and the write keeps waiting; it fails only if the writer errors or exits. ' +
      'Reached by a write that blocks its thread (run lock, reopen): that write fails, because ' +
      'a blocked thread cannot otherwise see a dead writer. Below this limit, ' +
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
    'accepted-result-silence-seconds',
    'seconds',
    'silence',
    300,
    'How long a manager whose result was accepted may go without turn activity (its events, ' +
      'tool calls and output) while it ends its submitting turn. Reached: the harness is ' +
      'cancelled; the accepted result stands. At the root the grace starts at the deadline its ' +
      'caller set, and the run ends with that result.',
  ),
  spec(
    'model-silence-seconds',
    'seconds',
    'silence',
    1800,
    'How long a running turn may go without output from its model while no tool call, subagent or ' +
      'question is open. Where the stream has not shown that it reports a tool call when the call ' +
      'starts, a quiet tool could be taken for a silent model, so `open-tool-silence-seconds` ' +
      'applies instead. Reached: the exact execution is stopped, and ' +
      'after the provider confirms the stop the turn goes on in the same session: a worker ' +
      'continues, up to `same-cause-attempts` silent turns in a row without text or a tool ' +
      'call, and a manager is driven again. A worker that writes a little in every silent turn starts the count again, so ' +
      "only the run's deadline or a cancel ends it. An execution that had already " +
      'ended is settled by its result, never run again. When a Bridge run ended and its result ' +
      'cannot be read, a worker stays pending and a manager is driven again. A stop the provider ' +
      'does not confirm is asked for again. A Bridge ' +
      "backend's `modelSilenceMs` takes precedence. It also bounds a completion that Runtime " +
      'streams from the Router itself, where keepalives are no output: the request is closed and ' +
      'sent again, up to `same-cause-attempts` requests in a row. The closed one may be billed, ' +
      'so its cost is unknown, and under a dollar limit no other is sent.',
  ),
  spec(
    'open-tool-silence-seconds',
    'seconds',
    'silence',
    21_600,
    'How long a running turn may send nothing while a tool call is open that ends by its own ' +
      'work: a command, a file, search or web tool of the harness itself. It catches a tool ' +
      'that hangs while its harness lives on. Any event starts it again, except the pings a ' +
      'Sandbox sends on a timer. A turn with anything else open is never cut: a subagent, a ' +
      'question, a tool of the coordinator or of another MCP server, or a tool Runtime does not ' +
      'know. It also bounds a turn with nothing open while its stream has not shown that it ' +
      'reports a tool call when the call starts: before the first call of a worker, and for a ' +
      'harness that reports a call only at its end. Reached: the ' +
      'exact execution is stopped and the turn goes on in the same session.',
  ),
  spec(
    'retained-status-read-seconds',
    'seconds',
    'total',
    60,
    "One provider status read of a retained execution's observation. " +
      'Reached: the observation records the stop as pending; a later reconciliation resumes it.',
  ),
  spec(
    'finished-result-read-seconds',
    'seconds',
    'total',
    120,
    "After a deadline: asking the provider whether a recovered worker's execution already " +
      'ended, then reading back and checking the result it finished with. Reached: the worker ' +
      'settles at its deadline, and the settlement says a finished result may exist.',
  ),
  spec(
    'retained-tail-replay-silence-seconds',
    'seconds',
    'silence',
    60,
    "How long an exact-tail replay of a retained execution's stream may go without a frame. " +
      'Reached: the replay stops and records the stream as interrupted; reconciliation resumes ' +
      'after the last position read.',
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
    'release-checkpoint-cleanup-silence-seconds',
    'seconds',
    'silence',
    900,
    "How long a release's checkpoint lookups, deletes and fork cleanup may go without " +
      'completing an operation (each journals its outcome). Reached: the work cut short keeps ' +
      'its checkpoint and source.',
  ),
  spec(
    'release-destroy-seconds',
    'seconds',
    'total',
    90,
    "A release's wait for its environment destroys, and the default teardown-confirm window. " +
      'A total bound: one delete reports no progress. Reached: the destroy is recorded ' +
      'unconfirmed and retried within the window.',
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
    "How long one bridge model-route probe's socket may stay silent. Reached on a driver " +
      'turn: the probe asks again, with backoff, until the bridge answers or the turn is ' +
      'aborted, so a slow bridge never costs a driver attempt. Reached on a spawn pre-flight: ' +
      'the spawn is refused as retryable and the manager reads the refusal.',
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
    'sandbox-ready-silence-seconds',
    'seconds',
    'silence',
    600,
    'How long acquiring a sandbox may go without progress toward running (a create answered, ' +
      'the box found, a status change), when the acquire names no readyTimeoutMs. Reached: the ' +
      'acquire fails and the box is destroyed.',
  ),
  spec(
    'funds-hold-seconds',
    'seconds',
    'total',
    'unlimited',
    "How long acquiring a sandbox may wait out its payer's debt. A create refused with HTTP 402 " +
      'that names when a retry can first succeed (retryAfterSeconds, sent with the payer debt) ' +
      'waits that long and creates again, reporting each wait; a waiting run spends nothing. ' +
      'Reached: the acquire fails with the 402. A 402 that names no retry time fails at once.',
  ),
  spec(
    'money-wait-seconds',
    'seconds',
    'total',
    86_400,
    'How long a worker waits for money when its payer could not afford its turn, from the ' +
      'first refusal, also over a restart. Its computer sleeps from the third refusal on, and it ' +
      'tries again after 5 minutes, then at growing pauses up to an hour. Reached: it tries once ' +
      'more, then settles down with its computer kept asleep and its files in it. A worker whose ' +
      'provider cannot let a computer sleep waits like a manager: while another agent of the run ' +
      'is at work, else for `same-cause-attempts` refusals, and for an hour at most, because its ' +
      'computer costs money meanwhile. Its computer and its files are then deleted.',
  ),
  spec(
    'returned-worker-seconds',
    'seconds',
    'total',
    86_400,
    'How long the computer of a finished worker sleeps with its files while its manager can call ' +
      'the worker back. Reached, or once the manager ends: the computer and its files are deleted. ' +
      'The result stays.',
  ),
  spec(
    'same-cause-attempts',
    'attempts',
    'count',
    3,
    'Driver attempts in a row that fail with one unchanged cause and no progress, when the run ' +
      'authors no driverRetry.maxCauseFailures; also silent turns of one worker, silent answers of one Router request, and the timed-out acquires of one sandbox that ' +
      'never appeared. Reached: the node stops repeated-failure (an opted-in root pauses instead). ' +
      'A subscription usage limit never counts: it waits for its seat. A rate limit or placement ' +
      'refusal on a run with a deadline never counts.',
  ),
  spec(
    'same-deterministic-attempts',
    'attempts',
    'count',
    2,
    'Driver attempts in a row that fail with one unchanged deterministic cause (one the same ' +
      'input reproduces) and no progress. Reached: the node stops repeated-failure.',
  ),
  spec(
    'same-pending-attempts',
    'attempts',
    'count',
    2,
    'Reconciliation reads of one pending invocation that fail the same way without progress. ' +
      'Reached: the invocation is abandoned and the next drive starts a new one.',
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
) as {
  readonly [Name in RuntimeLimitName]: Extract<
    (typeof RUNTIME_LIMITS)[number],
    { name: Name }
  >['default']
}

/** A default in milliseconds; `Infinity` for one that is unlimited. */
const defaultMs = (name: RuntimeLimitName): number => {
  const value: number | 'unlimited' = RUNTIME_LIMIT_DEFAULTS[name]
  return value === 'unlimited' ? Number.POSITIVE_INFINITY : value * 1000
}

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
  return fallbackMs ?? defaultMs(name)
}

/** A count or size limit here; `Infinity` when unlimited. @internal */
export function runtimeLimitCount(name: RuntimeLimitName): number {
  const value = configured(name)
  if (value === 'unlimited') return Number.POSITIVE_INFINITY
  const fallback: number | 'unlimited' = RUNTIME_LIMIT_DEFAULTS[name]
  return value ?? (fallback === 'unlimited' ? Number.POSITIVE_INFINITY : fallback)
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
