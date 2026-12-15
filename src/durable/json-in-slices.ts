import { replaySlice } from './replay-slice'

/** Characters of one string escaped or parsed in a single native call. */
const STRING_PIECE = 256 * 1024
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

/**
 * `JSON.parse(text)` without one long synchronous turn. Structure is walked here; each string
 * and number goes through the native parser, a long string in bounded pieces. The work shares
 * one replay time budget and yields when it runs out, so a document of any size holds the event
 * loop for at most about one slice plus one piece. Objects get own data properties exactly as
 * `JSON.parse` defines them, `__proto__` included.
 */
export async function parseJsonInSlices(text: string): Promise<unknown> {
  const slice = replaySlice()
  const length = text.length
  let at = 0
  let values = 0

  const fail = (): never => {
    throw new SyntaxError(
      at < length ? `Unexpected token in JSON at position ${at}` : 'Unexpected end of JSON input',
    )
  }
  const space = () => {
    for (; at < length; at++) {
      const code = text.charCodeAt(at)
      if (code !== 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) return
    }
  }
  /** The index of the quote that closes a string, searching from `from` past at most `budget`
   * escaped quotes; `-1 - from` to resume when the budget runs out. A transcript line escapes a
   * quote every few characters, so a long string's scan shares the time budget too. */
  const closing = (resume: number, budget: number): number => {
    let from = resume
    for (let seen = 0; seen < budget; seen++) {
      const quote = text.indexOf('"', from)
      if (quote < 0) {
        at = length
        fail()
      }
      let backslashes = 0
      while (text.charCodeAt(quote - 1 - backslashes) === 0x5c) backslashes++
      if (backslashes % 2 === 0) return quote
      from = quote + 1
    }
    return -1 - from
  }
  const string = async (): Promise<string> => {
    let end = closing(at + 1, 1024)
    while (end < 0) {
      const pending = slice()
      if (pending) await pending
      end = closing(-1 - end, 1024)
    }
    const start = at
    at = end + 1
    if (end - start <= STRING_PIECE) return JSON.parse(text.slice(start, end + 1)) as string
    // Cut only before an escape or where none can span the cut; escapes are at most 6 long.
    let parsed = ''
    for (let from = start + 1; from < end; ) {
      let cut = Math.min(from + STRING_PIECE, end)
      if (cut < end) {
        // Look only at the six characters an escape crossing the cut can occupy; a search of
        // the whole prefix would rescan the string for every piece.
        let backslash = cut - 1
        const floor = Math.max(from, cut - 6)
        while (backslash >= floor && text.charCodeAt(backslash) !== 0x5c) backslash--
        if (backslash >= floor) {
          let run = backslash
          while (run > from && text.charCodeAt(run - 1) === 0x5c) run--
          // A run preceded by another character starts an escape. A run that starts at `from`
          // does too, so its escapes pair from there: cut after its last whole pair.
          const length = backslash - run + 1
          cut = run > from ? run : from + (length % 2 === 0 ? length : length - 1)
          if (cut === from) cut = end
        }
      }
      parsed += JSON.parse(`"${text.slice(from, cut)}"`) as string
      from = cut
      const pending = slice()
      if (pending) await pending
    }
    return parsed
  }
  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
  const primitive = (): unknown => {
    const code = text.charCodeAt(at)
    if (code === 0x74 && text.startsWith('true', at)) {
      at += 4
      return true
    }
    if (code === 0x66 && text.startsWith('false', at)) {
      at += 5
      return false
    }
    if (code === 0x6e && text.startsWith('null', at)) {
      at += 4
      return null
    }
    NUMBER.lastIndex = at
    const match = NUMBER.exec(text)
    if (!match) return fail()
    at += match[0].length
    return Number(match[0])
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
    | { readonly array: unknown[]; readonly object?: undefined; name?: undefined }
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
        stack.push({ array })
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
        if (at !== length) fail()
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
      value = frame.array ?? frame.object
    }
  }
}
