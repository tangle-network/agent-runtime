/**
 * A wall-clock ceiling a test asserts on a duration it measured: an event-loop turn, a replay's
 * wall time. Past the ceiling it throws `TimingCeilingError`, which carries the measurement as
 * data, and the gate reporter (gate-test-run-reporter.ts) counts the case as a timing failure.
 *
 * A gate host under CPU pressure stretches these durations without any change to the code:
 * agent-runtime #3202 measured a 358 ms turn against the 200 ms ceiling of
 * sql-blob-replay-event-loop's synchronous-driver write at host CPU some avg60 37.7 on beelink1
 * (15 Dec), one of three such reds that night. beelink-gate reads the reporter's line and ends a
 * red whose every failed case failed only a ceiling under host pressure as inconclusive (exit 75)
 * and places it again; a red with any other failure, or under low pressure, stays a red.
 *
 * Use it only for durations. A count, a size or a value keeps its own `expect`.
 */
export const TIMING_CEILING_ERROR = 'TimingCeilingError'

export interface TimingCeiling {
  /** What was timed, short and stable across runs: `sql-blob-write loop delay max`. */
  readonly name: string
  readonly measured_ms: number
  readonly ceiling_ms: number
}

export class TimingCeilingError extends Error {
  /** Read by the gate reporter from the serialized error; own and enumerable so it survives. */
  readonly gateTimingCeiling: TimingCeiling

  constructor(ceiling: TimingCeiling, inclusive: boolean) {
    super(
      `${ceiling.name}: measured ${ceiling.measured_ms} ms, ${inclusive ? 'over' : 'at or over'} its ${ceiling.ceiling_ms} ms ceiling`,
    )
    this.name = TIMING_CEILING_ERROR
    this.gateTimingCeiling = ceiling
  }
}

/**
 * Fails the test with a `TimingCeilingError` unless `measuredMs` is under `ceilingMs`, or at
 * most `ceilingMs` with `inclusive`. A measurement that is not a finite number fails as an
 * ordinary error: it is a broken measurement, not a slow one.
 */
export function expectWithinCeiling(
  name: string,
  measuredMs: number,
  ceilingMs: number,
  { inclusive = false }: { inclusive?: boolean } = {},
): void {
  if (!Number.isFinite(measuredMs) || !Number.isFinite(ceilingMs)) {
    throw new Error(
      `${name}: measured ${measuredMs} ms against ${ceilingMs} ms; both must be finite`,
    )
  }
  if (inclusive ? measuredMs <= ceilingMs : measuredMs < ceilingMs) return
  throw new TimingCeilingError({ name, measured_ms: measuredMs, ceiling_ms: ceilingMs }, inclusive)
}
