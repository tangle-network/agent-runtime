import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  FileResultBlobStore,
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

it.each(['none', 'before-seal', 'during-placement'] as const)(
  'carries a seat-paused steer in the first native input (restart: %s)',
  async (restart) => {
    await withFixture(
      'accepted',
      executables,
      async (fixture) => {
        const root = join(fixture.directory, 'run')
        const dir = supervisorRunDir(root, rootId)
        const message = {
          operationId: 'before-seal',
          message: 'Inspect the source data first.',
          interrupt: true,
        }
        await fixture.control({ holdRootStartup: true })
        await fixture.resume()
        await fixture.wait('the manager is paused on native seat selection', async () =>
          (await fixture.events()).some(
            (event) => event.kind === 'seat-paused' && event.id === rootId,
          ),
        )
        expect(writeWorkerSteer(root, rootId, rootId, message).replayed).toBe(false)
        await fixture.wait('the lead message is durable while the seat is paused', async () =>
          readRecords(join(root, 'coordination-log.jsonl')).some((row) => {
            const event = object(row.event)
            return (
              event.type === 'lead-message' &&
              object(event.message).messageId === message.operationId
            )
          }),
        )
        expect(
          (await fixture.events()).some(
            (event) => event.kind === 'execution-input' && event.id === rootId,
          ),
        ).toBe(false)
        await fixture.wait(
          'the durable claim is still queued',
          async () =>
            readWorkerSteerAcknowledgement(dir, message.operationId)?.detail.startsWith(
              'queued in the root inbox',
            ) === true,
        )
        if (restart === 'before-seal') {
          await fixture.killCoordinator()
          await fixture.resume()
        }
        await fixture.control({ grantSeat: true })
        await fixture.wait('the actual SDK is waiting for its first environment', async () =>
          (await fixture.state()).requests.some((row) => row.kind === 'placement-held'),
        )
        const sealed = (await fixture.events()).find(
          (event) => event.kind === 'execution-input' && event.id === rootId,
        )
        if (sealed?.kind !== 'execution-input') throw new Error('expected the sealed manager input')
        const input = await new FileResultBlobStore(join(root, 'blobs')).get(sealed.taskRef)
        expect(readWorkerSteerAcknowledgement(dir, message.operationId)?.effect).toBe('unknown')
        if (restart === 'during-placement') {
          await fixture.killCoordinator()
          await fixture.resume()
        }
        await fixture.control({ releasePlacement: true, finish: true })
        await fixture.wait(
          'native first tool returned before the SDK dispatch acknowledged',
          async () =>
            (await fixture.state()).requests.some(
              (row) => row.kind === 'dispatch-reply-after-first-tool',
            ),
        )
        const started = await fixture.state()
        const run = started.runs[0]!
        const dispatch = started.requests.find(
          (row) => row.kind === 'stream-http-request' && row.executionId === run.executionId,
        )
        const parts = object(dispatch?.input).parts
        if (!Array.isArray(parts) || typeof object(parts[0]).text !== 'string')
          throw new Error('missing SDK text input')
        const prompt = Buffer.from(String(object(parts[0]).text), 'base64').toString('utf8')
        expect(
          prompt,
          'the first native prompt must carry the admitted supervisor operation',
        ).toContain(
          `[SUPERVISOR OPERATION] "${message.operationId}"\n[SUPERVISOR] ${message.message}`,
        )
        expect(prompt).toBe(input)
        expect(sealed.leadMessageIds).toEqual([message.operationId])
        await fixture.wait(
          'dispatched root input is offered to the sender',
          async () =>
            readWorkerSteerAcknowledgement(dir, message.operationId)?.deliveryStage === 'offered',
        )
        expect(writeWorkerSteer(root, rootId, rootId, message)).toMatchObject({
          replayed: true,
          acknowledgement: {
            effect: 'delivered',
            deliveryStage: 'offered',
            messageId: message.operationId,
            interrupted: false,
            detail: expect.stringContaining(run.executionId),
          },
        })
        await fixture.wait('the pursuit settled', async () =>
          fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        const ended = await fixture.state()
        expect(ended.requests.filter((row) => row.kind === 'native-steer')).toEqual([])
        const responses = ended.requests.filter((row) => row.kind === 'mcp-call')
        expect(responses.length).toBeGreaterThan(0)
        expect(responses.some((row) => JSON.stringify(row.result).includes(message.message))).toBe(
          false,
        )
        expect(
          (await fixture.events()).filter(
            (event) =>
              event.kind === 'execution-input' &&
              event.id === rootId &&
              event.leadMessageIds?.includes(message.operationId),
          ),
        ).toHaveLength(1)
      },
      { coordinator: false, holdManagerSeat: true },
    )
  },
  120_000,
)
