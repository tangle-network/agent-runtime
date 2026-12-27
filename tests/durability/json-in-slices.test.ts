import { describe, expect, it } from 'vitest'
import { parseJsonInSlices, stringifyStringPieces } from '../../src/durable/json-in-slices'

const PIECE = 256 * 1024

/** Same value, same own-property order, same prototypes, same `__proto__` handling. */
async function same(text: string) {
  const native = JSON.parse(text)
  const sliced = await parseJsonInSlices(text)
  expect(sliced).toStrictEqual(native)
  expect(JSON.stringify(sliced)).toBe(JSON.stringify(native))
  return sliced
}

describe('parseJsonInSlices', () => {
  it('matches JSON.parse on scalars, nesting, escapes, numbers and whitespace', async () => {
    for (const text of [
      'null',
      ' true ',
      'false',
      '0',
      '-0',
      '12.5e-3',
      '-1E+21',
      '"plain"',
      '"esc \\" \\\\ \\/ \\b\\f\\n\\r\\t \\u00e9 \\ud83d\\ude00 \\ud800"',
      '[]',
      '{}',
      ' [ 1 , [ 2 , { "a" : [ ] } ] , { } ] ',
      '{"b":1,"a":2,"b":3,"1":4,"z":{"y":[null,true,"x"]}}',
      '{"__proto__":{"polluted":true},"constructor":1}',
      JSON.stringify({ deep: Array.from({ length: 5000 }, (_, i) => ({ i, s: `v${i}"\\` })) }),
    ]) {
      await same(text)
    }
    const proto = (await same('{"__proto__":[1]}')) as Record<string, unknown>
    expect(Object.hasOwn(proto, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(proto)).toBe(Object.prototype)
  })

  it('splits long strings only at escape boundaries', async () => {
    // Escapes of every length land on and around each piece boundary.
    for (const sequence of ['\\n', '\\\\', '\\"', '\\u00e9', '\\ud83d\\ude00']) {
      for (let shift = 0; shift < 8; shift++) {
        const body = `${'x'.repeat(PIECE - shift)}${sequence.repeat(PIECE / 4)}`
        await same(`["${body}"]`)
      }
    }
    await same(`"${'\\\\'.repeat(PIECE)}"`)
    // Backslash runs that begin before the six characters at a piece boundary and end inside them.
    for (let shift = 1; shift <= 14; shift++) {
      for (let run = 3; run <= 6; run++) {
        const value = `${'x'.repeat(PIECE - shift)}${'\\'.repeat(run)}\n${'y'.repeat(PIECE)}`
        await same(JSON.stringify([value]))
      }
    }
  })

  it('parses a long unescaped string in linear time', async () => {
    // Searching the whole prefix for a backslash at every piece made this quadratic: 12 s or
    // more at 128 MiB. Linear work takes about a second.
    const text = JSON.stringify({ content: 'x'.repeat(128 * 1024 * 1024) })
    const started = performance.now()
    const value = (await parseJsonInSlices(text)) as { content: string }
    expect(value.content.length).toBe(128 * 1024 * 1024)
    expect(performance.now() - started).toBeLessThan(5_000)
  }, 60_000)

  it('escapes a long string in pieces under the large-object threshold', () => {
    const value = `${'a'.repeat(300_000)}"${'記'.repeat(300_000)}`
    const pieces = [...stringifyStringPieces(value)]
    expect(pieces.join('')).toBe(JSON.stringify(value))
    // 32 Ki code units at most 64 KiB, plus an escaped quote: under V8's 128 KiB large objects.
    expect(Math.max(...pieces.map((piece) => piece.length))).toBeLessThanOrEqual(32 * 1024 + 1)
  })

  it('rejects what JSON.parse rejects', async () => {
    for (const text of [
      '',
      ' ',
      '[1,]',
      '{"a":1,}',
      '{"a" 1}',
      '{a:1}',
      '01',
      '1.',
      '+1',
      '"unterminated',
      '"tab\there"',
      `"${'x'.repeat(PIECE * 2)}\u0001"`,
      '"bad \\x escape"',
      '[1] 2',
      'nul',
      '[',
    ]) {
      expect(() => JSON.parse(text)).toThrow(SyntaxError)
      await expect(parseJsonInSlices(text)).rejects.toThrow(SyntaxError)
    }
  })

  it('escapes a long string in pieces to exactly JSON.stringify', () => {
    const value = `${'a'.repeat(PIECE - 1)}😀"\n${'\ud800'}${'é'.repeat(PIECE)}`
    expect([...stringifyStringPieces(value)].join('')).toBe(JSON.stringify(value))
  })
})
