/**
 * A tool result that is too long for a worker's prompt. The worker sees its start, cut between two
 * paragraphs or lines, and reads or searches the rest with `read_tool_result`. Before, the rest was
 * dropped and nothing said so.
 */

import type { AgenticTool } from './strategy'
import { firstOf, lastOf } from './supervise/cut-text'

export const READ_TOOL_RESULT = 'read_tool_result'

const readTool: AgenticTool = {
  type: 'function',
  function: {
    name: READ_TOOL_RESULT,
    description:
      'Read more of a tool result that was too long to show whole, or find words in it. The shortened result names its id.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The id that the shortened result names.' },
        from: { type: 'integer', minimum: 0, description: 'Read on from this character.' },
        find: {
          type: 'string',
          description: 'Instead of reading on, show each place that holds these words.',
        },
      },
      required: ['id'],
    },
  },
}

/** What one worker keeps, in characters. The results it got longest ago go first. */
const KEPT_CHARS = 20_000_000

/** Where a part of at most `max` characters that starts at `from` ends: after a paragraph, else a line,
 *  else a word, when one ends in the second half of the part. */
function endOfPart(text: string, from: number, max: number): number {
  if (from + max >= text.length) return text.length
  const part = firstOf(text.slice(from), max)
  for (const border of ['\n\n', '\n', ' ']) {
    const at = part.lastIndexOf(border)
    if (at >= part.length / 2) return from + at + border.length
  }
  // A limit smaller than one emoji still has to move on.
  return from + (part.length || 2)
}

/** The paragraphs around each place that holds `words`, without regard to case, in at most `max` characters. */
function places(text: string, words: string, max: number): string {
  const wanted = new RegExp(
    words
      .trim()
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\s+/g, '\\s+'),
    'gi',
  )
  const around = Math.max(80, Math.floor(max / 8))
  const shown: string[] = []
  let used = 0
  let count = 0
  let shownTo = 0
  for (const { index, 0: hit } of text.matchAll(wanted)) {
    count += 1
    if (index + hit.length <= shownTo || used >= max) continue
    const before = lastOf(text.slice(Math.max(shownTo, index - around), index), around)
    const end = Math.min(text.length, index + hit.length + around)
    const place = before + firstOf(text.slice(index, end), end - index)
    shown.push(`[from ${index - before.length}]\n${place.trim()}`)
    used += place.length
    shownTo = end
  }
  if (count === 0) return `No place in this result holds ${JSON.stringify(words)}.`
  return `${shown.join('\n\n')}\n\n[${count} ${count === 1 ? 'match' : 'matches'}${
    used >= max ? '; not every one is shown, so search for more words or read on from a number' : ''
  }]`
}

/** The long results of one worker. `max` bounds the text of one answer; the line that says what is left
 *  comes on top of it. */
export function longResults(max: number) {
  const kept = new Map<string, string>()
  let keptChars = 0
  let count = 0

  const part = (id: string, text: string, from: number): string => {
    const end = endOfPart(text, from, max)
    const shown = text.slice(from, end)
    return end === text.length
      ? `${shown}\n\n[Characters ${from} to ${end} of ${text.length}: the end.]`
      : `${shown}\n\n[Characters ${from} to ${end} of ${text.length}. To read on, call ${READ_TOOL_RESULT} with {"id":"${id}","from":${end}}; to search it, with {"id":"${id}","find":"words"}.]`
  }

  return {
    /** `tools` with the reader beside them; no tools, no reader. */
    withReader: (tools: AgenticTool[]): AgenticTool[] =>
      tools.length === 0 ? tools : [...tools, readTool],

    /** `text` as it is when it fits, else its start and how to read the rest. */
    show(text: string): string {
      if (text.length <= max) return text
      const id = `r${++count}`
      kept.set(id, text)
      keptChars += text.length
      for (const [old, { length }] of kept) {
        if (keptChars <= KEPT_CHARS || old === id) break
        kept.delete(old)
        keptChars -= length
      }
      return part(id, text, 0)
    },

    /** The answer to a call of `read_tool_result`. */
    read({ id, from = 0, find }: Record<string, unknown>): string {
      const text = typeof id === 'string' ? kept.get(id) : undefined
      if (typeof id !== 'string' || text === undefined) {
        return `ERROR: no long result ${JSON.stringify(id ?? null)} is kept. Call its tool again.`
      }
      if (typeof find === 'string' && find.trim()) return places(text, find, max)
      if (!Number.isSafeInteger(from) || Number(from) < 0 || Number(from) >= text.length) {
        return `ERROR: "from" has to be a whole number from 0 to ${text.length - 1}.`
      }
      return part(id, text, Number(from))
    },
  }
}
