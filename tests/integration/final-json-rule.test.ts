// A pure rule over text: a real process or HTTP hop adds no way to break it, and the paired Bridge
// run of the same cases is skipped here because it needs an installed Bridge.
import { expect, it } from 'vitest'
import { finalJson } from '../../src/runtime/environment-provider/final-json'
import { finalJsonCases } from './fixtures/final-json-cases'

it.each(finalJsonCases)('final JSON: %s', (_rule, message, settles) => {
  if (settles === undefined) expect(() => finalJson(message)).toThrow(SyntaxError)
  else expect(finalJson(message)).toEqual(settles)
})
