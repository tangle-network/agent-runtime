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

it('starts one process when the answer to a launch is lost, also when it has already ended', async () => {
  const launched = new Map<string, SharedBoxProcess>()
  let requests = 0
  const box = {
    process: {
      async spawnExact(_executable, _args, options) {
        requests += 1
        const key = options?.idempotencyKey ?? `no-key-${requests}`
        const known = launched.get(key) ?? ({ pid: 100 + launched.size } as SharedBoxProcess)
        launched.set(key, known)
        if (requests === 1) throw answerLost()
        return known
      },
    },
  } as unknown as SharedBoxHandle
  const shared = resilientBox(box, 1)

  const first = await shared.spawn('/usr/bin/env', ['opencode'], { cwd: '/work/w-1' })
  expect([requests, launched.size, first.pid]).toEqual([2, 1, 100])
  // The worker's next launch is a new process, even with the same words in the same folder.
  const second = await shared.spawn('/usr/bin/env', ['opencode'], { cwd: '/work/w-1' })
  expect([launched.size, second.pid]).toEqual([2, 101])
})
