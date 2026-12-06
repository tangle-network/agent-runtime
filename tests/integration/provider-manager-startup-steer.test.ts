import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  readWorkerSteerAcknowledgement,
  supervisorRunDir,
  writeWorkerSteer,
} from '../../src/runtime'
import {
  type Executables,
  prepareExecutables,
  rootId,
  withFixture,
} from './fixtures/uncertain-create-harness'
import { object, readRecords } from './fixtures/uncertain-create-protocol'

let bundle: string
let executables: Executables
beforeAll(async () => {
  ;({ bundle, executables } = await prepareExecutables())
})
afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true })
})

it('delivers steers waiting before and during placement to the first exact native manager execution', async () => {
  await withFixture(
    'accepted',
    executables,
    async (fixture) => {
      const root = join(fixture.directory, 'run')
      const dir = supervisorRunDir(root, rootId)
      const messages = [
        {
          operationId: 'before-start',
          message: 'Check the original measurements.',
          interrupt: false,
        },
        {
          operationId: 'during-create',
          message: 'Inspect the source data first.',
          interrupt: true,
        },
      ] as const
      await fixture.control({ holdRootStartup: true })
      const write = (message: (typeof messages)[number]) =>
        writeWorkerSteer(root, rootId, rootId, message)
      expect(write(messages[0]).replayed).toBe(false)
      await fixture.resume()
      await fixture.wait('real provider is acquiring the manager environment', async () =>
        (await fixture.state()).requests.some(
          (row) => row.kind === 'create' && row.profile === 'root',
        ),
      )
      expect(write(messages[1]).replayed).toBe(false)
      await fixture.wait('the supervisor claimed both requests during placement', async () =>
        messages.every(({ operationId }) =>
          readWorkerSteerAcknowledgement(dir, operationId)?.detail.startsWith(
            'queued in the root inbox',
          ),
        ),
      )
      expect((await fixture.state()).runs).toHaveLength(0)
      await fixture.control({ releasePlacement: true })
      await fixture.wait(
        'the exact native inbox accepted both operations before any tool ran',
        async () =>
          messages.every(
            ({ operationId }) =>
              readWorkerSteerAcknowledgement(dir, operationId)?.deliveryStage === 'queued',
          ),
      )
      const state = await fixture.state()
      expect(state.runs).toHaveLength(1)
      expect(state.requests.some((row) => row.kind === 'mcp-call')).toBe(false)
      const execution = state.runs[0]!
      const native = state.requests.filter((row) => row.kind === 'native-steer')
      expect(native).toHaveLength(messages.length)
      for (const message of messages) {
        expect(native).toContainEqual(
          expect.objectContaining({
            instruction: {
              run: execution.runControlRef,
              operationId: message.operationId,
              interrupt: message.interrupt,
              message: expect.stringContaining(message.message),
            },
          }),
        )
        expect(write(message)).toMatchObject({
          replayed: true,
          acknowledgement: {
            effect: 'delivered',
            deliveryStage: 'queued',
            messageId: message.operationId,
          },
        })
      }
      await fixture.control({ releaseFirstTool: true, finish: true })
      await fixture.wait('coordinator settled the accepted result', async () =>
        fixture.outcomes().some((row) => row.kind === 'settled'),
      )
      const ended = await fixture.state()
      expect(ended.failures).toEqual([])
      expect(ended.requests.filter((row) => row.kind === 'native-steer')).toHaveLength(
        messages.length,
      )
      expect(ended.requests.some((row) => row.kind === 'mcp-call')).toBe(true)
      const journal = readRecords(join(root, 'coordination-log.jsonl'))
      for (const { operationId, message } of messages) {
        expect(
          journal.some(
            (row) =>
              object(row.event).type === 'lead-message' &&
              object(object(row.event).message).messageId === operationId,
          ),
        ).toBe(false)
        expect(
          ended.requests
            .filter((row) => row.kind === 'mcp-call')
            .some((row) => JSON.stringify(row.result).includes(message)),
        ).toBe(false)
      }
    },
    { coordinator: false },
  )
}, 120_000)
