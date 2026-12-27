import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import { recordValue } from '../../src/record-value'
import { createFileRunContext, supervise } from '../../src/runtime'
import { cancelRun } from '../../src/runtime/supervise/run-cancellation'
import { testContinuation } from '../helpers/continuation'
import { waitForState } from '../helpers/observable-state'
import { bridgeEntry, withReturnedWorkerBridge } from './fixtures/returned-worker-bridge-harness'
import {
  type Executables,
  type ProcessFixture,
  prepareExecutables,
  rootId,
  withFixture,
} from './fixtures/uncertain-create-harness'
import { object, type ServiceState } from './fixtures/uncertain-create-protocol'

let bundle: string
let executables: Executables
beforeAll(async () => {
  ;({ bundle, executables } = await prepareExecutables())
})
afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true })
})

function reportManagedRoundTimes(backend: string, roundMs: unknown) {
  if (
    !Array.isArray(roundMs) ||
    roundMs.length !== 3 ||
    !roundMs.every((ms) => Number.isSafeInteger(ms) && ms >= 0)
  ) {
    throw new Error('Expected three measured review durations')
  }
  console.info(
    `${backend}: lead steer to visible returned hand-in, monotonic milliseconds: ${roundMs.join(', ')}; $0 inference`,
  )
}

function coordinatorEnd(fixture: ProcessFixture) {
  const outcome = fixture.outcomes().at(-1)
  if (outcome) {
    const result = recordValue(recordValue(outcome.result)?.result)
    return {
      outcome: outcome.kind,
      result: result?.kind,
      reason: result?.reason,
      error: recordValue(result?.error)?.message ?? outcome.message,
    }
  }
  const child = fixture.coordinator
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return { exit: child.exitCode, signal: child.signalCode }
  }
}

async function resumeManagedLead(fixture: ProcessFixture, id: string) {
  await fixture.resume()
  // Registering a route can finish before the replacement listener accepts the lead's grant.
  // Use the original sandbox's authenticated tools/list before releasing its suspended turn.
  await expect
    .poll(
      async () => {
        await fixture.control({ probeManagedEndpoint: id })
        const state = await fixture.state()
        const probe = state.requests.findLast(
          (row) => row.kind === 'managed-endpoint-probe' && row.environmentId === id,
        )
        return {
          status: probe?.status,
          accepted: probe?.accepted,
          failures: state.failures,
          ended: coordinatorEnd(fixture),
        }
      },
      {
        timeout: 25_000,
        interval: 100,
        message: 'restored lead accepts its original sandbox grant',
      },
    )
    .toMatchObject({ status: 200, accepted: true, failures: [], ended: undefined })
  await fixture.control({ managedLeadMayFinish: true })
}

async function until(
  fixture: ProcessFixture,
  description: string,
  condition: (state: ServiceState) => boolean,
) {
  let latest: ServiceState | undefined
  try {
    await waitForState(
      fixture.directory,
      async () => {
        latest = await fixture.state()
        if (latest.failures.length) throw new Error(latest.failures.join('; '))
        if (condition(latest)) return true
        const ended = coordinatorEnd(fixture)
        if (ended) throw new Error('Coordinator ended: ' + JSON.stringify(ended))
        return false
      },
      AbortSignal.timeout(35_000),
    )
  } catch (error) {
    const last = latest?.requests
      .slice(-8)
      .map(({ kind, name, status, environmentId, executionId }) => ({
        kind,
        name,
        status,
        environmentId,
        executionId,
      }))
    const attempt = fixture.attempts().at(-1)
    const diagnostic = {
      requests: last,
      attemptError: attempt?.error,
      nativeFailures: latest?.failures,
      coordinator: coordinatorEnd(fixture),
    }
    throw new Error(description + ': ' + JSON.stringify(diagnostic).slice(0, 3500), {
      cause: error,
    })
  }
  return latest!
}

it.each(['managed-hand-in', 'managed-owner-loss'] as const)(
  'returns a coordinating document author with its original grant (%s)',
  async (scenario) => {
    await withFixture(
      scenario,
      executables,
      async (fixture) => {
        const loss = scenario === 'managed-owner-loss'
        await fixture.control({
          finish: true,
          holdRevisedHandIn: !loss,
          refuseFirstReviewResume: !loss,
        })
        await fixture.resume()
        const first = await until(
          fixture,
          'the lead reads the original hand-in',
          (state) =>
            state.requests.some((row) => row.kind === 'lead-read-first') &&
            state.requests.some(
              (row) =>
                row.kind === (loss ? 'stop' : 'review-stop-held') &&
                row.environmentId ===
                  state.boxes.find((box) => object(box.backend.profile).name === 'author')?.id,
            ),
        )
        const author = first.boxes.find((box) => object(box.backend.profile).name === 'author')!
        const lead = first.boxes.find((box) => object(box.backend.profile).name === 'root')!
        const original = first.requests.find((row) => row.kind === 'lead-read-first')!
        const pin = object(
          first.requests.find(
            (row) => row.kind === 'grant-pinned' && row.environmentId === author.id,
          )?.pin,
        )
        expect(pin.id).toEqual(expect.any(String))
        expect(first.requests.some((row) => row.kind === 'early-hand-in-refused')).toBe(true)
        if (loss) {
          await fixture.control({ probeManagedEndpoint: lead.id })
          expect(
            (await fixture.state()).requests.findLast(
              (row) => row.kind === 'managed-endpoint-probe',
            ),
          ).toMatchObject({ environmentId: lead.id, status: 200, accepted: true })
          await fixture.killCoordinator()
          await fixture.control({ probeManagedEndpoint: lead.id, inspectManagedGrant: author.id })
          const afterLoss = await fixture.state()
          const checked = afterLoss.requests.findLast(
            (row) => row.kind === 'inspected-managed-grant',
          )!
          expect(checked.pinned).toMatchObject({ id: pin.id })
          expect(Date.parse(String(checked.expiresAt))).toBeGreaterThan(Date.now())
          expect(
            afterLoss.requests.findLast((row) => row.kind === 'managed-endpoint-probe'),
          ).toMatchObject({ accepted: false })
          expect(afterLoss.lost).not.toContain(author.id)
          await resumeManagedLead(fixture, lead.id)
        } else {
          // The native lead has the accepted result while the computer's stop request is blocked.
          expect(
            first.requests.some((row) => row.kind === 'stop' && row.environmentId === author.id),
          ).toBe(false)
          await fixture.control({ releaseRevisedHandIn: true })
          const resumed = await until(
            fixture,
            'the original author uses the new coordination scope',
            (state) => state.requests.some((row) => row.kind === 'returned-author-read'),
          )
          const end = resumed.requests.find((row) => row.kind === 'returned-author-read')!
          expect(end).toMatchObject({
            environmentId: author.id,
            toldChildrenEnded: true,
            denial: { outcome: 'unknown-worker', delivered: false },
          })
          expect(
            resumed.requests.filter((row) => row.kind === 'resume-capacity-refused'),
          ).toMatchObject([{ environmentId: author.id }])
          const turns = resumed.runs.filter((run) => run.environmentId === author.id)
          expect(turns).toHaveLength(3)
          expect(new Set(turns.map((turn) => turn.sessionId)).size).toBe(1)
          const firstReturn = turns[2]!
          const claim = resumed.requests.find(
            (row) =>
              row.kind === 'stream-http-request' && row.executionId === firstReturn.executionId,
          )
          expect(object(claim?.input).previousRun).toEqual(turns[1]!.runControlRef)
          expect(
            resumed.requests.filter(
              (row) =>
                row.kind === 'mcp-call' &&
                row.executionId === firstReturn.executionId &&
                row.name === 'read_journal',
            ),
          ).toMatchObject([{ status: 200 }])
          const priorChild = resumed.requests.find(
            (row) => row.kind === 'early-hand-in-refused',
          )!.childId
          expect(end.childId).toBe(priorChild)
          const successor = resumed.requests.find((row) => row.kind === 'lead-returned-draft')!
          const partial = await fixture.events()
          expect(
            partial.filter((row) => row.kind === 'settled' && row.id === successor.workerId),
          ).toEqual([])
          expect(partial).toContainEqual(
            expect.objectContaining({
              kind: 'spawned',
              parent: rootId,
              id: successor.workerId,
              successorOf: original.workerId,
              budget: { maxIterations: 12, maxTokens: 600, maxUsd: 0.0005 },
            }),
          )
          await fixture.control({ managedSecondMaySubmit: true })
        }
        const ended = await until(fixture, 'the lead and its grant finish', () =>
          fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        const result = object(object(fixture.outcomes().at(-1)!.result).result)
        expect(result, JSON.stringify(result)).toMatchObject({ kind: 'winner' })
        const deletion = ended.requests.findIndex(
          (row) => row.kind === 'delete' && row.environmentId === author.id,
        )
        const revocation = ended.requests.findIndex(
          (row) => row.kind === 'grant-deleted' && row.name === pin.name,
        )
        if (loss) {
          expect(deletion).toBe(-1)
          expect(revocation).toBe(-1)
          expect(ended.lost).not.toContain(author.id)
          expect(
            ended.requests.filter((row) => row.kind === 'stop' && row.environmentId === author.id),
          ).toHaveLength(1)
          expect(await fixture.events()).toContainEqual(
            expect.objectContaining({
              kind: 'managed-worker-stop',
              id: original.workerId,
              environmentId: author.id,
              status: 'stopped',
            }),
          )
        } else {
          expect(deletion).toBeGreaterThan(-1)
          expect(revocation).toBeGreaterThan(deletion)
          expect(ended.lost.filter((id) => id === author.id)).toHaveLength(1)
          const output = object(object(result.out).delivered)
          expect(output.text).toBe(
            String(object(original.result).text) + ' Page 4. Third edition. Revised in April.',
          )
          expect(createHash('sha256').update(String(output.remembered)).digest('hex')).toBe(
            object(original.result).commitment,
          )
          const returns = ended.requests.filter((row) => row.kind === 'lead-returned-draft')
          expect(returns).toHaveLength(3)
          const ids = [original.workerId, ...returns.map((r) => r.workerId)]
          const turns = ended.runs.filter((run) => run.environmentId === author.id)
          expect(turns).toHaveLength(5)
          expect(new Set(turns.map((run) => run.executionId)).size).toBe(5)
          expect(new Set(turns.map((run) => run.sessionId)).size).toBe(1)
          const events = await fixture.events()
          const seats = events.filter(
            (row) => row.kind === 'seat-segment' && row.phase === 'started' && ids.includes(row.id),
          )
          expect(seats).toMatchObject(ids.map((id) => ({ id, seat: 'document-author' })))
          const store = createFileRunContext(join(fixture.directory, 'run'))
          const parent = (await store.journal.loadTree(rootId))!
          expect(parent).toContainEqual(
            expect.objectContaining({
              kind: 'spawned',
              id: rootId,
              budget: expect.objectContaining({ maxUsd: 0.00075 }),
            }),
          )
          const proofreaderId = ended.requests.find(
            (row) => row.kind === 'early-hand-in-refused',
          )!.childId
          expect(events).toContainEqual(
            expect.objectContaining({
              kind: 'spawned',
              id: proofreaderId,
              parent: original.workerId,
              budget: expect.objectContaining({ maxUsd: 0.0001 }),
            }),
          )
          const nativeCharges = turns.map((turn) => turn.billedUsd)
          expect(nativeCharges).toEqual([0.000011, 0.000012, 0.000013, 0.000014, 0.000015])
          const references: string[] = []
          const additions = ['Page 4.', 'Third edition.', 'Revised in April.']
          for (const [i, id] of ids.entries()) {
            const observed = ended.requests.find(
              (row) => row.kind === 'observed-hand-in' && row.workerId === id,
            )
            expect(observed?.continuity).toMatchObject({
              status: i === 0 ? 'fresh' : 'same',
              ...(i > 0 ? { previousWorkerId: ids[i - 1] } : {}),
              environmentId: author.id,
              sessionId: turns[0]!.sessionId,
            })
            expect(parent).toContainEqual(
              expect.objectContaining({
                kind: 'spawned',
                id,
                parent: rootId,
                ...(i > 0 ? { successorOf: ids[i - 1] } : {}),
                budget: { maxIterations: 12, maxTokens: 600, maxUsd: 0.0005 },
              }),
            )
            const settled = parent.filter((row) => row.kind === 'settled' && row.id === id)
            expect(settled).toHaveLength(1)
            const receipt = settled[0]!
            if (receipt.kind !== 'settled' || receipt.status !== 'done' || !receipt.outRef)
              throw new Error('Missing paragraph hand-in')
            references.push(receipt.outRef)
            const version = object(await store.blobs.get(receipt.outRef))
            expect(version.text).toBe(
              [object(original.result).text, ...additions.slice(0, i)].join(' '),
            )
            if (i > 0) {
              expect(createHash('sha256').update(String(version.remembered)).digest('hex')).toBe(
                object(original.result).commitment,
              )
            }
            // Only the first author hired a proofreader. The author's own native turn is re-homed
            // to its parent's meter; the equivalent receipt inside the nested tree is not another charge.
            expect(receipt.spent.tokens).toMatchObject(
              i === 0 ? { input: 3, output: 2 } : { input: 0, output: 0 },
            )
            const meters = parent.flatMap((row) =>
              row.kind === 'metered' && row.id === id ? [row.spend] : [],
            )
            const nativeTurns = i === 0 ? 2 : 1
            expect(meters.reduce((sum, spend) => sum + spend.tokens.input, 0)).toBe(3 * nativeTurns)
            expect(meters.reduce((sum, spend) => sum + spend.tokens.output, 0)).toBe(
              2 * nativeTurns,
            )
            const billed = i === 0 ? nativeCharges[0]! + nativeCharges[1]! : nativeCharges[i + 1]!
            expect(meters.reduce((sum, spend) => sum + spend.usd, 0)).toBeCloseTo(billed, 12)
            expect(meters.every((spend) => spend.usdKnown !== false && !spend.usdEstimated)).toBe(
              true,
            )
            expect(receipt.spent.usd).toBeCloseTo(i === 0 ? 0.000003 : 0, 12)
          }
          expect(new Set(references).size).toBe(4)
          expect(result.spentSplit).toMatchObject({
            children: { tokens: { input: 18, output: 12 }, usdKnown: true },
          })
          // The first author waits for child delivery. Five author turns cost 65 microdollars plus 3 for the proofreader.
          expect(object(object(result.spentSplit).children).usd).toBeCloseTo(0.000068, 12)
          const chargedByService = ended.runs.reduce((sum, run) => sum + run.billedUsd!, 0)
          expect(object(result.spentTotal).usd).toBeCloseTo(chargedByService, 12)
          reportManagedRoundTimes(
            'Managed Sandbox (first return includes the controlled park and capacity refusal)',
            object(result.out).roundMs,
          )
          expect(
            ended.requests.filter(
              (row) => row.kind === 'grant-pinned' && row.environmentId === author.id,
            ),
          ).toHaveLength(1)
          expect(
            ended.requests
              .filter((row) => row.kind === 'grant-presented' && row.environmentId === author.id)
              .every((row) => object(row.pin).id === pin.id),
          ).toBe(true)
        }
      },
      { coordinator: false },
    )
  },
  120_000,
)

it.each(['running', 'refused-stop', 'foreign-seat'] as const)(
  'settles a managed stop intent after the coordinator dies before lookup (%s)',
  async (mode) => {
    const scenario =
      mode === 'foreign-seat' ? 'managed-owner-loss-foreign-seat' : 'managed-owner-loss'
    await withFixture(
      scenario,
      executables,
      async (fixture) => {
        await fixture.control({ finish: true, holdAuthorReviewLookup: true })
        await fixture.resume()
        const first = await until(
          fixture,
          'the lead reads the hand-in during the first review lookup',
          (state) =>
            state.requests.some((row) => row.kind === 'lead-read-first') &&
            state.requests.some((row) => row.kind === 'managed-review-lookup-held'),
        )
        const author = first.boxes.find((box) => object(box.backend.profile).name === 'author')!
        const original = first.requests.find((row) => row.kind === 'lead-read-first')!
        const native = first.runs.findLast((run) => run.environmentId === author.id)!
        const pin = object(
          first.requests.find(
            (row) => row.kind === 'grant-pinned' && row.environmentId === author.id,
          )?.pin,
        )
        expect(first.requests).toContainEqual(
          expect.objectContaining({ kind: 'managed-review-lookup-held', environmentId: author.id }),
        )
        await fixture.killCoordinator()

        const store = createFileRunContext(join(fixture.directory, 'run'))
        const events = await fixture.events()
        const receipts = events.flatMap((row) =>
          row.id === original.workerId &&
          row.kind === 'execution-evidence' &&
          row.purpose === 'managed-worker-custody'
            ? [row.outRef]
            : [],
        )
        expect(receipts).toHaveLength(1)
        const intent = object(await store.blobs.get(receipts[0]!))
        expect(intent).toMatchObject({
          kind: 'managed-worker-custody-intent',
          previousRun: {
            environmentId: author.id,
            executionId: native.executionId,
            sessionId: native.sessionId,
          },
          rootCleanup: mode !== 'foreign-seat',
          grant: { name: pin.name, updatedAt: expect.any(String) },
        })
        expect(intent).not.toHaveProperty('filesystemIncarnationId')
        await fixture.control({
          holdAuthorReviewLookup: false,
          inspectManagedGrant: author.id,
          ...(mode === 'refused-stop' && { rejectStopFor: author.id }),
        })
        const expiry = (await fixture.state()).requests.findLast(
          (row) => row.kind === 'inspected-managed-grant',
        )?.expiresAt
        expect(Date.parse(String(expiry))).toBeGreaterThan(Date.now())
        const lead = first.boxes.find((box) => object(box.backend.profile).name === 'root')!
        await resumeManagedLead(fixture, lead.id)
        const ended = await until(fixture, 'the reopened lead settles the original author', () =>
          fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        const result = object(object(fixture.outcomes().at(-1)!.result).result)
        expect(result).toMatchObject({ kind: 'winner', out: { delivered: original.result } })
        const cold = ended.requests
          .slice(first.requests.length)
          .filter((row) => row.environmentId === author.id)
        const journal = await fixture.events()
        const stopped = journal.filter(
          (row) => row.kind === 'managed-worker-stop' && row.id === original.workerId,
        )
        if (mode === 'running') {
          expect(cold.filter((row) => row.kind === 'stop')).toHaveLength(1)
          expect(stopped).toMatchObject([
            { environmentId: author.id, custodyRef: receipts[0], status: 'stopped' },
          ])
          expect(
            journal.some(
              (row) => row.kind === 'teardown-unconfirmed' && row.id === original.workerId,
            ),
          ).toBe(false)
        } else {
          expect(stopped).toEqual([])
          expect(cold.some((row) => row.kind === 'stop')).toBe(false)
          if (mode === 'foreign-seat')
            expect(cold.some((row) => row.kind === 'managed-review-lookup')).toBe(false)
          else expect(cold.some((row) => row.kind === 'managed-stop-refused')).toBe(true)
          const liability = {
            id: original.workerId,
            kept: [
              { provider: 'local-http-tangle', environmentId: author.id, keptFor: 'evidence' },
            ],
            detail: expect.stringContaining(
              mode === 'foreign-seat' ? 'different selected backend' : 'stop',
            ),
          }
          expect(result.teardownUnconfirmed).toEqual(
            expect.arrayContaining([expect.objectContaining(liability)]),
          )
          expect(journal).toContainEqual(
            expect.objectContaining({ kind: 'teardown-unconfirmed', ...liability }),
          )
        }
        expect(cold.some((row) => row.kind === 'delete' || row.kind === 'resume')).toBe(false)
        expect(ended.lost).not.toContain(author.id)
        expect(
          ended.requests.some((row) => row.kind === 'grant-deleted' && row.name === pin.name),
        ).toBe(false)
        await fixture.control({ inspectManagedGrant: author.id })
        expect(
          (await fixture.state()).requests.findLast(
            (row) => row.kind === 'inspected-managed-grant',
          ),
        ).toMatchObject({
          environmentId: author.id,
          expiresAt: expiry,
          pinned: { id: pin.id, revision: object(intent.grant).updatedAt },
        })
      },
      { coordinator: false },
    )
  },
  120_000,
)

it.each(['replaced filesystem', 'interrupted return'] as const)(
  'leaves a running sandbox with uncertain cold ownership untouched (%s)',
  async (caseName) => {
    const transferring = caseName === 'interrupted return'
    const scenario = transferring ? 'managed-owner-loss-during-return' : 'managed-owner-loss'
    await withFixture(
      scenario,
      executables,
      async (fixture) => {
        await fixture.control({ finish: true })
        await fixture.resume()
        const first = await until(
          fixture,
          'the managed author has a complete custody receipt',
          (state) => {
            const author = state.boxes.find((box) => object(box.backend.profile).name === 'author')
            return (
              state.requests.some((row) => row.kind === 'lead-read-first') &&
              state.requests.some(
                (row) =>
                  row.environmentId === author?.id &&
                  row.kind === (transferring ? 'managed-return-wake-applied' : 'stop'),
              )
            )
          },
        )
        const author = first.boxes.find((box) => object(box.backend.profile).name === 'author')!
        const handIn = first.requests.find((row) => row.kind === 'lead-read-first')!
        const lead = first.boxes.find((box) => object(box.backend.profile).name === 'root')!
        await fixture.killCoordinator()

        const dir = join(fixture.directory, 'run')
        const store = createFileRunContext(dir)
        const before = await fixture.events()
        const custody = before.findLast(
          (row) =>
            row.id === handIn.workerId &&
            row.kind === 'execution-evidence' &&
            row.purpose === 'managed-worker-custody',
        )
        if (custody?.kind !== 'execution-evidence')
          throw new Error('Missing authored custody receipt')
        const original = object(await store.blobs.get(custody.outRef))
        expect(original).toMatchObject({
          kind: 'managed-worker-custody',
          previousRun: { environmentId: author.id },
        })
        expect(original.filesystemIncarnationId).toEqual(expect.any(String))
        if (transferring) {
          const returned = before.find(
            (row) =>
              row.kind === 'spawned' &&
              row.parent === rootId &&
              row.continues?.handIn &&
              row.continues.ofWorker === handIn.workerId,
          )
          if (returned?.kind !== 'spawned') throw new Error('Missing durable managed return')
          expect(returned.continues?.environmentId).toBe(author.id)
          expect(
            before.some(
              (row) =>
                row.id === returned.id &&
                row.kind === 'execution-admitted' &&
                row.admission.phase === 'dispatched',
            ),
          ).toBe(false)
          expect(
            before.some(
              (row) =>
                row.id === returned.id &&
                row.kind === 'execution-evidence' &&
                row.purpose === 'managed-worker-custody',
            ),
          ).toBe(false)
          expect(first.requests).toContainEqual(
            expect.objectContaining({
              kind: 'managed-return-wake-applied',
              environmentId: author.id,
              status: 'running',
            }),
          )
          // Settle through public cold cancellation, without bringing the interrupted actor back.
          cancelRun(dir, 'settle-interrupted-return', { operator: 'fixture', deadlineMs: 0 })
          await fixture.resume('entered')
        } else {
          await fixture.control({ replaceManagedFilesystem: author.id })
          const replacement = (await fixture.state()).requests.find(
            (row) => row.kind === 'managed-filesystem-replaced',
          )!
          expect(replacement).toMatchObject({
            environmentId: author.id,
            previous: original.filesystemIncarnationId,
          })
          expect(replacement.incarnation).not.toBe(original.filesystemIncarnationId)
          await resumeManagedLead(fixture, lead.id)
        }
        const ended = await until(
          fixture,
          'the reopened run records the unconfirmed permanent sandbox ID',
          () => fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        const result = object(object(fixture.outcomes().at(-1)!.result).result)
        const obligation = {
          id: handIn.workerId,
          kept: expect.arrayContaining([
            { provider: 'local-http-tangle', environmentId: author.id, keptFor: 'evidence' },
          ]),
          detail: expect.stringContaining(transferring ? 'transfer' : 'identity'),
        }
        expect(result.teardownUnconfirmed).toEqual(
          expect.arrayContaining([expect.objectContaining(obligation)]),
        )
        const durable = await fixture.events()
        expect(durable).toContainEqual(
          expect.objectContaining({ kind: 'teardown-unconfirmed', ...obligation }),
        )
        expect(
          durable.some(
            (row) => row.kind === 'managed-worker-stop' && row.environmentId === author.id,
          ),
        ).toBe(false)
        const after = ended.requests
          .slice(first.requests.length)
          .filter((row) => row.environmentId === author.id)
        expect(after.filter((row) => ['stop', 'delete', 'resume'].includes(row.kind))).toEqual([])
        expect(after.some((row) => row.kind === 'managed-review-lookup')).toBe(!transferring)
        expect(ended.lost).not.toContain(author.id)
      },
      { coordinator: false },
    )
  },
  120_000,
)

it('keeps the managed hand-in when stop fails and retries deletion of the same live sandbox', async () => {
  await withFixture(
    'managed-owner-loss',
    executables,
    async (fixture) => {
      await fixture.control({ finish: true, holdRevisedHandIn: true })
      await fixture.resume()
      const first = await until(
        fixture,
        'the lead reads the result before the stop acknowledgement',
        (state) =>
          state.requests.some((row) => row.kind === 'lead-read-first') &&
          state.requests.some((row) => row.kind === 'review-stop-held'),
      )
      const author = first.boxes.find((box) => object(box.backend.profile).name === 'author')!
      const original = first.requests.find((row) => row.kind === 'lead-read-first')!
      const pin = object(
        first.requests.find((row) => row.kind === 'grant-pinned' && row.environmentId === author.id)
          ?.pin,
      )
      expect(original.result).toMatchObject({ text: expect.stringMatching(/^A paragraph about /u) })
      expect(first.requests).toContainEqual(
        expect.objectContaining({ kind: 'review-stop-held', environmentId: author.id }),
      )
      expect(first.requests.some((row) => row.kind === 'review-stop-hold-expired')).toBe(false)
      expect(pin.name).toEqual(expect.any(String))
      await fixture.control({
        rejectStopFor: author.id,
        rejectDeleteFor: author.id,
        releaseRevisedHandIn: true,
      })
      const failed = await until(
        fixture,
        'the live author box refuses physical deletion',
        (state) =>
          state.requests.some(
            (row) => row.kind === 'managed-delete-refused' && row.environmentId === author.id,
          ),
      )
      expect(failed.requests).toContainEqual(
        expect.objectContaining({ kind: 'managed-stop-refused', environmentId: author.id }),
      )
      expect(failed.lost).not.toContain(author.id)
      expect(
        failed.requests.some((row) => row.kind === 'grant-deleted' && row.name === pin.name),
      ).toBe(false)
      const matchesBox = (
        row: Awaited<ReturnType<typeof fixture.events>>[number],
        destroyed: boolean,
      ) =>
        row.kind === 'environment-teardown' &&
        row.id === original.workerId &&
        row.environmentId === author.id &&
        row.destroyed === destroyed
      await waitForState(
        fixture.directory,
        async () => (await fixture.events()).some((row) => matchesBox(row, false)),
        AbortSignal.timeout(35_000),
      )

      await fixture.control({ allowDeleteFor: author.id, managedLeadMayFinish: true })
      const ended = await until(fixture, 'the lead joins the previously refused delete', () =>
        fixture.outcomes().some((row) => row.kind === 'settled'),
      )
      const result = object(object(fixture.outcomes().at(-1)!.result).result)
      expect(result).toMatchObject({ kind: 'winner', out: { delivered: original.result } })
      expect(
        ended.boxes.filter((box) => object(box.backend.profile).name === 'author'),
      ).toMatchObject([{ id: author.id }])
      const authorTurns = first.runs.filter((run) => run.environmentId === author.id)
      expect(
        ended.runs.filter((run) => run.environmentId === author.id).map((run) => run.executionId),
      ).toEqual(authorTurns.map((run) => run.executionId))
      expect(ended.lost.filter((id) => id === author.id)).toHaveLength(1)
      expect(
        ended.requests.filter(
          (row) => ['resume', 'stop'].includes(row.kind) && row.environmentId === author.id,
        ),
      ).toEqual([])
      const deletion = ended.requests.findIndex(
        (row) => row.kind === 'delete' && row.environmentId === author.id,
      )
      const revoke = ended.requests.findIndex(
        (row) => row.kind === 'grant-deleted' && row.name === pin.name,
      )
      expect(deletion).toBeGreaterThan(-1)
      expect(revoke).toBeGreaterThan(deletion)
      const events = await fixture.events()
      expect(events.some((row) => matchesBox(row, true))).toBe(true)
      expect(
        events.filter((row) => row.kind === 'settled' && row.id === original.workerId),
      ).toMatchObject([{ status: 'done', outRef: expect.any(String) }])
    },
    { coordinator: false },
  )
}, 120_000)

it.skipIf(!bridgeEntry)(
  'returns the same coordinating Bridge author three times',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'managed-author-bridge-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'managed-document'
    const runDir = join(directory, 'run')
    const authorized: Array<{ task: unknown; previous?: string }> = []
    const served: Array<{ task: unknown; previous?: string; node: string }> = []
    const changedTask = 'Check the paragraph under a different grant.'
    await withReturnedWorkerBridge(
      directory,
      new URL('./fixtures/managed-hand-in-codex.cjs', import.meta.url),
      async (backend) => {
        const result = await supervise(
          {
            name: 'lead',
            harness: 'codex',
            model: { provider: 'openai', default: 'fixture-model' },
            tools: {
              agent_runtime_coordination_spawn_worker: true,
              agent_runtime_coordination_steer_agent: true,
              agent_runtime_coordination_observe_agent: true,
              agent_runtime_coordination_submit_result: true,
            },
          },
          'Lead the paragraph proof.',
          {
            runId,
            runDir,
            backend,
            driverBackend: backend,
            budget: { maxIterations: 50, maxTokens: 2500, deadlineMs: 60_000 },
            perWorker: { maxIterations: 4, maxTokens: 100 },
            workerSlots: 3,
            maxDepth: 2,
            continuation: testContinuation({ deadline: Date.now() + 60_000 }),
            deliverable: {
              requireSubmission: true,
              describe: 'Four versions of the paragraph with their source references.',
              check: (value) =>
                typeof value === 'object' &&
                value !== null &&
                'versions' in value &&
                Array.isArray(value.versions) &&
                value.versions.length === 4,
            },
            authorizeMessage: ({ instruction }) => ({ instruction }),
            authorizeSpawn: ({ profile, task, continuedFrom }) => {
              authorized.push({ task, previous: continuedFrom })
              // Narrowing the role is a valid product decision. It cannot inherit the old role's workspace.
              return {
                profile:
                  task === changedTask
                    ? { ...profile, tools: { agent_runtime_coordination_submit_result: true } }
                    : profile,
              }
            },
            resolveSupervisorTools: ({ profile, task, continuedFrom, nodeId }) => {
              if (profile.name === 'author')
                served.push({ task, previous: continuedFrom, node: nodeId })
              return []
            },
            coordination: {
              publicUrl: ({ port, actorId }) =>
                `http://127.0.0.1:${port}/coordination/${encodeURIComponent(actorId)}`,
              authentication: {
                signingKeys: {
                  activeKeyId: 'fixture',
                  keys: { fixture: 'disposable-local-signing-'.repeat(3) },
                },
              },
            },
            driverRetry: { enabled: false },
            wake: { heartbeatMs: 0, debounceMs: 0 },
            signal: AbortSignal.timeout(60_000),
          },
        )
        if (result.kind !== 'winner')
          throw new Error('Bridge lead failed: ' + JSON.stringify(result).slice(0, 5000))
        const { versions, faults, refused, archived, roundMs } = object(result.out)
        reportManagedRoundTimes('Managed Bridge', roundMs)
        if (!Array.isArray(versions) || !Array.isArray(faults))
          throw new Error('Missing returned paragraphs')
        expect(faults).toHaveLength(3)
        expect(new Set(faults).size).toBe(3)
        expect(versions).toHaveLength(4)
        expect(new Set(versions.map((row) => row.id)).size).toBe(4)
        expect(new Set(versions.map((row) => row.outRef)).size).toBe(4)
        const prior = versions.at(-1)
        expect(refused).toMatchObject({
          outcome: 'continuation-refused',
          delivered: false,
          error: 'resume-unavailable',
          handoff: { workerId: prior.id, result: { outRef: prior.outRef } },
        })
        expect(archived).toEqual(prior.output)
        expect(
          JSON.parse(await readFile(join(directory, 'workspace', 'source-refs.json'), 'utf8')),
        ).toEqual(prior.output.document)
        const expected = versions.map((version, i) => ({
          task:
            i === 0
              ? 'Author the first paragraph.'
              : 'Add this missing source reference: cite-' + faults[i - 1],
          previous: i === 0 ? undefined : versions[i - 1].id,
          node: version.id,
        }))
        expect(served).toEqual(expected)
        expect(authorized).toEqual([
          ...expected.map(({ task, previous }) => ({ task, previous })),
          { task: changedTask, previous: prior.id },
        ])
        const original = versions[0].output
        const events = (await createFileRunContext(runDir).journal.loadTree(runId)) ?? []
        expect(events.filter((e) => e.kind === 'spawned' && e.parent === runId)).toHaveLength(4)
        const cwd = await stat(join(directory, 'workspace'), { bigint: true })
        for (const [round, version] of versions.entries()) {
          expect(version.continuity).toMatchObject({
            backend: 'bridge',
            status: round === 0 ? 'fresh' : 'same',
            ...(round > 0 ? { previousWorkerId: versions[round - 1].id } : {}),
            workspaceId: `${cwd.dev}:${cwd.ino}:${cwd.birthtimeNs}`,
            sessionId: original.thread,
          })
          expect(version.output).toMatchObject({
            document: { id: original.document.id, references: faults.slice(0, round) },
            thread: original.thread,
            turns: round + 1,
            readJournal: true,
          })
          if (round === 0) continue
          expect(createHash('sha256').update(version.output.remembered).digest('hex')).toBe(
            original.commitment,
          )
          expect(events).toContainEqual(
            expect.objectContaining({
              kind: 'spawned',
              id: version.id,
              successorOf: versions[round - 1].id,
            }),
          )
        }
      },
    )
  },
  90_000,
)
