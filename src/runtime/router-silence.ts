/** What Runtime does when the model of a completion it streams itself goes silent. */

import { ValidationError } from '../errors'
import { runtimeLimitCount } from './runtime-limits'

/**
 * The model of a streamed completion stopped answering before its answer was whole. Nothing acted on
 * the part that came: a tool runs only after the whole answer. So the request can be sent again.
 */
export class ModelSilentError extends ValidationError {
  constructor(
    message: string,
    /** This side closed the stream, Runtime or Node. The Router may still bill what ran. */
    readonly closedHere: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options)
  }
}

/** Who is asked, and whether a dollar limit covers the answer. */
export interface SilentRequest {
  readonly model: string | undefined
  readonly underDollarLimit: () => boolean
}

/**
 * Why the same question is not sent again after `silent` silent answers in a row, as the error to
 * end with; undefined when it may be. A stream that Runtime closed has an unknown cost, and no more
 * may be spent under a dollar limit after that.
 */
export function silenceEnd(
  error: ModelSilentError,
  silent: number,
  request: SilentRequest,
): ModelSilentError | undefined {
  const spent = error.closedHere && request.underDollarLimit()
  if (!spent && silent < runtimeLimitCount('same-cause-attempts')) return undefined
  const model = request.model === undefined ? 'the model' : `model ${JSON.stringify(request.model)}`
  const asked = `Runtime asked ${model} ${silent === 1 ? 'once' : `${silent} times in a row`}`
  const limit = spent ? ', and the unknown cost of that request ends its dollar limit' : ''
  return new ModelSilentError(
    `${error.message}; ${asked}${limit}. Choose another model for this work.`,
    error.closedHere,
    { cause: error },
  )
}

/** Ask until an answer comes, or until {@link silenceEnd}. `ask` gets the silent answers so far. */
export async function askPastSilence<Answer>(
  request: SilentRequest & {
    readonly ask: (silent: number) => Promise<Answer>
    /** A silent answer, before the question is sent again. A throw ends it. */
    readonly onSilent: (error: ModelSilentError) => void
  },
): Promise<Answer> {
  for (let silent = 1; ; silent += 1) {
    try {
      return await request.ask(silent - 1)
    } catch (error) {
      if (!(error instanceof ModelSilentError)) throw error
      const end = silenceEnd(error, silent, request)
      if (end !== undefined) throw end
      request.onSilent(error)
    }
  }
}

/** A key answers one request once, so a request that is sent again has a key of its own. */
export function requestPastSilence<Request extends { readonly callId?: string }>(
  request: Request,
  silent: number,
): Request {
  return silent === 0 || !request.callId
    ? request
    : { ...request, callId: `${request.callId}:silent:${silent}` }
}
