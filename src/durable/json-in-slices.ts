import { replaySlice } from './replay-slice'

/** Characters of one string escaped or parsed in a single native call. At most 64 KiB even as
 * two-byte text, under V8's 128 KiB large-object threshold, so each temporary dies young
 * instead of waiting for a major GC (see READ_PIECE_CHARS in sql-blob-chunks.ts). */
const STRING_PIECE = 32 * 1024
/** Values parsed between two looks at the shared time budget. */
const VALUES_PER_CHECK = 256

/**
 * The JSON text of one string, in pieces of bounded length. The pieces join to exactly
 * `JSON.stringify(value)`: escaping is per code unit, and no piece splits a surrogate pair,
 * which well-formed stringify would otherwise escape as two lone surrogates.
 */
export function* stringifyStringPieces(value: string): Generator<string> {
  if (value.length <= STRING_PIECE) {
    yield JSON.stringify(value)
    return
  }
  yield '"'
  for (let start = 0; start < value.length; ) {
    let end = Math.min(start + STRING_PIECE, value.length)
    const last = value.charCodeAt(end - 1)
    if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--
    yield JSON.stringify(value.slice(start, end)).slice(1, -1)
    start = end
  }
  yield '"'
}

/** Stream bounded pieces without joining a transcript. In a valid document a
 * backslash belongs to a string. Carry only an unfinished escape to the next
 * piece, including when a SQL boundary cuts a long run of escaped backslashes. */
function* pieces(source: string | Iterable<string>): Generator<string> {
  let carry = ''
  for (const part of typeof source === 'string' ? [source] : source) {
    for (let i = 0; i < part.length; i += STRING_PIECE) {
      const text = carry + part.slice(i, i + STRING_PIECE)
      let cut = text.length
      let slash = cut - 1
      while (slash >= Math.max(0, cut - 5) && text.charCodeAt(slash) !== 0x5c) slash--
      if (
        slash >= 0 &&
        text.charCodeAt(slash) === 0x5c &&
        (slash === cut - 1 || (text[slash + 1] === 'u' && slash + 6 > cut))
      ) {
        let start = slash
        while (start > 0 && text.charCodeAt(start - 1) === 0x5c) start--
        if ((slash - start) % 2 === 0) cut = slash
      }
      carry = text.slice(cut)
      if (cut) yield text.slice(0, cut)
    }
  }
  if (carry) yield carry
}

/** Strings at least this long are shared when a document repeats them. */
const SHARED_STRING_CHARS = 1024

/** Parse one document held as a string or handed over in pieces (SQL chunks, a file being read).
 * A long string the document repeats is held once: a turn's events name one tool output up to
 * three times, and three copies of a large turn do not fit a default heap.
 * Explicit frames keep the stack independent of depth. Strings and primitives
 * use native JSON semantics. No chunk boundary implies a token boundary.
 * `openArray` may take the items of the array in one of the document's own fields as they are read;
 * `list()` is then that field's value. */
export async function parseJsonInSlices(
  source: string | Iterable<string>,
  openArray?: (field: string) => { push(item: unknown): void; list(): unknown } | undefined,
): Promise<unknown> {
  const slice = replaySlice()
  const input = pieces(source)
  let text = ''
  let offset = 0
  let at = 0
  let values = 0

  const advance = () => {
    offset += text.length
    at = 0
    const next = input.next()
    text = next.done ? '' : next.value
  }
  const fail = (): never => {
    throw new SyntaxError(
      at < text.length
        ? `Unexpected token in JSON at position ${offset + at}`
        : 'Unexpected end of JSON input',
    )
  }
  const space = () => {
    for (;;) {
      if (at === text.length) {
        advance()
        if (!text.length) return
      }
      const code = text.charCodeAt(at)
      if (code !== 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) return
      at++
    }
  }
  const repeated = new Map<string, string>()
  const share = (value: string): string => {
    if (value.length < SHARED_STRING_CHARS) return value
    const held = repeated.get(value)
    if (held !== undefined) return held
    repeated.set(value, value)
    return value
  }
  const string = async (): Promise<string> => {
    let start = at++
    let parsed = ''
    let first = true
    for (;;) {
      const quote = text.indexOf('"', at)
      if (quote >= 0) {
        let before = quote - 1
        while (text.charCodeAt(before) === 0x5c) before--
        at = quote + 1
        if ((quote - before) % 2 === 0) continue
        if (first) return share(JSON.parse(text.slice(start, at)) as string)
        return share(parsed + (JSON.parse(`"${text.slice(start, at)}`) as string))
      }
      const piece = `${text.slice(start)}"`
      parsed += JSON.parse(first ? piece : `"${piece}`) as string
      first = false
      advance()
      if (!text.length) fail()
      start = 0
      const pending = slice()
      if (pending) await pending
    }
  }

  const delimiter = /[^a-zA-Z0-9.+-]/g
  const primitive = (): unknown => {
    let token = ''
    for (;;) {
      delimiter.lastIndex = at
      const end = delimiter.exec(text)?.index ?? text.length
      token += text.slice(at, end)
      at = end
      if (end !== text.length) break
      advance()
      if (!text.length) break
    }
    if (!token) fail()
    return JSON.parse(token)
  }
  const key = async (): Promise<string> => {
    space()
    if (text.charCodeAt(at) !== 0x22) fail()
    const name = await string()
    space()
    if (text.charCodeAt(at) !== 0x3a) fail()
    at++
    return name
  }
  const define = (object: Record<string, unknown>, name: string, value: unknown) => {
    if (name === '__proto__')
      Object.defineProperty(object, name, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    else object[name] = value
  }

  type Frame =
    | {
        readonly array: { push(item: unknown): unknown; list?(): unknown }
        readonly object?: undefined
        name?: undefined
      }
    | { readonly array?: undefined; readonly object: Record<string, unknown>; name: string }
  const stack: Frame[] = []
  for (;;) {
    if (++values % VALUES_PER_CHECK === 0) {
      const pending = slice()
      if (pending) await pending
    }
    space()
    let value: unknown
    const code = text.charCodeAt(at)
    if (code === 0x7b) {
      at++
      space()
      const object: Record<string, unknown> = {}
      if (text.charCodeAt(at) !== 0x7d) {
        stack.push({ object, name: await key() })
        continue
      }
      at++
      value = object
    } else if (code === 0x5b) {
      at++
      space()
      const array: unknown[] = []
      if (text.charCodeAt(at) !== 0x5d) {
        const field = stack.length === 1 ? stack[0]!.name : undefined
        stack.push({ array: (field === undefined ? undefined : openArray?.(field)) ?? array })
        continue
      }
      at++
      value = array
    } else if (code === 0x22) {
      value = await string()
    } else {
      value = primitive()
    }
    // Attach the finished value and close every container it completes.
    for (;;) {
      const frame = stack.at(-1)
      if (!frame) {
        space()
        if (at !== text.length) fail()
        return value
      }
      if (frame.array) frame.array.push(value)
      else define(frame.object, frame.name, value)
      space()
      const next = text.charCodeAt(at)
      if (next === 0x2c) {
        at++
        if (frame.object) frame.name = await key()
        break
      }
      if (next !== (frame.array ? 0x5d : 0x7d)) fail()
      at++
      stack.pop()
      value = frame.array ? (frame.array.list?.() ?? frame.array) : frame.object
    }
  }
}
