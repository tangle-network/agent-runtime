import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { terminateProcessTreeAndConfirm } from '../../src/runtime/process-tree'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// A group still present when the window ends fails termination, which names the group.
it('reports a process group that stays present after SIGKILL', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const group = 2 ** 22 + 4_321
  const kill = process.kill.bind(process)
  const signals: Array<string | number | undefined> = []
  vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
    if (pid !== -group) return kill(pid, signal)
    signals.push(signal)
    return true
  })
  const child = { pid: group, kill: () => true } as unknown as ChildProcess

  const termination = terminateProcessTreeAndConfirm(child, () => false, 'process-tree test')
  const failed = expect(termination).rejects.toThrow(
    `process-tree test: process group ${group} survived SIGKILL`,
  )
  await vi.advanceTimersByTimeAsync(11_000)
  await failed

  expect(signals.filter((signal) => signal !== 0)).toEqual(['SIGTERM', 'SIGKILL'])
})

// A killed member stays visible to kill(-pgid, 0) until its reaper collects it, which a loaded
// host delays past a second. Terminating the group waits for that, as SIGKILL cannot be survived.
it('waits for a SIGKILLed process group that disappears late', async () => {
  if (process.platform === 'win32') return
  const child = spawn(
    process.execPath,
    ['-e', `process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)`],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  )
  let closed = false
  child.on('close', () => {
    closed = true
  })
  const group = child.pid!
  try {
    await once(child.stdout!, 'data')
    const kill = process.kill.bind(process)
    let killedAt: number | undefined
    vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid === -group && signal === 'SIGKILL') killedAt ??= Date.now()
      // The group is reported present for 1.5 s after SIGKILL, as an unreaped member would be.
      if (pid === -group && signal === 0 && killedAt !== undefined && Date.now() < killedAt + 1_500)
        return true
      return kill(pid, signal)
    })

    await terminateProcessTreeAndConfirm(child, () => closed, 'process-tree test')

    expect(killedAt).toBeTypeOf('number')
    expect(Date.now() - killedAt!).toBeGreaterThanOrEqual(1_500)
    vi.restoreAllMocks()
    expect(() => process.kill(-group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  } finally {
    vi.restoreAllMocks()
    try {
      process.kill(-group, 'SIGKILL')
    } catch {
      // Termination already removed the group.
    }
  }
})
