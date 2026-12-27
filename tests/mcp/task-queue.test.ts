import { describe, expect, it } from 'vitest'
import { DelegationTaskQueue, hashIdempotencyInput } from '../../src/mcp/task-queue'
import type { DelegateCodeArgs } from '../../src/mcp/types'

const codeArgs: DelegateCodeArgs = { goal: 'fix bug', repoRoot: '/repo' }

describe('DelegationTaskQueue.submit', () => {
  it('records failure when the run function throws', async () => {
    const queue = new DelegationTaskQueue()
    const { taskId } = queue.submit({
      profile: 'coder',
      args: codeArgs,
      run: async () => {
        throw new Error('runner exploded')
      },
    })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    const status = queue.status(taskId)
    expect(status?.status).toBe('failed')
    expect(status?.error?.message).toBe('runner exploded')
    expect(status?.error?.kind).toBe('Error')
  })

  it('reuses a taskId when idempotencyKey matches a known record', () => {
    const queue = new DelegationTaskQueue()
    const key = hashIdempotencyInput({ x: 1 })
    const a = queue.submit({
      profile: 'coder',
      args: codeArgs,
      idempotencyKey: key,
      run: async () => ({}) as never,
    })
    const b = queue.submit({
      profile: 'coder',
      args: codeArgs,
      idempotencyKey: key,
      run: async () => ({}) as never,
    })
    expect(b.reused).toBe(true)
    expect(b.taskId).toBe(a.taskId)
  })
})

describe('DelegationTaskQueue.cancel', () => {
  it('aborts an in-flight run and marks the record cancelled', async () => {
    const queue = new DelegationTaskQueue()
    let abortObserved = false
    const { taskId } = queue.submit({
      profile: 'coder',
      args: codeArgs,
      run: async (ctx) =>
        new Promise<never>((_, reject) => {
          ctx.signal.addEventListener('abort', () => {
            abortObserved = true
            reject(new DOMException('aborted', 'AbortError'))
          })
        }),
    })
    await new Promise((r) => setImmediate(r))
    expect(queue.cancel(taskId)).toBe(true)
    await new Promise((r) => setImmediate(r))
    const status = queue.status(taskId)
    expect(status?.status).toBe('cancelled')
    expect(status?.error?.kind).toBe('CancelledError')
    expect(abortObserved).toBe(true)
  })

  it('returns false for unknown taskIds and is idempotent on terminal records', async () => {
    const queue = new DelegationTaskQueue()
    expect(queue.cancel('nope')).toBe(false)
    const { taskId } = queue.submit({
      profile: 'coder',
      args: codeArgs,
      run: async () => {
        throw new Error('synthetic failure')
      },
    })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    expect(queue.status(taskId)?.status).toBe('failed')
    expect(queue.cancel(taskId)).toBe(false)
  })
})

describe('hashIdempotencyInput', () => {
  it('differs when nested values differ', () => {
    expect(hashIdempotencyInput({ a: 1 })).not.toBe(hashIdempotencyInput({ a: 2 }))
  })
})
