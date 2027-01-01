/** SSE framing and response-body ownership for Router completion chunks. */

import { ValidationError } from '../errors'
import { throwRouterFailureWithAttempts } from './router-http-transport'
import type { RawUsage } from './router-response'
import { runtimeLimitMs } from './runtime-limits'
import { armSilenceTimer } from './supervise/deadline'

/**
 * The model of a streamed completion stopped answering before its answer was whole. Nothing acted on
 * the part that came: a tool runs only after the whole answer. So the request can be sent again.
 */
export class ModelSilentError extends ValidationError {}

/** The Router's own code for a stream it closed because its upstream went silent. */
const ROUTER_SILENCE_CODE = 'stream_idle_timeout'

/** The error a stream carried in a frame of its own. */
export function streamedError(error: NonNullable<ChatCompletionChunk['error']>): ValidationError {
  const message = `router stream error: ${error.message ?? error.type ?? 'unknown'}`
  return error.code === ROUTER_SILENCE_CODE
    ? new ModelSilentError(message)
    : new ValidationError(message)
}

// ── Streamed tool-calling transport ──────────────────────────────────────────

/** One OpenAI chat-completion chunk. Every field here is exercised by the pinned SSE fixture the
 *  streamed-transport tests read (`tests/kernel/fixtures/router-chat-completion-stream.sse`):
 *  `delta.reasoning_content` token-by-token, one `delta.tool_calls` entry carrying
 *  `index`/`id`/`function`, then a terminal chunk with `finish_reason` + `usage`. */
interface ChatCompletionChunk {
  model?: unknown
  choices?: Array<{
    index?: number
    finish_reason?: string | null
    delta?: {
      content?: string | null
      reasoning?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        [key: string]: unknown
        index?: number
        id?: string
        function?: { name?: string; arguments?: string }
      }>
    }
  }>
  usage?: RawUsage
  error?: { message?: string; type?: string; code?: unknown }
}

/**
 * Decode an SSE body into chat-completion chunks. Frames are blank-line separated; `data:` lines
 * concatenate; `:` comments are keepalives; `[DONE]` ends the stream. The unterminated tail is
 * parsed too — an upstream that dies mid-response routinely sends a last frame with no trailing
 * blank line, and dropping it would turn a real upstream error into a silent empty turn.
 *
 * All three SSE line terminators (CRLF, LF, lone CR) are normalized, and the boundary scan runs
 * over the ACCUMULATED buffer — never over a single read in isolation, because a read may split a
 * CRLF. See `normalizeSseLineEndings`; the split is exercised byte-by-byte by the tests.
 *
 * The generator OWNS the body for its lifetime and releases it on every exit. Stopping early —
 * at `[DONE]`, or because the consumer threw — leaves the HTTP response only partly read, so the
 * body is CANCELLED rather than merely unlocked: releasing the lock alone leaves the connection
 * held open until the socket times out, which under a connection pool starves later turns.
 *
 * Comments keep the connection open and say nothing about the model, so only a chunk restarts the
 * `model-silence-seconds` clock. Without it a stream that sends nothing but comments never ends.
 */
async function* readChatCompletionChunks(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<ChatCompletionChunk> {
  signal?.throwIfAborted()
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  // Set only when a read reported EOF: the body is then already exhausted and cancelling it is
  // both unnecessary and a no-op. Any other exit leaves bytes on the wire.
  let drained = false
  // Cancelling resolves the pending read as EOF; the abort check after each read turns that EOF
  // into the caller's abort instead of a truncated completion that looks finished.
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  let heardAt: number | undefined
  let finished = false
  let silence: ModelSilentError | undefined
  const silenceMs = runtimeLimitMs('model-silence-seconds')
  const clearSilence = armSilenceTimer(
    silenceMs,
    () => heardAt,
    () => {
      silence = new ModelSilentError(
        `the model sent nothing for ${silenceMs} ms and its stream was closed`,
      )
      reader.cancel(silence).catch(() => undefined)
    },
  )
  try {
    for (;;) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (silence) {
        // The answer is whole and only its bill is missing. Asking again would pay for it twice.
        if (finished) return
        throw silence
      }
      buf = normalizeSseLineEndings(
        done ? buf : buf + decoder.decode(value, { stream: true }),
        // While the stream is live a trailing `\r` is ambiguous; at EOF it is a terminator.
        !done,
      )
      let sep = buf.indexOf('\n\n')
      while (sep !== -1) {
        const frame = parseChunkFrame(buf.slice(0, sep))
        buf = buf.slice(sep + 2)
        if (frame === 'done') return
        if (frame) {
          heardAt = Date.now()
          finished ||= typeof frame.choices?.[0]?.finish_reason === 'string'
          yield frame
        }
        sep = buf.indexOf('\n\n')
      }
      if (done) break
    }
    drained = true
    const tail = parseChunkFrame(buf)
    if (tail && tail !== 'done') yield tail
  } finally {
    clearSilence()
    signal?.removeEventListener('abort', onAbort)
    if (!drained) {
      // `cancel()` REJECTS when the body is already errored (a dead socket). That is cleanup on a
      // path that already carries either a complete result or an error of its own, and letting the
      // rejection escape `finally` would REPLACE that error with a less specific one. The
      // connection is released either way, which is the whole reason cancel is called.
      await reader.cancel().catch(() => undefined)
    }
    reader.releaseLock()
  }
}

export async function* readChatCompletionChunksWithAttempts(
  body: ReadableStream<Uint8Array>,
  attempts: number,
  signal?: AbortSignal,
): AsyncIterable<ChatCompletionChunk> {
  try {
    yield* readChatCompletionChunks(body, signal)
  } catch (error) {
    // Node closes a body by itself when no byte came for five minutes, a comment included.
    const cause: unknown = error instanceof Error ? error.cause : undefined
    const sentNothing = (cause as { code?: unknown } | undefined)?.code === 'UND_ERR_BODY_TIMEOUT'
    throwRouterFailureWithAttempts(
      sentNothing ? new ModelSilentError('the model stream sent nothing and timed out') : error,
      attempts,
    )
  }
}

/**
 * Normalize an SSE body's line terminators to `\n`. The SSE grammar accepts CRLF, LF, AND a lone
 * CR, so a `\r`-separated body is legal — and left unnormalized it decodes to zero frames, which
 * this transport would report as a turn with no content, no tool calls, and `usageUnknown: true`
 * and no error at all. Losing a whole turn in silence is the one outcome it may not produce.
 *
 * `holdTrailingCr` keeps an ambiguous FINAL `\r` out of the conversion while more bytes may still
 * arrive: rewriting it to `\n` before the next byte is seen turns a read-split CRLF into a FALSE
 * frame boundary, splitting one frame into two unparseable halves. At EOF nothing can follow it,
 * so it is converted. Re-running this over the accumulated buffer is idempotent.
 */
function normalizeSseLineEndings(buf: string, holdTrailingCr: boolean): string {
  if (holdTrailingCr && buf.endsWith('\r')) {
    return `${buf.slice(0, -1).replace(/\r\n?/g, '\n')}\r`
  }
  return buf.replace(/\r\n?/g, '\n')
}

/** One SSE frame → a chunk, `'done'`, or undefined for a comment/keepalive/unparseable payload. */
function parseChunkFrame(frame: string): ChatCompletionChunk | 'done' | undefined {
  const dataLines: string[] = []
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart())
  }
  if (dataLines.length === 0) return undefined
  const data = dataLines.join('\n')
  if (data === '[DONE]') return 'done'
  try {
    return JSON.parse(data) as ChatCompletionChunk
  } catch {
    return undefined
  }
}
