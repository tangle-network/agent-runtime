/**
 * This thread's CPU time in milliseconds. It counts only work done, so a busy machine that
 * leaves the thread waiting adds nothing. Node before 23.9 reports the whole process.
 */
export function threadCpuMs(): number {
  const usage =
    (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage?.() ?? process.cpuUsage()
  return (usage.user + usage.system) / 1000
}

/** Sample the event loop until `stop`, which returns the most CPU any one turn used. */
export function watchTurnCpu() {
  let last = threadCpuMs()
  let maxMs = 0
  const tick = () => {
    const cpu = threadCpuMs()
    maxMs = Math.max(maxMs, cpu - last)
    last = cpu
  }
  const timer = setInterval(tick, 2)
  return {
    stop(): number {
      clearInterval(timer)
      tick()
      return maxMs
    },
  }
}
