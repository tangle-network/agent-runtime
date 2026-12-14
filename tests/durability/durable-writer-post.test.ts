import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, it } from 'vitest'
import { DURABLE_WRITER_STALL_WARNING, durableCallAsync } from '../../src/durable/durable-writer'

const priorStall = process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS
afterEach(() => {
  if (priorStall === undefined) delete process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS
  else process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS = priorStall
})

it('forgets a call whose arguments cannot reach the writer and keeps the writer usable', async () => {
  // Start the writer under the default window so its startup is not judged.
  await expect(durableCallAsync({ name: 'noSuchOperation', args: [] })).rejects.toThrow(
    /no operation named noSuchOperation/,
  )
  process.env.AGENT_RUNTIME_DURABLE_WRITER_STALL_MS = '100'
  const stalls: string[] = []
  const onWarning = (warning: Error & { code?: string }) => {
    if (warning.code === DURABLE_WRITER_STALL_WARNING) stalls.push(warning.message)
  }
  process.on('warning', onWarning)
  try {
    const unsendable = { name: 'writeAtomicDurableFile', args: [() => undefined] }
    await expect(durableCallAsync(unsendable)).rejects.toThrow(/could not be cloned/)
    await expect(durableCallAsync({ name: 'noSuchOperation', args: [] })).rejects.toThrow(
      /no operation named noSuchOperation/,
    )
    // A call left registered would report the idle writer as stalled in every window.
    await delay(600)
    expect(stalls.filter((message) => message.includes('writeAtomicDurableFile'))).toEqual([])
  } finally {
    process.off('warning', onWarning)
  }
})
