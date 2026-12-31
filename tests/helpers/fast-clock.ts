import { onTestFinished, vi } from 'vitest'

/** How many times faster than the wall the clock of {@link fastClock} runs. */
export const SPEED = 100

/** Speed up `Date` and `setTimeout` until the running test ends. Returns the fast clock's now. */
export function fastClock(): () => number {
  const RealDate = Date
  const start = RealDate.now()
  const now = () => Math.round(start + (RealDate.now() - start) * SPEED)
  const realTimeout = globalThis.setTimeout
  vi.stubGlobal(
    'Date',
    class extends RealDate {
      constructor(...args: [] | [number | string]) {
        if (args.length === 0) super(now())
        else super(args[0])
      }
      static override now = now
    },
  )
  vi.stubGlobal('setTimeout', (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    realTimeout(run, ms / SPEED, ...args),
  )
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  return now
}
