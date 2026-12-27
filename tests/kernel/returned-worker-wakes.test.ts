import { afterEach, expect, it, vi } from 'vitest'
import {
  bindReturnedWorkerWakes,
  ReturnedWorkerWakes,
} from '../../src/runtime/supervise/returned-worker-wakes'

afterEach(() => vi.useRealTimers())

function noRoom(retryAfterMs = 0) {
  return Object.assign(new Error('Region has no room'), {
    code: 'HOST_SLOT_UNAVAILABLE',
    retryAfterMs,
  })
}

it('shares the private queue only with nested scopes of the same root', () => {
  const supplied = {
    'runtime.returnedWorkerWakes': {
      resume: () => {
        throw new Error('caller queue')
      },
    },
  }
  const root = bindReturnedWorkerWakes(supplied, 0)
  expect(root.wakes).toBeInstanceOf(ReturnedWorkerWakes)
  expect(bindReturnedWorkerWakes({ ...root.seams }, 1).wakes).toBe(root.wakes)
  expect(bindReturnedWorkerWakes(root.seams, 0).wakes).not.toBe(root.wakes)
})

it('caps local backoff at five minutes, respects longer provider advice and isolates runs and providers', async () => {
  vi.useFakeTimers()
  const run = new ReturnedWorkerWakes()
  const otherRun = new ReturnedWorkerWakes()
  const start = Date.now()
  const signal = new AbortController().signal
  const deadline = start + 4_000_000
  const waits: number[] = []
  const attemptTimes: number[] = []
  const attempts = async () => {
    attemptTimes.push(Date.now() - start)
    if (attemptTimes.length === 11)
      throw Object.assign(noRoom(700_000), { code: 'SPARE_CAPACITY_UNAVAILABLE' })
    if (attemptTimes.length <= 12) throw noRoom()
  }
  const result = run.resume('west', attempts, signal, deadline, undefined, (_refusal, at) =>
    waits.push(at - Date.now()),
  )
  await vi.advanceTimersByTimeAsync(0)
  const independent = vi.fn(async () => {})
  await Promise.all([
    otherRun.resume('west', independent, signal, deadline, undefined, vi.fn()),
    run.resume('east', independent, signal, deadline, undefined, vi.fn()),
  ])
  expect(independent).toHaveBeenCalledTimes(2)
  expect(attemptTimes).toEqual([0])
  const gaps = [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 700000, 300000]
  for (const gap of gaps) await vi.advanceTimersByTimeAsync(gap)
  await result
  expect(waits).toEqual(gaps)
  expect(attemptTimes.slice(1)).toEqual(
    gaps.map((_, index) => gaps.slice(0, index + 1).reduce((sum, ms) => sum + ms, 0)),
  )
})

it('ends the cancelled probe before handing over and reuses only a still-current refusal', async () => {
  vi.useFakeTimers()
  const run = new ReturnedWorkerWakes()
  const controller = new AbortController()
  const next = new AbortController()
  let endRequest!: () => void
  let calls = 0
  const probe = async () => {
    if (++calls === 1) throw noRoom()
    // Even cancellation may precede the SDK finishing its in-flight HTTP request.
    await new Promise<void>((resolve) => {
      endRequest = resolve
    })
    throw controller.signal.reason
  }
  const first = run
    .resume('west', probe, controller.signal, undefined, undefined, vi.fn())
    .catch(String)
  await vi.advanceTimersByTimeAsync(1_000)
  const follower = vi.fn(async () => {
    throw noRoom(5000)
  })
  const second = run
    .resume('west', follower, next.signal, undefined, undefined, vi.fn())
    .catch(String)
  controller.abort(new Error('cancelled returning worker'))
  await vi.advanceTimersByTimeAsync(0)
  expect(follower).not.toHaveBeenCalled()
  endRequest()
  await first
  await vi.advanceTimersByTimeAsync(0)
  expect(follower).toHaveBeenCalledTimes(1)
  next.abort(new Error('cancelled second worker'))
  await second
  const survivor = new AbortController()
  const held = vi.fn(async () => {})
  const joined = run
    .resume('west', held, survivor.signal, undefined, undefined, vi.fn())
    .catch(String)
  await vi.advanceTimersByTimeAsync(4999)
  expect(held).not.toHaveBeenCalled()
  survivor.abort()
  await joined
  await vi.advanceTimersByTimeAsync(1)
  const waits: number[] = []
  const fresh = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(noRoom())
    .mockResolvedValue(undefined)
  const saved = run.resume(
    'west',
    fresh,
    new AbortController().signal,
    undefined,
    undefined,
    (_refusal, at) => waits.push(at - Date.now()),
  )
  await vi.advanceTimersByTimeAsync(1000)
  await saved
  expect(fresh).toHaveBeenCalledTimes(2)
  expect(waits).toEqual([1000])
})

it('does not ask again at or after its deadline, including behind another worker', async () => {
  vi.useFakeTimers()
  const run = new ReturnedWorkerWakes()
  const start = Date.now()
  const signal = new AbortController().signal
  const wake = vi.fn(async () => {
    throw noRoom(7500)
  })
  const leadReport = vi.fn()
  const followerReport = vi.fn()
  const lead = run.resume('west', wake, signal, start + 7500, 100, leadReport).catch(String)
  await vi.advanceTimersByTimeAsync(0)
  const waiting = run.resume('west', wake, signal, undefined, 3000, followerReport).catch(String)
  expect(leadReport).toHaveBeenCalledWith(expect.any(Error), start + 7500, start + 7500)
  expect(followerReport).toHaveBeenCalledWith(expect.any(Error), start + 7500, start + 3000)
  await vi.advanceTimersByTimeAsync(3000)
  expect(await waiting).toContain('Region has no room')
  await vi.advanceTimersByTimeAsync(4500)
  expect(await lead).toContain('Region has no room')
  expect(wake).toHaveBeenCalledTimes(1)
})

it('lets an untried host wake during the original worker’s repeated refusals', async () => {
  vi.useFakeTimers()
  const queue = new ReturnedWorkerWakes()
  const signal = new AbortController().signal
  const start = Date.now()
  const probes: Array<[string, number]> = []
  let full = true
  const first = queue.resume(
    'west',
    async () => {
      probes.push(['first', Date.now() - start])
      if (full) throw noRoom()
    },
    signal,
    undefined,
    undefined,
    vi.fn(),
  )
  await vi.advanceTimersByTimeAsync(0)
  // The second worker arrives after the first refusal, while the provider cooldown is running.
  const second = queue.resume(
    'west',
    async () => {
      probes.push(['second', Date.now() - start])
    },
    signal,
    undefined,
    undefined,
    vi.fn(),
  )
  await vi.advanceTimersByTimeAsync(999)
  expect(probes).toEqual([['first', 0]])
  await vi.advanceTimersByTimeAsync(1)
  await second
  expect(probes).toEqual([
    ['first', 0],
    ['second', 1000],
    ['first', 1000],
  ])
  full = false
  await vi.advanceTimersByTimeAsync(1000)
  await first
  expect(probes.at(-1)).toEqual(['first', 2000])
})

it('advances the queue immediately when a worker fails for a reason unrelated to capacity', async () => {
  vi.useFakeTimers()
  const queue = new ReturnedWorkerWakes()
  const signal = new AbortController().signal
  const refusal = new Error('The stopped workspace no longer exists')
  const blocked = Promise.withResolvers<void>()
  const report = vi.fn()
  const first = queue.resume(
    'west',
    async () => {
      await blocked.promise
      throw refusal
    },
    signal,
    undefined,
    undefined,
    report,
  )
  const caught = first.catch((cause) => cause)
  const available = vi.fn(async () => {})
  const second = queue.resume('west', available, signal, undefined, undefined, report)
  await vi.advanceTimersByTimeAsync(0)
  expect(available).not.toHaveBeenCalled()
  blocked.resolve()
  expect(await caught).toBe(refusal)
  await second
  expect(available).toHaveBeenCalledTimes(1)
  expect(report).not.toHaveBeenCalled()
})

it('retains retry advice received as the current asker is cancelled', async () => {
  vi.useFakeTimers()
  const queue = new ReturnedWorkerWakes()
  const firstStop = new AbortController()
  const reply = Promise.withResolvers<void>()
  const first = queue
    .resume('west', () => reply.promise, firstStop.signal, undefined, undefined, vi.fn())
    .catch(String)
  const probe = vi.fn(async () => {})
  const second = queue.resume(
    'west',
    probe,
    new AbortController().signal,
    undefined,
    undefined,
    vi.fn(),
  )
  await vi.advanceTimersByTimeAsync(0)
  firstStop.abort(new Error('worker cancelled'))
  reply.reject(noRoom(7000))
  await first
  await vi.advanceTimersByTimeAsync(6999)
  expect(probe).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await second
  expect(probe).toHaveBeenCalledTimes(1)
})
