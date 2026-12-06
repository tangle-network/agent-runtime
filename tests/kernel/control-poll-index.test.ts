import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DownMessageEvent } from '../../src/mcp/tools/coordination-messages'
import {
  createCancelAcknowledger,
  createSteerAcknowledger,
} from '../../src/runtime/supervise/driver-control-acknowledgers'
import {
  cancelWorker,
  readWorkerCancellation,
  readWorkerSteerAcknowledgement,
  writeWorkerSteer,
} from '../../src/runtime/supervise/run-layout'
import type { Scope } from '../../src/runtime/supervise/types'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('control poll reads new bytes only (#2430)', () => {
  it('a later pass keeps a consumed journal death after that prefix and the inbox are destroyed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'control-poll-'))
    dirs.push(dir)
    const journal = join(dir, 'spawn-journal.jsonl')
    const line = (id: string, at: string) =>
      `${JSON.stringify({ kind: 'event', root: 'run', event: { kind: 'settled', id, status: 'down', at } })}\n`
    writeFileSync(journal, line('run:s0:s1', '2026-11-07T00:00:02.000Z'))
    const scope = {
      view: { root: 'run', nodes: [{ id: 'run:s0', label: 'lead', status: 'cancelled' }] },
    } as Scope<unknown>
    const ack = createCancelAcknowledger({
      dir,
      scope,
      now: () => Date.parse('2026-11-07T00:00:01.000Z'),
      ownerId: 'run',
      controlScope: 'run',
      coord: {
        settled: () => [],
        abortWorker: (ref) => (ref === 'run:s0' ? { id: 'run:s0', label: 'lead' } : undefined),
      },
    })
    ack.pass('turn')
    writeFileSync(journal, Buffer.alloc(readFileSync(journal).length, 0x78))
    cancelWorker(dir, 'run:s0', 'op-1', { source: 'test' })
    ack.pass('turn')
    const inbox = readFileSync(join(dir, 'cancellations', 'requests.ndjson'))
    writeFileSync(join(dir, 'cancellations', 'requests.ndjson'), Buffer.alloc(inbox.length, 0x78))
    ack.pass('turn')
    expect(readWorkerCancellation(dir, 'op-1')?.terminated).toEqual(['run:s0', 'run:s0:s1'])
    writeFileSync(
      journal,
      Buffer.concat([
        readFileSync(journal),
        Buffer.from(line('run:s0:s2', '2026-11-07T00:00:03.000Z')),
      ]),
    )
    ack.pass('turn')
    expect(readWorkerCancellation(dir, 'op-1')?.terminated).toEqual([
      'run:s0',
      'run:s0:s1',
      'run:s0:s2',
    ])
  })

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
