import { defaultRedactor } from '../../redact'
import { firstOf } from './cut-text'

const maxCauseDepth = 4
const maxMessageLength = 32_768
const maxPartLength = 2_048

/** A persisted failure must explain its wrappers without exporting credentials or unbounded data.
 *  Redaction runs per line so one credential cannot erase the lines around it. */
export function errorText(value: unknown): string {
  let text: string
  try {
    text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  } catch {
    text = '[unprintable rejection]'
  }
  const lines = text.split('\n').map((line) => String(defaultRedactor(line)))
  return firstOf(lines.join('\n'), maxMessageLength)
}

export function errorProperty(
  error: Error,
  field: 'name' | 'message' | 'stack',
): string | undefined {
  try {
    const value = error[field]
    return value === undefined
      ? undefined
      : firstOf(errorText(value), field === 'name' ? 256 : maxMessageLength)
  } catch {
    return `[unreadable error ${field}]`
  }
}

/** An HTTP status carried on a thrown error, read without trusting its getter. Provider SDKs put
 *  one on their own error classes, so this is how a refusal is recognised outside the transport
 *  taxonomy — for the persisted message here, and for the driver's retry verdict. */
export function errorHttpStatus(error: Error): number | undefined {
  try {
    const status: unknown = Reflect.get(error, 'status')
    return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? status
      : undefined
  } catch {
    return undefined
  }
}

/** Whether a thrown error carries an answer that refuses the request, not one that says "not now". */
export function refusedOutright(error: unknown): boolean {
  const status = error instanceof Error ? errorHttpStatus(error) : undefined
  return status !== undefined && status >= 400 && status < 500 && ![408, 425, 429].includes(status)
}

const requestIdPattern = /^[A-Za-z0-9_.:-]{1,200}$/u

/** The upstream request id a provider SDK put on its error (`x-request-id`), read without trusting
 *  its getter. A value outside the response-header shape is not an id and is never printed. */
export function errorRequestId(error: object): string | undefined {
  try {
    const id: unknown = Reflect.get(error, 'requestId')
    return typeof id === 'string' && requestIdPattern.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

/** The wait a refusal asked for (`Retry-After`, or the body's `retryAfterMs`), in milliseconds. */
export function errorRetryAfterMs(error: object): number | undefined {
  try {
    const ms: unknown = Reflect.get(error, 'retryAfterMs')
    return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : undefined
  } catch {
    return undefined
  }
}

function errorCode(error: object): string | undefined {
  for (const field of ['code', 'catalogCode']) {
    try {
      const code: unknown = Reflect.get(error, field)
      if (typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/u.test(code)) return code
    } catch {
      // An accessor that throws names no code.
    }
  }
  return undefined
}

/** What one call across an external boundary (a Sandbox create or resume) answered. `refused`
 *  carries the response the call got; `timed-out` carries the last response the client saw before
 *  the bound, when it surfaced one. `error` is the redacted message chain. */
export interface BoundaryAttempt {
  readonly attempt: number
  readonly outcome: 'refused' | 'timed-out'
  readonly elapsedMs: number
  readonly status?: number
  readonly code?: string
  readonly requestId?: string
  readonly retryAfterMs?: number
  readonly error?: string
}

/** One attempt's typed outcome, read from the first link of `cause` that answered over HTTP. */
export function boundaryAttempt(
  attempt: number,
  outcome: BoundaryAttempt['outcome'],
  elapsedMs: number,
  cause: unknown,
): BoundaryAttempt {
  const links = cause === undefined ? [] : causeChain(cause)
  const answered = links.find(
    (link) => link instanceof Error && errorHttpStatus(link) !== undefined,
  )
  const source = answered ?? links[0]
  const status = answered instanceof Error ? errorHttpStatus(answered) : undefined
  const code = source === undefined ? undefined : errorCode(source)
  const requestId = links.map(errorRequestId).find((id) => id !== undefined)
  const retryAfterMs = links.map(errorRetryAfterMs).find((ms) => ms !== undefined)
  return {
    attempt,
    outcome,
    elapsedMs: Math.max(0, Math.round(elapsedMs)),
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(cause === undefined ? {} : { error: firstOf(errMessage(cause), maxPartLength) }),
  }
}

/** One line per attempt, for a message or a journal detail. */
export function boundaryAttemptLine(record: BoundaryAttempt): string {
  const answer = [
    record.status === undefined ? undefined : `HTTP ${record.status}`,
    record.code,
    record.requestId === undefined ? undefined : `request ${record.requestId}`,
    record.retryAfterMs === undefined ? undefined : `retry-after ${record.retryAfterMs} ms`,
  ].filter((part) => part !== undefined)
  const head = `attempt ${record.attempt} ${record.outcome} after ${record.elapsedMs} ms`
  return answer.length === 0
    ? `${head} with no response surfaced`
    : `${head} (${answer.join(', ')})`
}

/** Shared by child settlements, driver attempts, and the final no-winner result. */
export function errMessage(error: unknown): string {
  const parts: string[] = []
  const seen = new Set<Error>()
  let current = error
  for (let depth = 0; depth <= maxCauseDepth; depth += 1) {
    try {
      if (!(current instanceof Error)) {
        parts.push(firstOf(errorText(current), maxPartLength))
        break
      }
      if (seen.has(current)) {
        parts.push('[circular]')
        break
      }
      seen.add(current)
      const status = errorHttpStatus(current)
      const requestId = errorRequestId(current)
      const message =
        (status === undefined ? '' : `HTTP ${status}: `) +
        (errorProperty(current, 'message') ?? '') +
        (requestId === undefined ? '' : ` [request ${requestId}]`)
      // An AggregateError's members carry its evidence: name each, one level deep.
      const members: unknown = Reflect.get(current, 'errors')
      const named = Array.isArray(members)
        ? ` [${members.map((m) => (m instanceof Error ? `${errorProperty(m, 'name')}: ${errorProperty(m, 'message')}` : errorText(m))).join('; ')}]`
        : ''
      const part = depth === 0 ? message : `${errorProperty(current, 'name')}: ${message}`
      parts.push(firstOf(`${part}${named}`, maxPartLength))
      current = current.cause
      if (current === undefined || current === null) break
      if (depth === maxCauseDepth) parts.push('[cause chain truncated]')
    } catch {
      parts.push('[unreadable error cause]')
      break
    }
  }
  return firstOf(parts.join(': caused by '), maxMessageLength)
}

/** The error and its causes (`cause`, and `errors` members), bounded and cycle-safe. */
export function causeChain(error: unknown): object[] {
  const chain: object[] = []
  const queue: unknown[] = [error]
  while (queue.length > 0 && chain.length < 12) {
    const value = queue.shift()
    if (typeof value !== 'object' || value === null || chain.includes(value)) continue
    chain.push(value)
    try {
      const errors: unknown = Reflect.get(value, 'errors')
      if (Array.isArray(errors)) queue.push(...errors)
      queue.push(Reflect.get(value, 'cause'))
    } catch {
      // A cause that cannot be read ends this branch of the walk.
    }
  }
  return chain
}

/**
 * Errors Runtime rethrew while the box of the environment that failed still stands: it kept the
 * environment, or its destroy failed. A provider marks its own such errors with `cleanupHandle`.
 */
const standingBoxErrors = new WeakSet<object>()

/** Record that `error` leaves its environment's box standing (see above), and return it. */
export function markBoxStanding<T>(error: T): T {
  if (typeof error === 'object' && error !== null) standingBoxErrors.add(error)
  return error
}

/** True for an error recorded by {@link markBoxStanding}. */
export const leavesBoxStanding = (value: object): boolean => standingBoxErrors.has(value)

/** The upstream request's W3C trace ID, when the provider supplied one. */
export const providerTraceIdPattern = /^(?!0{32}$)[0-9a-f]{32}$/u

export function providerTraceId(links: readonly object[]): string | undefined {
  for (const link of links) {
    try {
      const id: unknown = Reflect.get(link, 'traceId')
      if (typeof id === 'string' && providerTraceIdPattern.test(id)) return id
    } catch {
      // A provider accessor may throw. A nested cause can still carry a usable ID.
    }
  }
  return undefined
}

const maxStackFrames = 40

/** The deepest cause's stack that has one, redacted and bounded to {@link maxStackFrames} frames,
 *  so a failure the messages alone cannot place still names its throw site (#2347). Outer
 *  wrappers' stacks are skipped: they restate the wrap site the record's own fields name. */
export function errorStack(links: readonly object[]): string | undefined {
  let found: string | undefined
  for (const value of links) {
    if (!(value instanceof Error)) continue
    const stack = errorProperty(value, 'stack')
    if (stack !== undefined && stack !== '[unreadable error stack]') found = stack
  }
  return found === undefined ? undefined : found.split('\n').slice(0, maxStackFrames).join('\n')
}
