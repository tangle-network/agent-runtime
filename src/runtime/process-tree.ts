import type { ChildProcess } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

const processKillGraceMs = 250
/**
 * SIGKILL cannot be caught, so a group outlives it only while a member is still in the kernel
 * (uninterruptible I/O) or waits for its reaper, and `kill(-pgid, 0)` still finds it meanwhile.
 * A loaded gate host took longer than one second to clear killed harness processes, and those
 * runs failed as `survived SIGKILL` (release:check beelink1-50c0845a1108c5886d969306812d5e3f).
 * The window still ends the wait on a member stuck in the kernel.
 */
const processGroupExitConfirmMs = 10_000
const processGroupExitPollMs = 10

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return
    }
  }
  try {
    child.kill(signal)
  } catch {
    // The process may have exited between the timer and signal delivery.
  }
}

/** Terminate one owned process group and confirm its disappearance; detached sessions are outside it. */
export async function terminateProcessTreeAndConfirm(
  child: ChildProcess,
  leaderClosed: () => boolean,
  context = 'runLocalHarness',
): Promise<void> {
  signalProcessTree(child, 'SIGTERM')
  if (process.platform === 'win32' || typeof child.pid !== 'number') {
    const graceDeadline = Date.now() + processKillGraceMs
    while (!leaderClosed() && Date.now() < graceDeadline) {
      await delayUntilNextProcessCheck(graceDeadline)
    }
    if (!leaderClosed()) signalProcessTree(child, 'SIGKILL')
    return
  }
  const processGroupId = child.pid
  const graceDeadline = Date.now() + processKillGraceMs
  if (await waitForProcessGroupExit(processGroupId, graceDeadline)) return

  signalProcessTree(child, 'SIGKILL')
  const killDeadline = Date.now() + processGroupExitConfirmMs
  if (await waitForProcessGroupExit(processGroupId, killDeadline)) return
  throw new Error(
    `${context}: process group ${processGroupId} survived SIGKILL${groupMembers(processGroupId)}`,
  )
}

/**
 * The group's remaining Linux members as `pid state ppid`, so a failure shows whether they wait for
 * a reaper (Z) or are stuck in the kernel (D). Best effort; other platforms report nothing.
 */
function groupMembers(processGroupId: number): string {
  if (process.platform !== 'linux') return ''
  const members: string[] = []
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue
      let stat: string
      try {
        stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      } catch {
        continue
      }
      // The command name may contain spaces and parentheses; the fields after it do not.
      const [state, ppid, pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (Number(pgrp) === processGroupId) members.push(`${pid} ${state} ppid ${ppid}`)
    }
  } catch {
    return ''
  }
  return members.length > 0 ? ` (members: ${members.join(', ')})` : ' (no member left in /proc)'
}

async function waitForProcessGroupExit(processGroupId: number, deadline: number): Promise<boolean> {
  while (processGroupExists(processGroupId)) {
    if (Date.now() >= deadline) return false
    await delayUntilNextProcessCheck(deadline)
  }
  return true
}

async function delayUntilNextProcessCheck(deadline: number): Promise<void> {
  const delayMs = Math.min(processGroupExitPollMs, Math.max(0, deadline - Date.now()))
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
}

export function processGroupExists(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false
    return true
  }
}
