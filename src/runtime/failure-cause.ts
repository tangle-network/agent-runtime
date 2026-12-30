import { z } from 'zod'
import { AgentEvalError, BackendTransportError } from '../errors'
import { ReservationWaitRefused } from './supervise/budget'
import { isCredentialRefusal } from './supervise/credential-refusal'
import { firstOf } from './supervise/cut-text'
import {
  causeChain,
  errMessage,
  providerTraceId,
  providerTraceIdPattern,
} from './supervise/error-message'
import {
  PLATFORM_FAILURE_CODES,
  runtimeFailureRemediationSchema,
  turnFailureOf,
  turnFailurePolicy,
  turnRemediationOf,
} from './supervise/executor-outcome'
import {
  classifyRetainedPendingCause,
  isPartialProvision,
  isPlatformPredispatchRefusal,
  provesNothingCreated,
  RetainedExecutionPendingError,
  type RetainedPendingCause,
  TRANSPORT_ERROR_CODES,
} from './supervise/retained-executor'
import {
  UNAVAILABLE_CODES,
  UNAVAILABLE_STATUSES,
  unaffordableSignal,
} from './supervise/upstream-unavailable'

const MAX_CAUSE_CHARS = 2_048
const MACHINE_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u

/**
 * Who must act before the same work can succeed.
 *
 * - `provider`: the execution provider holds the answer — reconcile the admitted execution, or
 *   repair the reader or provider that broke its contract.
 * - `platform`: infrastructure or an upstream model service failed or is out of capacity.
 * - `runtime`: Runtime could not reconstruct work it owns.
 * - `work`: the agent's own work failed.
 * - `caller`: the request, its credential, its budget, its deadline, or its cancellation decided
 *   the outcome.
 * - `unknown`: nothing structural attributes the failure.
 * @stable
 */
export type RuntimeFailureOwner = RuntimeFailureCause['owner']

/** Stable failure codes. A consumer branches on these, never on `cause` text. @stable */
export type RuntimeFailureCode = RuntimeFailureCause['code']

export { runtimeFailureRemediationSchema }

/** @internal Validate Runtime-owned failure values on observation transports. */
export const runtimeFailureCauseSchema = z
  .object({
    code: z.enum([
      'aborted',
      'deadline-exceeded',
      'budget-exhausted',
      'credential-refused',
      'request-rejected',
      'upstream-unavailable',
      'transport',
      'provider-contract',
      'retained-unobservable',
      'nested-recovery',
      'platform',
      'work-failed',
      'unknown',
    ]),
    owner: z.enum(['provider', 'platform', 'runtime', 'work', 'caller', 'unknown']),
    cause: z.string().max(MAX_CAUSE_CHARS),
    /** The upstream or provider machine code the failure carried, when it carried one. */
    providerCode: z.string().regex(MACHINE_CODE_PATTERN).optional(),
    /** The upstream request's trace ID, copied from the provider error. */
    providerTraceId: z.string().regex(providerTraceIdPattern).optional(),
    /** The HTTP status the provider's typed error carried with that code. */
    providerStatus: z.number().int().min(100).max(599).optional(),
    /** The provider's typed retry-after hint, in milliseconds. A hint, never an automatic retry. */
    retryAfterMs: z.number().int().nonnegative().optional(),
    remediation: runtimeFailureRemediationSchema.readonly().optional(),
  })
  .readonly()
/**
 * A terminal failure as values, carried on final and settled events beside their existing
 * `reason` and `error` fields.
 *
 * `code` and `owner` are read from the failure's structure — its class, machine code, HTTP status
 * and cause chain, the caller's signal and deadline, or the settlement's typed fields — never from
 * message text. `cause` is the redacted, bounded cause chain for people; it is not a contract.
 * @stable
 * @useDeclaredType
 */
export type RuntimeFailureCause = z.infer<typeof runtimeFailureCauseSchema>

const retainedFailures: Record<RetainedPendingCause, Classified> = {
  unobservable: { code: 'retained-unobservable', owner: 'provider' },
  'provider-contract': { code: 'provider-contract', owner: 'provider' },
  'request-rejected': { code: 'request-rejected', owner: 'caller' },
  transport: { code: 'transport', owner: 'platform' },
  'nested-recovery': { code: 'nested-recovery', owner: 'runtime' },
}

function read(value: object, key: string): unknown {
  try {
    return Reflect.get(value, key)
  } catch {
    return undefined
  }
}

/** What the caller knows about how a failed operation ended. */
export interface RuntimeFailureContext {
  /** The caller's own signal. Aborted means the caller cancelled. */
  readonly signal?: AbortSignal
  /** The operation's own deadline expired before the caller cancelled it. */
  readonly deadlineExpired?: boolean
}

type Classified = { code: RuntimeFailureCode; owner: RuntimeFailureOwner }

const UNATTRIBUTED: Classified = { code: 'unknown', owner: 'unknown' }

/**
 * Sandbox's error-catalog codes a harness turn carries (agent-container
 * packages/runtime-contracts/src/error-catalog.ts), each more exact than its HTTP status. An egress
 * policy refusal is the platform refusing the box's own request: four Discovery roots ended on it
 * when their boxes outlived a six-hour proxy secret grant (2026-11-25..27), and as a 403 it read as
 * a refused credential. An allowlist refusal is the caller's egress policy. A lost transport is the
 * platform's, and a prompt longer than the model's window, or a request the provider's safeguards
 * flagged, is the agent's own context.
 */
const SANDBOX_HARNESS_FAILURES: Readonly<Record<string, Classified>> = {
  EGRESS_REQUEST_REFUSED: { code: 'request-rejected', owner: 'platform' },
  EGRESS_DOMAIN_NOT_ALLOWED: { code: 'request-rejected', owner: 'caller' },
  TRANSPORT_LOST: { code: 'transport', owner: 'platform' },
  context_length_exceeded: { code: 'request-rejected', owner: 'work' },
  model_request_flagged: { code: 'request-rejected', owner: 'work' },
}

/** One link's own structure: budget refusal, credential refusal, machine code, HTTP status. */
function structuralFailure(link: object): Classified | undefined {
  if (link instanceof ReservationWaitRefused || read(link, 'reason') === 'budget-exhausted') {
    return { code: 'budget-exhausted', owner: 'caller' }
  }
  const code = upstreamMachineCode([link])
  if (typeof code === 'string' && Object.hasOwn(SANDBOX_HARNESS_FAILURES, code))
    return SANDBOX_HARNESS_FAILURES[code]
  if (isCredentialRefusal(link) || code === 'SEAT_NOT_LOGGED_IN')
    return { code: 'credential-refused', owner: 'caller' }
  const status = read(link, 'status') ?? read(link, 'statusCode')
  if (code === 'MODEL_NOT_FOUND') return { code: 'request-rejected', owner: 'caller' }
  if (typeof code === 'string' && UNAVAILABLE_CODES.has(code.toLowerCase())) {
    return { code: 'upstream-unavailable', owner: 'platform' }
  }
  if (typeof status === 'number' && Number.isInteger(status)) {
    if (UNAVAILABLE_STATUSES.has(status)) return { code: 'upstream-unavailable', owner: 'platform' }
    if (status >= 500 || status === 0 || status === 408)
      return { code: 'transport', owner: 'platform' }
    if (status === 401 || status === 403) return { code: 'credential-refused', owner: 'caller' }
    if (status >= 400) return { code: 'request-rejected', owner: 'caller' }
  }
  if (typeof code === 'string' && TRANSPORT_ERROR_CODES.has(code)) {
    return { code: 'transport', owner: 'platform' }
  }
  if (typeof code === 'string' && PLATFORM_FAILURE_CODES.has(code.toLowerCase())) {
    return { code: 'platform', owner: 'platform' }
  }
  const name = read(link, 'name')
  if (name === 'NetworkError' || name === 'ServerError')
    return { code: 'transport', owner: 'platform' }
  return undefined
}

/** @internal The same machine-code validation used by public failure values. */
export function runtimeProviderCode(value: unknown): string | undefined {
  return typeof value === 'string' && MACHINE_CODE_PATTERN.test(value) ? value : undefined
}

/**
 * Runtime's and agent-eval's own errors carry their own codes (`validation` on every give-up), never
 * an upstream's; a Bridge transport error carries the upstream's. Four Discovery roots reported
 * `providerCode: validation` from the give-up's own wrapper (2026-11-25..28).
 */
function ownErrorCode(link: object): boolean {
  return link instanceof AgentEvalError && !(link instanceof BackendTransportError)
}

function upstreamMachineCode(links: readonly object[]): string | undefined {
  const typed = links.map(turnFailureOf).find((value) => value !== undefined)
  if (typed) return runtimeProviderCode(typed.code)
  const upstream = links.filter((link) => !ownErrorCode(link))
  return ['upstreamCode', 'errorCode', 'code']
    .flatMap((field) => upstream.map((link) => runtimeProviderCode(read(link, field))))
    .find((code) => code !== undefined)
}

/** The typed HTTP status and retry-after of the link carrying the provider's code. */
function upstreamResponse(
  links: readonly object[],
  providerCode: string | undefined,
): Pick<RuntimeFailureCause, 'providerStatus' | 'retryAfterMs'> {
  const typed = links.map(turnFailureOf).find((value) => value !== undefined)
  if (typed?.retryAfterMs !== undefined) return { retryAfterMs: typed.retryAfterMs }
  const link = links.find(
    (each) =>
      !ownErrorCode(each) &&
      ['upstreamCode', 'errorCode', 'code'].some((field) => read(each, field) === providerCode),
  )
  if (providerCode === undefined || link === undefined) return {}
  const status = read(link, 'status') ?? read(link, 'statusCode')
  const retryAfterMs = read(link, 'retryAfterMs')
  return {
    ...(Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599
      ? { providerStatus: status as number }
      : {}),
    ...(Number.isInteger(retryAfterMs) && (retryAfterMs as number) >= 0
      ? { retryAfterMs: retryAfterMs as number }
      : {}),
  }
}

/**
 * Classify a thrown failure. Pass the caller's signal so a cancellation the caller asked for is
 * attributed to the caller even when the provider surfaced it as an ordinary error, and say when
 * the operation's own deadline expired so a blown deadline is never reported as a cancellation.
 */
export function runtimeFailureCause(
  error: unknown,
  context: RuntimeFailureContext = {},
): RuntimeFailureCause {
  const cause = firstOf(errMessage(error), MAX_CAUSE_CHARS)
  const caller = context.signal?.aborted
    ? 'aborted'
    : context.deadlineExpired
      ? 'deadline-exceeded'
      : undefined
  try {
    const links = causeChain(error)
    // Prefer an upstream diagnosis across the whole chain over a wrapper's generic code.
    const providerCode = upstreamMachineCode(links)
    const traceId = providerTraceId(links)
    const upstream = links.find(
      (link) =>
        link instanceof BackendTransportError &&
        link.backend === 'bridge' &&
        link.status === 403 &&
        link.upstreamCode === 'subscription_required' &&
        link.providerDispatch === 'not_started',
    ) as BackendTransportError | undefined
    // Runtime's own Bridge transport, or a provider that reported the Bridge's structured remedy.
    const remedy = runtimeFailureRemediationSchema
      .readonly()
      .safeParse(upstream?.remediation ?? turnRemediationOf(error))
    const failure = ({ code, owner }: Classified): RuntimeFailureCause => ({
      code,
      owner,
      cause,
      ...(providerCode === undefined ? {} : { providerCode }),
      ...(traceId === undefined ? {} : { providerTraceId: traceId }),
      ...upstreamResponse(links, providerCode),
      ...(code === 'credential-refused' &&
      providerCode === 'subscription_required' &&
      remedy.success
        ? { remediation: remedy.data }
        : {}),
    })
    if (caller !== undefined) return failure({ code: caller, owner: 'caller' })
    for (const link of links) {
      if (
        link instanceof RetainedExecutionPendingError &&
        link.pendingCause === 'provider-contract'
      )
        return failure(retainedFailures['provider-contract'])
      if (read(link, 'name') === 'RetainedRunProviderContractError')
        return failure(retainedFailures[classifyRetainedPendingCause(link)])
    }
    const typed =
      error instanceof AgentEvalError && !(error instanceof BackendTransportError)
        ? undefined
        : turnFailureOf(error)
    if (unaffordableSignal(error) !== undefined)
      return failure({ code: 'budget-exhausted', owner: 'caller' })
    if (typed) return failure(turnFailurePolicy(typed))
    // Without the caller's signal, an AbortError is the only evidence of a cancellation. With it,
    // an AbortError the caller did not ask for is some other party's abort, classified below.
    if (context.signal === undefined && links.some((link) => read(link, 'name') === 'AbortError')) {
      return failure({ code: 'aborted', owner: 'caller' })
    }
    for (const link of links) {
      // A retained execution names why it has no accepted result as a value; a provider contract
      // error is classified the way the retained settlement classifies it.
      if (link instanceof RetainedExecutionPendingError) {
        // Admission is terminal for accounting. The provider also identifies which
        // credential to fix, even when the refusal came before the event stream.
        const rejected = link.cause
        if (
          link.pendingCause === 'request-rejected' &&
          link.phase === 'admission' &&
          rejected instanceof Error &&
          read(rejected, 'errorCode') === 'subscription_required' &&
          read(rejected, 'status') === 403 &&
          read(rejected, 'providerDispatch') === 'not_started'
        )
          return failure({ code: 'credential-refused', owner: 'caller' })
        // A named platform refusal before dispatch, a box the platform could not finish
        // provisioning, or one it proved it never made: nothing ran, and the platform must act.
        if (
          link.pendingCause === 'request-rejected' &&
          links.some(
            (each) =>
              isPlatformPredispatchRefusal(each) ||
              isPartialProvision(each) ||
              (provesNothingCreated(each) && Number(read(each, 'status')) >= 500),
          )
        )
          return failure({ code: 'request-rejected', owner: 'platform' })
        return failure(retainedFailures[link.pendingCause])
      }
      if (read(link, 'name') === 'RetainedRunProviderContractError') {
        return failure(retainedFailures[classifyRetainedPendingCause(link)])
      }
    }
    for (const link of links) {
      const classified = structuralFailure(link)
      if (classified !== undefined) return failure(classified)
    }
    return failure(UNATTRIBUTED)
  } catch {
    // Foreign arrays, proxies and prototype checks cannot replace the original rejection.
    return { ...(caller === undefined ? UNATTRIBUTED : { code: caller, owner: 'caller' }), cause }
  }
}

/**
 * Classify a failure the execution reported without throwing — a Sandbox outcome or executor
 * envelope with `success: false` — from its machine code and HTTP status. A harness that reports
 * a failure with neither does not say who must act, so it is `unknown`, never the work's fault.
 */
export function reportedFailureCause(outcome: {
  readonly error?: string
  readonly errorCode?: string
  readonly statusCode?: number
  readonly failure?: import('@tangle-network/agent-interface/environment-provider').AgentTurnFailure
  readonly remediation?: RuntimeFailureCause['remediation']
}): RuntimeFailureCause {
  return runtimeFailureCause(
    Object.assign(new Error(outcome.error ?? 'execution reported a failure'), {
      errorCode: outcome.errorCode,
      statusCode: outcome.statusCode,
      failure: outcome.failure,
      remediation: outcome.remediation,
    }),
  )
}

/**
 * Classify a down settlement from the typed facts Runtime recorded while the cause was still a
 * value: the retained cause, the failure classified where the executor threw, then `infra: false`,
 * the throw path's statement that the work itself failed. `infra: true` is not an owner: Runtime
 * also sets it for cancellations, budget reconcile faults and validation errors, and from the
 * platform's failure messages, so a settlement with nothing else typed is `unknown`.
 */
export function settlementFailureCause(down: {
  readonly reason: string
  readonly infra?: boolean
  readonly retainedPendingCause?: RetainedPendingCause
  readonly failure?: RuntimeFailureCause
}): RuntimeFailureCause {
  const cause = firstOf(errMessage(down.reason), MAX_CAUSE_CHARS)
  const providerEvidence = {
    ...(down.failure?.providerCode === undefined
      ? {}
      : { providerCode: down.failure.providerCode }),
    ...(down.failure?.providerTraceId === undefined
      ? {}
      : { providerTraceId: down.failure.providerTraceId }),
  }
  if (down.retainedPendingCause !== undefined) {
    const retained = retainedFailures[down.retainedPendingCause]
    // The failure classified where the executor threw agrees with the retained cause: keep its
    // typed facts (owner, provider code, status, retry-after). Otherwise the retained cause rules.
    if (
      down.failure !== undefined &&
      (down.failure.code === retained.code ||
        (down.retainedPendingCause === 'request-rejected' &&
          down.failure.code === 'credential-refused' &&
          down.failure.owner === 'caller' &&
          down.failure.providerCode === 'subscription_required' &&
          down.failure.providerStatus === 403))
    )
      return { ...down.failure, cause }
    return {
      ...retained,
      cause,
      // The retained cause names what to do; the provider's code still says what happened.
      ...providerEvidence,
    }
  }
  if (down.failure !== undefined && down.failure.code !== 'unknown')
    return { ...down.failure, cause }
  return {
    ...(down.infra === false
      ? { code: 'work-failed' as const, owner: 'work' as const }
      : UNATTRIBUTED),
    cause,
    ...providerEvidence,
  }
}
