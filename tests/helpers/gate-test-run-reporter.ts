import type { Reporter, SerializedError, TestModule, TestRunEndReason } from 'vitest/node'
import { TIMING_CEILING_ERROR, type TimingCeiling } from './timing-ceiling'

/**
 * Prints one machine-readable line after each vitest run, which beelink-gate reads
 * (dotfiles-private claude/tools/beelink_gate_timing.py):
 *
 *   gate: test-run {"runner":"vitest","gate_run":"<BEELINK_GATE_RUN>","reason":"failed","failed":1,"timing_failed":1,"errors":0,
 *                   "timing":[{"test":"<file> > <suite> > <case>","name":"...","measured_ms":358.2,"ceiling_ms":200}]}
 *
 * `failed` counts failed test cases; `timing_failed` those whose every error is a
 * `TimingCeilingError` (timing-ceiling.ts); `errors` the failures no case owns (a file that did
 * not load, a suite hook, an unhandled error). The gate ends a red as inconclusive only when
 * every failure is a timing ceiling and its host was under CPU pressure; it never reads an
 * assertion's wording, so a ceiling counts only through `expectWithinCeiling`. `gate_run` is the
 * gate step's BEELINK_GATE_RUN (null outside a gate): the gate counts only lines carrying its own,
 * so a nested gate's or a captured child run's line never speaks for it.
 */
export default class GateTestRunReporter implements Reporter {
  onTestRunEnd(
    testModules: ReadonlyArray<TestModule>,
    unhandledErrors: ReadonlyArray<SerializedError>,
    reason: TestRunEndReason,
  ): void {
    let failed = 0
    let timingFailed = 0
    let errors = unhandledErrors.length
    const timing: (TimingCeiling & { test: string })[] = []
    for (const module of testModules) {
      errors += module.errors().length
      for (const suite of module.children.allSuites()) errors += suite.errors().length
      for (const test of module.children.allTests('failed')) {
        failed++
        const ceilings = (test.result().errors ?? []).map(ceilingOf)
        if (ceilings.length === 0 || ceilings.some((ceiling) => ceiling === undefined)) continue
        timingFailed++
        const name = `${module.relativeModuleId} > ${test.fullName}`
        for (const ceiling of ceilings) if (ceiling) timing.push({ test: name, ...ceiling })
      }
    }
    const run = {
      runner: 'vitest',
      gate_run: process.env.BEELINK_GATE_RUN ?? null,
      reason,
      failed,
      timing_failed: timingFailed,
      errors,
      timing,
    }
    process.stdout.write(`gate: test-run ${JSON.stringify(run)}\n`)
  }
}

/** The ceiling a serialized `TimingCeilingError` carries, or undefined for any other error. */
function ceilingOf(error: SerializedError): TimingCeiling | undefined {
  if (error.name !== TIMING_CEILING_ERROR) return undefined
  const ceiling = error.gateTimingCeiling as Partial<TimingCeiling> | undefined
  if (
    !ceiling ||
    typeof ceiling.name !== 'string' ||
    !Number.isFinite(ceiling.measured_ms) ||
    !Number.isFinite(ceiling.ceiling_ms)
  ) {
    return undefined
  }
  return {
    name: ceiling.name,
    measured_ms: ceiling.measured_ms as number,
    ceiling_ms: ceiling.ceiling_ms as number,
  }
}
