import { setImmediate as nextTurn } from 'node:timers/promises'

/** Share one time budget across rows and the work inside a single large recording. */
export function replaySlice() {
  let deadline = performance.now() + 8
  return () => {
    if (performance.now() < deadline) return undefined
    return nextTurn().then(() => {
      deadline = performance.now() + 8
    })
  }
}
