import { describe, expect, it } from 'vitest'
import { expectWithinCeiling } from '../../helpers/timing-ceiling'

// GATE_CASES selects which cases fail: "timing" (a ceiling only), "mixed" (a ceiling and a value).
const cases = process.env.GATE_CASES ?? 'timing'

describe('ceilings', () => {
  it('writes a large blob without one long turn', () => {
    expectWithinCeiling('sql-blob-write loop delay max', 358.2, 200)
  })
  it('stays under an inclusive ceiling', () => {
    expectWithinCeiling('replay wall', 6456, 6456, { inclusive: true })
  })
  it.runIf(cases === 'mixed')('holds the expected prompt', () => {
    expect('You are re-entering a run').toContain('Read the files you already wrote')
  })
  it.runIf(cases === 'mixed')('fails a ceiling and a value in one case', () => {
    expect.soft(1).toBe(2)
    expectWithinCeiling('soft companion', 300, 200)
  })
})
