/**
 * The JSON value a final message answers with; throws `SyntaxError` when it has none.
 *
 * The answer is the last JSON the message presents, and it counts only when it is whole and no other
 * object, empty or cut off, comes after it. When that cannot be told, the message is refused: a
 * draft or a fragment is never settled in place of the answer.
 *
 * 1. The whole message, when it is JSON.
 * 2. An unlabelled fence that ends the message. After a ```json fence it counts only as an object,
 *    since a list or number there may be a program's output.
 * 3. The last ```json fence. Prose may follow an object, but not another object wherever it stands,
 *    so a `{}` in that prose is refused too; code fenced in another language is not JSON unless its
 *    body is an object or a list of them. Nothing may follow a list or scalar, because prose holds
 *    those too (`[1]` is also a citation). A cut-off last fence never falls back to an earlier one.
 * 4. With no ```json fence, a line-start object that ends the message, unless it stands in a list or in
 *    another object that was cut off. A bracket that text other than JSON follows is prose, unless the
 *    message breaks off right where a value is due.
 *
 * cli-bridge `src/runs/final-json.ts` holds the same function for the runs it settles itself.
 * `pnpm run verify:runtime-bridge` settles one set of messages through both and fails if they differ.
 */
export function finalJson(message: string): unknown {
  const text = message.trim()
  try {
    return parseFinite(text)
  } catch {}
  const labelled = [...text.matchAll(/```json[ \t]*\r?\n/gi)].at(-1)
  if (text.endsWith('```')) {
    const body = text.slice(0, -3)
    const open = [...body.matchAll(/```[ \t]*\r?\n/g)].at(-1)
    if (open)
      try {
        const value = parseFinite(body.slice(open.index + open[0].length))
        if (!labelled || isJsonObject(value)) return value
      } catch {}
  }
  if (labelled) {
    const rest = text.slice(labelled.index + labelled[0].length)
    // JSON strings hold no raw newline, so three backticks inside one never close the fence.
    const close = /\r?\n[ \t]*```|```$/.exec(rest)
    const value = parseFinite(rest.slice(0, close?.index))
    const after = close ? rest.slice(close.index + close[0].length) : ''
    if (isJsonObject(value) ? LATER_OBJECT.test(after.replace(OTHER_CODE, '')) : after.trim())
      throw new SyntaxError('JSON may follow the last json fence')
    return value
  }
  const last = text.endsWith('}') ? lastObject(text) : undefined
  if (last && text[last.start - 1] === '\n') {
    const value = parseFinite(text.slice(last.start))
    const before = text.slice(0, last.start).trimEnd()
    if (last.outer > last.prose || (last.outer >= 0 && OPEN_VALUE.test(before)))
      throw new SyntaxError('JSON is cut off before its end')
    return value
  }
  return parseFinite(text)
}

/** `outer` is the last bracket still open before the object, `prose` the last text there that is not
 *  JSON; each is -1 when there is none. With only JSON after it, an open bracket was cut off. */
interface OpenObject {
  start: number
  outer: number
  prose: number
}

/** The object that the last `}` closes. One pass pairs the brackets, so a long list costs no parse
 *  per line. */
function lastObject(text: string): OpenObject | undefined {
  const objects: OpenObject[] = []
  const lists: number[] = []
  let last: OpenObject | undefined
  let prose = -1
  let at = 0
  while (true) {
    const outer = Math.max(objects.at(-1)?.start ?? -1, lists.at(-1) ?? -1)
    const pattern = outer < 0 ? PROSE_TOKEN : JSON_TOKEN
    pattern.lastIndex = at
    const match = pattern.exec(text)
    if (!match) return last
    at = pattern.lastIndex
    const token = match[0]
    if (match[1] !== undefined) prose = match.index
    else if (token === '{') objects.push({ start: match.index, outer, prose })
    else if (token === '[') lists.push(match.index)
    else if (token === '}') {
      last = objects.pop()
      // A list opened inside the object and never closed ends with it, and the same the other way.
      while (last && (lists.at(-1) ?? -1) > last.start) lists.pop()
    } else if (token === ']') {
      const start = lists.pop()
      while (start !== undefined && (objects.at(-1)?.start ?? -1) > start) objects.pop()
    }
  }
}

/** Where no bracket is open: a bracket, or (captured) prose. A quote mark there begins no string,
 *  since it can also stand for inches. Prose too are brackets in quotes of their own, as in
 *  `the "{" sign` or `it starts with "[{"`, unless what follows reads as a first key or member. */
const PROSE_TOKEN =
  /((?<=")[{[][{}[\]]*(?="[^"\\\n]*(?:\\.[^"\\\n]*)*(?:"[^\S\n]*[^\s:,}\]]|\n|$))|[^\s,:{}[\]]+)|[{}[\]]/g

/** Inside a bracket: a string, a bracket, a literal or number, or (captured) text that is not JSON. In
 *  both, white space, commas and colons match nothing. A JSON string holds no raw newline, so an open
 *  quote ends with its line. */
const JSON_TOKEN =
  /"[^"\\\n]*(?:\\.[^"\\\n]*)*"?|[{}[\]]|(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![^\s,:{}[\]])|([^\s,:{}[\]"]+)/g

/** Where a JSON object starts, empty, complete or cut off, also when quoted with `>`. */
const LATER_OBJECT = /\{[\s>]*(?:["}]|$)/
/** A fence labelled as another language, unless its body is itself a JSON object or a list of them.
 *  It opens a line, and its label holds no backtick: ```x``` inside a sentence opens nothing. */
const OTHER_CODE =
  /\n[ \t>]*```(?!json)[^\s`][^\n`]*\n(?![\s>]*(?:\[[\s>]*)?\{[\s>]*["}])[\s\S]*?```/gi
/** What stands before a value inside a bracket that is still open. */
const OPEN_VALUE = /(?:[[,]|"\s*:)$/

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `JSON.parse`, refusing a number too large to be one: it would be sent on as `null`. */
function parseFinite(text: string): unknown {
  return JSON.parse(text, (_key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new SyntaxError('JSON number is not finite')
    return value
  })
}
