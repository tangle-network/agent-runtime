import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DownMessageEvent } from '../../src/mcp/tools/coordination-messages'
import { createSteerAcknowledger } from '../../src/runtime/supervise/driver-control-acknowledgers'
import {
  readWorkerSteerAcknowledgement,
  writeWorkerSteer,
} from '../../src/runtime/supervise/run-layout'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('control poll reads new bytes only (#2430)', () => {
  it('input sealing joins current root admissions while a child steer is still pending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'control-root-input-'))
    dirs.push(dir)
    const childStarted = Promise.withResolvers<void>()
    const releaseChild = Promise.withResolvers<void>()
    const received: string[] = []
    const ack = createSteerAcknowledger({
      dir,
      ownerId: 'root',
      now: Date.now,
      deliverRoot: (message) => {
        received.push(message.messageId)
        return true
      },
      coord: {
        steerWorker: async (worker, message) => {
          childStarted.resolve()
          await releaseChild.promise
          return {
            receiptId: 'child-receipt',
            toWorker: worker,
            instruction: message,
            instructionDigest: 'digest',
            delivered: true,
            outcome: 'delivered',
          }
        },
      },
    })
    await ack.pass('turn')
    writeWorkerSteer('', '', 'root:s0', { eventDir: dir, operationId: 'a-child', message: 'first' })
    writeWorkerSteer('', '', 'root', { eventDir: dir, operationId: 'b-root', message: 'second' })
    const poll = ack.pass('turn')
    try {
      await childStarted.promise
      // Both sealers must observe the committed root message, including the one which found
      // the other's async claim in progress. The blocking child's receipt has not arrived.
      await Promise.all(
        [0, 1].map(async () => {
          await ack.flushRootSteers()
          expect(received).toEqual(['b-root'])
        }),
      )
    } finally {
      releaseChild.resolve()
      await poll
    }
    expect(readWorkerSteerAcknowledgement(dir, 'a-child')?.effect).toBe('delivered')
    expect(received).toEqual(['b-root'])
  })

  it('a boundary pass leaves a new worker steer for the next turn, including one admitted during delivery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'control-poll-steer-'))
    dirs.push(dir)
    const delivered: string[] = []
    const deliveredTo = (workerId: string, instruction: string): DownMessageEvent => ({
      receiptId: 'r',
      toWorker: workerId,
      instruction,
      instructionDigest: 'd',
      delivered: true,
      outcome: 'delivered',
    })
    const ack = createSteerAcknowledger({
      dir,
      now: () => Date.parse('2026-11-07T00:00:01.000Z'),
      ownerId: 'run',
      coord: {
        steerWorker: async (workerId, instruction) => {
          delivered.push(workerId)
          if (workerId === 'run:s0') {
            writeWorkerSteer('', '', 'run:s1', {
              operationId: 'op-b',
              message: 'later',
              source: 'test',
              eventDir: dir,
            })
            await ack.pass('boundary')
          }
          return deliveredTo(workerId, instruction)
        },
      },
    })
    await ack.pass('turn')
    writeWorkerSteer('', '', 'run:s0', {
      operationId: 'op-a',
      message: 'first',
      source: 'test',
      eventDir: dir,
    })
    await ack.pass('boundary')
    expect(delivered).toEqual([])
    await ack.pass('turn')
    expect(delivered).toEqual(['run:s0'])
    expect(readWorkerSteerAcknowledgement(dir, 'op-b')).toBeUndefined()
    await ack.pass('turn')
    expect(delivered).toEqual(['run:s0', 'run:s1'])
    expect(readWorkerSteerAcknowledgement(dir, 'op-b')?.effect).toBe('delivered')
  })
})
