import { SandboxError } from '@tangle-network/sandbox'

/** The refusal a tool caller can act on, including when a delayed receipt carries it. */
export function sandboxToolRefusal(cause: unknown) {
  if (!(cause instanceof SandboxError)) return undefined
  const retryAfterSeconds =
    cause.retryAfterMs === undefined ? undefined : Math.ceil(cause.retryAfterMs / 1000)
  const structuredContent = {
    code: cause.code,
    retryable: cause.retryable,
    httpStatus: cause.status,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  }
  const advice = [
    `code ${cause.code}`,
    cause.retryable ? 'retryable' : 'not retryable',
    ...(retryAfterSeconds === undefined ? [] : [`retry after ${retryAfterSeconds} s`]),
  ]
  return { error: `${cause.message} (${advice.join(', ')})`, structuredContent }
}
