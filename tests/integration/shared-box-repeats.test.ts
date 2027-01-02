import { expect, it } from 'vitest'
import { resilientBox, transientRetry } from '../../src/runtime/shared-box-retry'
import type { SharedBoxHandle, SharedBoxProcess } from '../../src/runtime/shared-box-worker'

/** What the SDK raises when a call was sent and its answer never came. */
const answerLost = () =>
  Object.assign(new Error('bad gateway'), { status: 502, mayHaveExecuted: true, retryable: false })

it('sends a command that may have run only once, and a refused one again', async () => {
  let sent = 0
  const call = (failure: () => Error) => async () => {
    sent += 1
    if (sent === 1) throw failure()
    return 'done'
  }
  await expect(transientRetry(call(answerLost), { delayMs: 1 })).rejects.toThrow('bad gateway')
  expect(sent).toBe(1)

  sent = 0
  const refused = () => Object.assign(new Error('platform_unavailable'), { status: 503 })
  await expect(transientRetry(call(refused), { delayMs: 1 })).resolves.toBe('done')
  expect(sent).toBe(2)
})

it('starts one process when the answer to a launch is lost', async () => {
  const launched: Array<{ pid: number; command: string; cwd?: string }> = []
  let requests = 0
  const box = {
    process: {
      async spawnExact(command, _args, options) {
        requests += 1
        // As the Sandbox: it takes a key only for a launch without the box's environment.
        if (options && 'idempotencyKey' in options) throw new Error('requires inheritEnv: false')
        const process = { pid: 100 + launched.length, command, cwd: options?.cwd }
        launched.push(process)
        if (requests === 1) throw answerLost()
        return process as unknown as SharedBoxProcess
      },
      list: async () => launched,
      get: async (pid) =>
        (launched.find((one) => one.pid === pid) ?? null) as SharedBoxProcess | null,
    },
  } as unknown as SharedBoxHandle
  const shared = resilientBox(box, 1)
  const launch = { cwd: '/work/w-1' }

  const first = await shared.spawnInDirectory('/usr/bin/env', ['opencode'], launch, new Set())
  expect([requests, launched.length, first.pid]).toEqual([1, 1, 100])
  // The worker's next launch is a new process, even with the same words in the same folder.
  const known = new Set([first.pid])
  const second = await shared.spawnInDirectory('/usr/bin/env', ['opencode'], launch, known)
  expect([launched.length, second.pid]).toEqual([2, 101])
})
