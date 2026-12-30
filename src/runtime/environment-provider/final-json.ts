/**
 * The JSON value a final message answers with; throws `SyntaxError` when it has no single one.
 *
 * Prose is never a reason to refuse an answer. Other JSON is: the last JSON in the message has to be
 * the answer, so a draft before it is superseded, and nothing after it is skipped to reach it.
 *
 * 1. The whole message, when it is JSON.
 * 2. The last ```json fence, whatever prose follows it. An object after that fence competes with it,
 *    and a cut-off last fence never falls back to an earlier one: both are refused.
 * 3. With no ```json fence, an unlabelled fence or a line-start object that ends the message.
 *
 * cli-bridge `src/runs/final-output.ts` holds the same function for the runs it settles itself.
 * `pnpm run verify:runtime-bridge` settles one set of messages through both and fails if they differ.
 */
export function finalJson(message: string): unknown {
  const text = message.trim()
  try {
    return parseFinite(text)
  } catch {}
  const labelled = [...text.matchAll(/```json[ \t]*\r?\n/gi)].at(-1)
  if (labelled) {
    const rest = text.slice(labelled.index + labelled[0].length)
    // JSON strings hold no raw newline, so three backticks inside one never close the fence.
    const close = /\r?\n[ \t]*```|```$/.exec(rest)
    if (close && /^[ \t]*\{/m.test(rest.slice(close.index + close[0].length)))
      throw new SyntaxError('JSON follows the last json fence')
    return parseFinite(rest.slice(0, close?.index))
  }
  if (text.endsWith('```')) {
    const body = text.slice(0, -3)
    const open = [...body.matchAll(/^[ \t]*```[ \t]*\r?\n/gm)].at(-1)
    if (open) return parseFinite(body.slice(open.index + open[0].length))
  }
  // Only a message that ends with `}` can end with an object; checking that first keeps a long
  // unclosed prefix from costing one full parse per line. Last line-start `{` first.
  if (text.endsWith('}'))
    for (let i = text.lastIndexOf('\n{'); i > 0; i = text.lastIndexOf('\n{', i - 1)) {
      try {
        return parseFinite(text.slice(i + 1))
      } catch {}
    }
  return parseFinite(text)
}

/** `JSON.parse`, refusing a number too large to be one: it would be sent on as `null`. */
function parseFinite(text: string): unknown {
  return JSON.parse(text, (_key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new SyntaxError('JSON number is not finite')
    return value
  })
}
