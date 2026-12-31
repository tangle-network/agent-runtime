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
 * 4. With no ```json fence, a line-start object that ends the message, unless it is a member of a
 *    list that was cut off.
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
  // Only a message that ends with `}` can end with an object; checking that first keeps a long
  // unclosed prefix from costing one full parse per line. Last line-start `{` first.
  if (text.endsWith('}'))
    for (let i = text.lastIndexOf('\n{'); i > 0; i = text.lastIndexOf('\n{', i - 1)) {
      let value: unknown
      try {
        value = parseFinite(text.slice(i + 1))
      } catch {
        continue
      }
      if (OPEN_LIST.test(text.slice(0, i).trimEnd()))
        throw new SyntaxError('JSON is cut off before its end')
      return value
    }
  return parseFinite(text)
}

/** Where a JSON object starts, empty, complete or cut off, also when quoted with `>`. */
const LATER_OBJECT = /\{[\s>]*(?:["}]|$)/
/** A fence labelled as another language, unless its body is itself a JSON object or a list of them.
 *  It opens a line, and its label holds no backtick: ```x``` inside a sentence opens nothing. */
const OTHER_CODE =
  /\n[ \t>]*```(?!json)[^\s`][^\n`]*\n(?![\s>]*(?:\[[\s>]*)?\{[\s>]*["}])[\s\S]*?```/gi
/** What stands before a member of a list whose end is missing. Prose that ends so is refused. */
const OPEN_LIST = /(?:\[|[}\]"],)$/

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
