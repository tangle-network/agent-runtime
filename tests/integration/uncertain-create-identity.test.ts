import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  cancelRun,
  FileResultBlobStore,
  FileSpawnJournal,
  readActiveRetainedNodeControl,
  readRunCancellation,
  reconnectRetainedRun,
  type SpawnEvent,
  startRetainedRun,
} from '../../src/runtime'
import {
  type Executables,
  type ProcessFixture,
  prepareExecutables,
  rootId,
  withFixture,
} from './fixtures/uncertain-create-harness'
import {
  digest,
  object,
  readRecords,
  record,
  type ServiceState,
} from './fixtures/uncertain-create-protocol'

let bundle: string
let executables: Executables
beforeAll(async () => {
  ;({ bundle, executables } = await prepareExecutables())
})
afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true })
})
function fixtureProvider(fixture: ProcessFixture, name: string) {
  return createTangleProvider({
    name,
    client: new Sandbox({
      apiKey: 'local-fixture-not-a-secret',
      baseUrl: fixture.url,
      platformUrl: fixture.url,
      trustLocalCliAuth: false,
      directExec: false,
    }),
  })
}

function inputs(events: SpawnEvent[], id = rootId) {
  return events.filter(
    (event): event is Extract<SpawnEvent, { kind: 'execution-input' }> =>
      event.kind === 'execution-input' && event.id === id,
  )
}
function intents(events: SpawnEvent[], id = rootId) {
  return events.flatMap((event) =>
    event.kind === 'execution-admitted' && event.id === id && event.admission.phase === 'intent'
      ? [event.admission]
      : [],
  )
}
function abandoned(events: SpawnEvent[], id = rootId) {
  return events.filter((event) => event.kind === 'execution-abandoned' && event.id === id)
}
function requests(state: ServiceState, kind: string) {
  return state.requests.filter((row) => row.kind === kind)
}
function executionResults(events: SpawnEvent[], id?: string) {
  return events.filter(
    (event): event is Extract<SpawnEvent, { kind: 'execution-result' }> =>
      event.kind === 'execution-result' && (id === undefined || event.id === id),
  )
}
function acceptedExecutionId(
  events: SpawnEvent[],
  result: Extract<SpawnEvent, { kind: 'execution-result' }>,
) {
  const admission = events
    .slice(0, events.indexOf(result))
    .filter(
      (event): event is Extract<SpawnEvent, { kind: 'execution-admitted' }> =>
        event.kind === 'execution-admitted' &&
        event.id === result.id &&
        event.admission.phase === 'dispatched',
    )
    .at(-1)?.admission
  if (admission?.phase !== 'dispatched')
    throw new Error('accepted result has no exact native admission')
  return admission.controlRef.executionId
}
async function assertAcceptedNativeResult(
  fixture: ProcessFixture,
  event: Extract<SpawnEvent, { kind: 'execution-result' }>,
): Promise<void> {
  const artifact = await new FileResultBlobStore(join(fixture.directory, 'run', 'blobs')).get(
    event.outRef,
  )
  expect(artifact).toMatchObject({
    content: '{"answer":"delivered"}',
    events: expect.arrayContaining([
      expect.objectContaining({
        type: 'done',
        data: expect.objectContaining({ success: true, outcome: { type: 'completed' } }),
      }),
    ]),
  })
}
async function assertOneIdentity(fixture: ProcessFixture, expected?: unknown): Promise<unknown> {
  const events = await fixture.events()
  expect(inputs(events), 'one durable input must own unresolved create').toHaveLength(1)
  expect(
    intents(events),
    'one intent must retain key/digest/session/execution identity',
  ).toHaveLength(1)
  expect(abandoned(events), 'unknown create or cancellation cannot authorize abandon').toHaveLength(
    0,
  )
  const identity = { input: inputs(events)[0], intent: intents(events)[0] }
  if (expected !== undefined) expect(identity).toEqual(expected)
  const creates = requests(await fixture.state(), 'create')
  expect(creates.length).toBeGreaterThan(2)
  expect(
    new Set(creates.map((row) => row.key)).size,
    'service independently observed one create key',
  ).toBe(1)
  expect(creates.every((row) => row.key === intents(events)[0]?.idempotencyKey)).toBe(true)
  expect(
    new Set(creates.map((row) => row.publicDigest)).size,
    'public HTTP create material must not drift',
  ).toBe(1)
  expect(new Set(creates.map((row) => JSON.stringify(row.publicMaterial))).size).toBe(1)
  expect((await fixture.state()).provisions).toHaveLength(1)
  const originalEnv = object(object(creates[0]!.rawCreateBody).env ?? {})
  for (const create of creates) {
    const env = object(object(create.rawCreateBody).env ?? {})
    expect(Object.keys(env).sort()).toEqual(Object.keys(originalEnv).sort())
    for (const key of Object.keys(env)) {
      if (key !== 'AGENT_RUNTIME_COORDINATION_TOKEN') expect(env[key]).toEqual(originalEnv[key])
    }
  }
  return identity
}

it.each([false, true])(
  'a lost reply retains one detached execution with a replay outage of %s',
  async (rootReadOutage) => {
    await withFixture(
      'dispatch-lost-reply',
      executables,
      async (fixture) => {
        const admissions = join(fixture.directory, 'direct-admissions.jsonl')
        const provider = fixtureProvider(fixture, 'tangle-sandbox')
        const start = startRetainedRun({
          provider,
          environment: {
            idempotencyKey: 'lost-dispatch',
            profile: {
              name: 'root',
              harness: 'opencode',
              model: { provider: 'offline', default: 'offline-test-model' },
            },
          },
          turn: { turnId: 'turn', prompt: 'Read the retained record.' },
          onAdmission: async (row) => record(admissions, row),
        })
        // The SDK retries the same POST. Only a lost replay leaves admission uncertain.
        if (rootReadOutage) await expect(start).rejects.toThrow()
        const control = rootReadOutage ? undefined : (await start).controlRef
        const state = await fixture.state()
        expect(requests(state, 'dispatch-reply-lost')).toHaveLength(1)
        const posts = requests(state, 'stream-http-request')
        expect(posts.length).toBeGreaterThan(1)
        expect(new Set(posts.map((post) => post.bodyDigest)).size).toBe(1)
        expect(requests(state, 'stream-replay')).toHaveLength(posts.length - 1)
        expect(state.runs).toHaveLength(1)
        const { environmentId, sessionId, executionId, runControlRef } = state.runs[0]!
        const rows = readRecords(admissions)
        expect(rows[0]).toMatchObject({ phase: 'intent', sessionId, executionId })
        expect(rows[1]).toMatchObject({
          phase: 'environment',
          environmentId,
          sessionId,
          executionId,
        })
        if (rootReadOutage) {
          expect(requests(state, 'root-read-timeout').length).toBeGreaterThan(0)
          expect(rows).toHaveLength(2)
          await fixture.control({ rootReadOutage: false })
        } else {
          expect(rows).toHaveLength(3)
          expect(rows[2]).toMatchObject({ phase: 'dispatched', controlRef: runControlRef })
          expect(control).toEqual(runControlRef)
        }
        const restored = await fixtureProvider(fixture, provider.name).get?.(environmentId)
        expect(restored?.id).toBe(environmentId)
        expect(await restored?.session?.(sessionId).status()).toBe('running')
        const after = await fixture.state()
        expect(requests(after, 'session-status').at(-1)).toMatchObject({
          environmentId,
          executionId,
        })
        expect(requests(after, 'dispatch')).toHaveLength(1)
        expect(requests(after, 'delete')).toHaveLength(0)
      },
      { coordinator: false, ...(rootReadOutage && { rootReadOutage }) },
    )
  },
)

it.each(['dispatch-refused', 'dispatch-partial', 'dispatch-lost-reply'] as const)(
  'required native capture %s preserves the original box and dispatch identity after restart',
  async (scenario) => {
    const refused = scenario !== 'dispatch-lost-reply'
    await withFixture(scenario, executables, async (fixture) => {
      await fixture.wait('first failed dispatch reached the actual attempt callback', async () =>
        (await fixture.state()).requests.some(
          (row) =>
            row.kind === 'successful-attempt-observer-barrier' &&
            row.phase === 'dispatch-failure-recorded',
        ),
      )
      const before = await fixture.events()
      const original = { inputs: inputs(before), intents: intents(before) }
      expect(original.inputs).toHaveLength(1)
      expect(original.intents).toHaveLength(1)
      const firstState = await fixture.state()
      const firstPosts = requests(firstState, 'stream-http-request')
      expect(firstPosts.length).toBeGreaterThan(0)
      expect(new Set(firstPosts.map((row) => row.bodyDigest)).size).toBe(1)
      expect(readRecords(join(fixture.directory, 'attempts.jsonl'))).toEqual([
        expect.objectContaining({ attempt: 1, error: expect.any(String) }),
      ])
      if (refused) {
        expect(requests(firstState, 'dispatch-refused').map((row) => row.status)).toEqual(
          firstPosts.map(() => (scenario === 'dispatch-partial' ? 502 : 503)),
        )
      } else {
        expect(requests(firstState, 'dispatch-reply-lost')).toHaveLength(1)
      }
      const wire = firstPosts[0]!
      const requested = object(object(wire.input).runControlRef)
      expect(requested).toMatchObject({
        environmentId: 'box-1',
        sessionId: original.intents[0]!.sessionId,
        executionId: original.intents[0]!.executionId,
      })
      expect(firstState.runs).toHaveLength(refused ? 0 : 1)
      expect(firstState.requests.some((row) => row.kind === 'required-capture-capabilities')).toBe(
        true,
      )
      expect(requests(firstState, 'create')).toHaveLength(1)
      expect(
        requests(firstState, 'create').every(
          (row) => object(row.rawCreateBody).requireNativeSessionCapture === true,
        ),
      ).toBe(true)
      expect(requests(firstState, 'delete')).toHaveLength(0)
      await fixture.killCoordinator()
      await fixture.control({ finish: true })
      await fixture.resume()
      await fixture.wait(
        'replacement attempt dispatches or records its recovery refusal',
        async () => {
          const state = await fixture.state()
          return (
            requests(state, 'successful-attempt-observer-barrier').length >= 2 ||
            (await fixture.events()).some(
              (event) =>
                event.kind === 'execution-admitted' && event.admission.phase === 'dispatched',
            )
          )
        },
      )
      const after = await fixture.events()
      expect(inputs(after)).toEqual(original.inputs)
      expect(intents(after)).toEqual(original.intents)
      expect(abandoned(after)).toHaveLength(0)
      const dispatched = after.filter(
        (event) => event.kind === 'execution-admitted' && event.admission.phase === 'dispatched',
      )
      if (refused) expect(dispatched).toHaveLength(1)
      else {
        // An existing running session may dedupe without an exact receipt. Keep UNKNOWN;
        // executionId alone never authorizes an admission, abandonment or another turn.
        expect(dispatched.length).toBeLessThanOrEqual(1)
        if (dispatched.length === 0)
          expect(readRecords(join(fixture.directory, 'attempts.jsonl')).at(-1)).toMatchObject({
            classification: 'transient',
            madeProgress: false,
            beforeModelEvent: true,
            error: expect.stringContaining('exact run control reference'),
          })
      }
      expect(executionResults(after)).toHaveLength(0)
      const state = await fixture.state()
      expect(state.provisions).toHaveLength(1)
      expect(state.boxes).toHaveLength(1)
      expect(state.runs).toHaveLength(1)
      expect(state.runs[0]).toMatchObject({
        environmentId: 'box-1',
        sessionId: requested.sessionId,
        executionId: requested.executionId,
        runControlRef: requested,
        status: 'running',
      })
      expect(requests(state, 'dispatch')).toHaveLength(1)
      expect(requests(state, 'execution-started-sent')).toHaveLength(refused ? 1 : 0)
      expect(state.provisions[0]!.key).toBe(original.intents[0]!.idempotencyKey)
      expect(requests(state, 'delete')).toHaveLength(0)
      expect(requests(state, 'native-result-ready')).toHaveLength(0)
      const posts = requests(state, 'stream-http-request')
      if (refused) expect(posts).toHaveLength(firstPosts.length + 1)
      else {
        expect(posts.length).toBeGreaterThanOrEqual(1)
        expect(posts.length).toBeLessThanOrEqual(2)
      }
      expect(
        posts.every(
          (row) =>
            row.environmentId === 'box-1' &&
            digest(object(object(row.input).runControlRef)) === digest(requested),
        ),
      ).toBe(true)
    })
  },
  45000,
)

describe('actual Tangle SDK uncertain root create identities', () => {
  it.each(['create-408'] as const)(
    'UC1 %s preserves its unresolved identity across SIGKILL/resume before the retry ceiling',
    async (scenario) => {
      await withFixture(
        scenario,
        executables,
        async (fixture) => {
          await fixture.wait(
            'two failed attempts are durable before the third can enter',
            async () =>
              (await fixture.state()).requests.some(
                (row) =>
                  row.kind === 'successful-attempt-observer-barrier' &&
                  row.phase === 'create-failure-recorded',
              ),
          )
          const identity = await assertOneIdentity(fixture)
          const before = requests(await fixture.state(), 'create').length
          const servicePid = JSON.parse(
            await readFile(join(fixture.directory, 'service-ready.json'), 'utf8'),
          ).pid
          const previousPid = fixture.coordinator!.pid
          await fixture.killCoordinator()
          await fixture.control({ finish: true })
          await fixture.resume()
          expect(fixture.coordinator!.pid).not.toBe(previousPid)
          expect(
            JSON.parse(await readFile(join(fixture.directory, 'service-ready.json'), 'utf8')).pid,
          ).toBe(servicePid)
          await fixture.wait(
            'the recovered service receives the original create identity',
            async () => requests(await fixture.state(), 'create').length > before,
          )
          await assertOneIdentity(fixture, identity)
          expect((await fixture.events()).some((event) => event.kind === 'root-reentered')).toBe(
            true,
          )
          await fixture.wait('original provision resolves to its exact native result', async () => {
            const state = await fixture.state()
            return (
              state.requests.some(
                (row) =>
                  row.kind === 'successful-attempt-observer-barrier' &&
                  row.phase === 'native-result-committed',
              ) && executionResults(await fixture.events(), rootId).length > 0
            )
          })
          await assertOneIdentity(fixture, identity)
          const state = await fixture.state()
          expect(requests(state, 'provision-admitted')).toHaveLength(1)
          expect(requests(state, 'dispatch')).toHaveLength(1)
          const results = executionResults(await fixture.events(), rootId)
          expect(results).toHaveLength(1)
          const accepted = results[0]!
          expect(accepted.spent.tokens).toMatchObject({
            input: 3,
            output: 2,
            cacheBreakdownKnown: false,
          })
          await assertAcceptedNativeResult(fixture, accepted)
          expect(requests(state, 'native-replay-consumed')).toHaveLength(1)
        },
        { holdCreateFailure: true },
      )
    },
    45000,
  )

  it.each(['create-408', 'create-503'] as const)(
    'UC1 %s settles three unchanged failures without replacing unresolved work',
    async (scenario) => {
      await withFixture(scenario, executables, async (fixture) => {
        await fixture.wait('bounded failure reaches the supervisor outcome', async () =>
          fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        await assertOneIdentity(fixture)
        const attempts = fixture.attempts().filter((row) => row.error !== undefined)
        expect(attempts).toHaveLength(3)
        expect(attempts.at(-1)?.stop).toBe(
          scenario === 'create-408' ? 'pending-unresolved' : 'repeated-failure',
        )
        const result = object(object(fixture.outcomes().at(-1)).result)
        expect(object(result.result)).toMatchObject({
          reason: 'driver-failed',
          continuation: { attempts: 3 },
        })
        const state = await fixture.state()
        expect(requests(state, 'dispatch')).toHaveLength(0)
        expect(executionResults(await fixture.events())).toHaveLength(0)
      })
    },
    45000,
  )

  it('UC2 accepted older A then authoritative loss cannot reset pending B after a real 408', async () => {
    await withFixture('older-lost', executables, async (fixture) => {
      await fixture.wait('old result plus B retry frontier', async () => {
        const events = await fixture.events()
        return (
          executionResults(events, rootId).length > 0 &&
          (await fixture.state()).requests.filter(
            (row) => row.kind === 'create' && row.status === 408,
          ).length >= 5
        )
      })
      await fixture.killCoordinator()
      const before = await fixture.events()
      const allInputs = inputs(before)
      expect(allInputs, 'A accepted and B pending are exactly two invocations').toHaveLength(2)
      const b = intents(before).at(-1)!
      const bInput = allInputs.at(-1)!
      expect(
        before.some(
          (event) =>
            event.kind === 'environment-teardown' &&
            event.environmentId === 'box-1' &&
            event.destroyed,
        ),
      ).toBe(true)
      expect(executionResults(before, rootId).some((event) => event.seq > bInput.seq)).toBe(false)
      expect(abandoned(before)).toHaveLength(0)
      const count = requests(await fixture.state(), 'create').length
      await fixture.resume()
      await fixture.wait(
        'B actually retries after process restart',
        async () => requests(await fixture.state(), 'create').length >= count + 3,
      )
      const after = await fixture.events()
      expect(inputs(after)).toEqual(allInputs)
      expect(intents(after).at(-1)).toEqual(b)
      expect(abandoned(after)).toHaveLength(0)
      const failures = (await fixture.state()).requests.filter(
        (row) => row.kind === 'create' && row.status === 408,
      )
      expect(new Set(failures.map((row) => row.key))).toEqual(new Set([b.idempotencyKey]))
    })
  }, 45000)

  it('UC3 authoritative loss of the current admitted target permits a genuinely new invocation', async () => {
    await withFixture('current-lost', executables, async (fixture) => {
      await fixture.wait('current target loss and replacement intent', async () => {
        const events = await fixture.events()
        return inputs(events).length >= 2 && intents(events).length >= 2
      })
      await fixture.killCoordinator()
      const events = await fixture.events()
      const identities = intents(events)
      expect(new Set(identities.map((row) => row.idempotencyKey)).size).toBeGreaterThanOrEqual(2)
      expect(
        events.some(
          (event) =>
            event.kind === 'environment-teardown' &&
            event.environmentId === 'box-1' &&
            event.destroyed,
        ),
      ).toBe(true)
      expect(
        (await fixture.state()).requests.some(
          (row) => row.kind === 'get' && row.environmentId === 'box-1' && row.absent,
        ),
      ).toBe(true)
    })
  }, 45000)

  it.each(['cancel-unknown', 'cancel-requested'] as const)(
    'UC4 %s retains the current identity until exact cancelled/not_live evidence',
    async (scenario) => {
      await withFixture(scenario, executables, async (fixture) => {
        await fixture.wait('actual exact cancellation', async () =>
          (await fixture.state()).requests.some((row) => row.kind === 'cancel'),
        )
        if (scenario === 'cancel-unknown') {
          await fixture.wait(
            'unchanged reconciliation settles with cancellation still unknown',
            async () => fixture.outcomes().some((row) => row.kind === 'settled'),
          )
          const events = await fixture.events()
          expect(inputs(events)).toHaveLength(1)
          expect(intents(events)).toHaveLength(1)
          expect(abandoned(events)).toHaveLength(0)
          const failures = fixture.attempts().filter((row) => row.error !== undefined)
          const last = failures.at(-1)
          expect(last).toMatchObject({ stop: 'pending-unresolved', pendingCause: 'unobservable' })
          // A distinct setup failure does not belong to the final unchanged-cause streak.
          const changed = failures.findLastIndex((row) => row.error !== last?.error)
          expect(failures.slice(changed + 1)).toHaveLength(3)
          expect(requests(await fixture.state(), 'dispatch')).toHaveLength(1)
          return
        }
        await fixture.wait(
          'asynchronous cancellation remains unconfirmed until status changes',
          async () => {
            const requests = (await fixture.state()).requests
            return (
              requests
                .slice(requests.findIndex((row) => row.kind === 'cancel') + 1)
                .filter((row) => row.kind === 'session-status' && row.status === 'running')
                .length >= 2
            )
          },
        )
        const held = await fixture.events()
        expect(inputs(held)).toHaveLength(1)
        expect(intents(held)).toHaveLength(1)
        expect(abandoned(held)).toHaveLength(0)
        const first = intents(held)[0]!
        await fixture.control({
          cancelEffect: 'cancelled',
          nativeStatus: 'cancelled',
        })
        await fixture.wait('confirmed terminal stop authorizes next invocation', async () => {
          const events = await fixture.events()
          return (
            abandoned(events).length > 0 && inputs(events).length > 1 && intents(events).length > 1
          )
        })
        const events = await fixture.events()
        expect(abandoned(events)).toContainEqual(
          expect.objectContaining({
            outcome: 'stopped',
            stop: expect.objectContaining({
              effect: 'cancelled',
              executionId: first.executionId,
            }),
          }),
        )
        expect(intents(events).at(-1)?.idempotencyKey).not.toBe(first.idempotencyKey)
      })
    },
    60000,
  )
})

describe('typed real command credential refusal and accepted evidence', () => {
  it('terminal SDK HTTP400 settles once even when root-stop pausing is enabled', async () => {
    await withFixture('terminal-ceiling', executables, async (fixture) => {
      await fixture.wait(
        'terminal refusal or its invalid stop-pause',
        async () =>
          fixture.outcomes().length > 0 ||
          fixture.attempts().some((attempt) => attempt.replacesStop === 'terminal-error'),
      )
      const events = await fixture.events()
      const pauses = events.filter((event) => event.kind === 'paused')
      // The old implementation reaches an actual pause; cancel it through the public operation
      // before asserting, so the RED is semantic and cleanup never waits for the pause ladder.
      if (pauses.length > 0) {
        cancelRun(join(fixture.directory, 'run'), 'ceiling-red-cleanup', {
          operator: 'local-integration',
          source: 'test',
          reason: 'join the observed invalid terminal-error pause',
        })
        await fixture.wait('invalid pause cancellation settled', async () =>
          fixture.outcomes().some((outcome) => outcome.kind === 'settled'),
        )
        expect(object(object(fixture.outcomes()[0]!.result).result)).toMatchObject({
          kind: 'no-winner',
          reason: 'cancelled',
          operationId: 'ceiling-red-cleanup',
        })
        expect(
          readRunCancellation(join(fixture.directory, 'run'), 'ceiling-red-cleanup'),
        ).toMatchObject({
          operationId: 'ceiling-red-cleanup',
          effect: 'cancelled',
        })
      }
      expect(pauses, 'a terminal refusal must never become a root stop-pause').toHaveLength(0)
      expect(fixture.attempts()).toEqual([
        expect.objectContaining({ attempt: 1, classification: 'terminal', stop: 'terminal-error' }),
      ])
      expect(fixture.attempts()[0]).not.toHaveProperty('retryInMs')
      expect(fixture.attempts()[0]?.error).toContain('requested CPU 16 exceeds tenant ceiling 8')
      const outcomes = fixture.outcomes()
      expect(outcomes).toEqual([expect.objectContaining({ kind: 'settled' })])
      const result = object(object(outcomes[0]!.result).result)
      expect(result).toMatchObject({ kind: 'no-winner', reason: 'driver-failed' })
      expect(object(result.error).message).toContain('terminal-error')
      expect(object(result.error).message).toContain('ValidationError')
      const state = await fixture.state()
      expect(requests(state, 'create')).toEqual([
        expect.objectContaining({ status: 400, resources: { cpuCores: 16 }, profile: 'root' }),
      ])
      expect(state.provisions).toHaveLength(0)
      expect(state.boxes).toHaveLength(0)
      expect(state.runs).toHaveLength(0)
      expect(requests(state, 'dispatch')).toHaveLength(0)
      expect(readRecords(join(fixture.directory, 'credential-calls.jsonl'))).toEqual([
        expect.objectContaining({ profile: 'root', number: 1, refused: false }),
      ])
      expect(
        events.filter(
          (event) => event.kind === 'execution-admitted' && event.admission.phase === 'dispatched',
        ),
      ).toHaveLength(0)
    })
  }, 45000)

  it('UC5 unsupported route before SDK create settles the nested manager once without abandon', async () => {
    await withFixture('unsupported-intent', executables, async (fixture) => {
      const child = `${rootId}:s0`
      await fixture.wait('typed nested refusal disposition', async () => {
        const events = await fixture.events()
        const down = events.some(
          (event) => event.kind === 'settled' && event.id === child && event.status === 'down',
        )
        const retained = events.some(
          (event) =>
            event.kind === 'reconciled' &&
            event.id === child &&
            event.retainedPendingCause === 'nested-recovery',
        )
        const terminalRefusal = events.some(
          (event) =>
            event.kind === 'driver-attempt' &&
            event.id === child &&
            event.record.stop === 'terminal-error' &&
            event.record.pendingCause === 'request-rejected',
        )
        const commanded = readRecords(join(fixture.directory, 'credential-calls.jsonl')).some(
          (row) => row.kind === 'credential-command' && row.profile === 'credential-manager',
        )
        // Baseline closes this cursor only on later recovery/release, so its fsynced retained
        // disposition is the causal frontier; another command invocation is not guaranteed.
        return down || (retained && terminalRefusal && commanded)
      })
      await fixture.killCoordinator()
      const events = await fixture.events()
      const down = events.filter(
        (event) => event.kind === 'settled' && event.id === child && event.status === 'down',
      )
      expect(
        down,
        'definitive intent-only refusal must settle once without nested recovery',
      ).toHaveLength(1)
      expect(down[0]).not.toHaveProperty('retainedExecution')
      expect(down[0]).not.toHaveProperty('retainedPendingCause')
      const journal = new FileSpawnJournal(join(fixture.directory, 'run', 'spawn-journal.jsonl'))
      const parentTree = (await journal.loadTree(rootId))!
      const wrapper = parentTree.find(
        (event): event is Extract<SpawnEvent, { kind: 'spawned' }> =>
          event.kind === 'spawned' && event.id === child,
      )!
      expect(wrapper.ownedTreeRoot).toBeDefined()
      const nativeTree = (await journal.loadTree(wrapper.ownedTreeRoot!))!
      const wrapperInputs = inputs(parentTree, child)
      const nativeInputs = inputs(nativeTree, child)
      // A managed child has one wrapper admission and one native owner input in distinct trees.
      // Keep provenance instead of treating their shared node id as a second native attempt.
      expect(wrapperInputs).toHaveLength(1)
      expect(nativeInputs).toHaveLength(1)
      expect(wrapperInputs[0]!.taskRef).toBe(nativeInputs[0]!.taskRef)
      expect(inputs(events, child)).toHaveLength(wrapperInputs.length + nativeInputs.length)
      expect(intents(parentTree, child)).toHaveLength(0)
      expect(intents(nativeTree, child)).toHaveLength(1)
      expect(intents(events, child)).toHaveLength(1)
      expect(abandoned(events, child)).toHaveLength(0)
      expect(readRecords(join(fixture.directory, 'credential-calls.jsonl'))).toHaveLength(1)
      const state = await fixture.state()
      expect(
        state.requests.filter(
          (row) => row.kind === 'create' && row.profile === 'credential-manager',
        ),
      ).toHaveLength(0)
      expect(
        state.requests.filter((row) => row.kind === 'dispatch' && row.environmentId !== 'box-1'),
      ).toHaveLength(0)
      expect(
        events.filter((event) => event.kind === 'driver-attempt' && event.id === child),
      ).toEqual([
        expect.objectContaining({
          record: expect.objectContaining({ stop: 'terminal-error', attempt: 1 }),
        }),
      ])
    })
  }, 45000)

  it.each(['unsupported-environment', 'unsupported-descendant'] as const)(
    'UC6 %s cannot turn existing admission or descendant work into terminal refusal',
    async (scenario) => {
      await withFixture(scenario, executables, async (fixture) => {
        const child = `${rootId}:s0`
        if (scenario === 'unsupported-descendant') {
          await fixture.wait(
            'accepted manager turn and same-key grandchild create in flight',
            async () =>
              executionResults(await fixture.events(), child).length > 0 &&
              requests(await fixture.state(), 'grandchild-create-in-flight').length > 0,
          )
          const commands = readRecords(join(fixture.directory, 'credential-calls.jsonl'))
          expect(commands.length).toBeGreaterThan(0)
          expect(commands.every((row) => row.refused === false)).toBe(true)
          fixture.credentialMode(true)
          record(join(fixture.directory, 'proof-phases.jsonl'), {
            kind: 'descendant-refusal-armed',
            at: new Date().toISOString(),
            credentialCalls: commands.length,
          })
          // Arm only after actual accepted manager work and grandchild create; create/recovery
          // may legitimately resolve credentials more than once. The public steer supplies work.
          await fixture.control({ steerManager: true })
        }
        await fixture.wait('typed refusal preserves the admitted nested manager', async () => {
          const events = await fixture.events()
          return (
            readRecords(join(fixture.directory, 'credential-calls.jsonl')).some(
              (row) => row.refused === true,
            ) &&
            events.some(
              (event) =>
                event.kind === 'driver-attempt' &&
                event.id === child &&
                event.record.stop === 'terminal-error' &&
                event.record.pendingCause === 'request-rejected',
            ) &&
            events.some(
              (event) =>
                event.kind === 'reconciled' &&
                event.id === child &&
                event.retainedPendingCause === 'nested-recovery',
            )
          )
        })
        if (scenario === 'unsupported-descendant')
          await fixture.wait(
            'live grandchild create closed before coordinator shutdown',
            async () =>
              requests(await fixture.state(), 'steered-grandchild-create-closed').length > 0,
          )
        await fixture.killCoordinator()
        const events = await fixture.events()
        const commands = readRecords(join(fixture.directory, 'credential-calls.jsonl'))
        const refusals = commands.filter((row) => row.refused === true)
        expect(refusals).toEqual([
          expect.objectContaining({ profile: 'credential-manager', refused: true }),
        ])
        if (scenario === 'unsupported-environment') expect(commands).toHaveLength(2)
        else {
          const firstRefusal = commands.findIndex((row) => row.refused === true)
          expect(firstRefusal).toBeGreaterThan(0)
          expect(commands.slice(0, firstRefusal).every((row) => row.refused === false)).toBe(true)
          expect(commands.slice(firstRefusal)).toHaveLength(1)
        }
        expect(
          events.some(
            (event) =>
              event.kind === 'execution-admitted' &&
              event.id === child &&
              event.admission.phase === 'environment',
          ),
        ).toBe(true)
        expect(
          events.some(
            (event) =>
              (event.kind === 'settled' || event.kind === 'cancelled') && event.id === child,
          ),
        ).toBe(false)
        expect(abandoned(events, child)).toHaveLength(0)
        expect(
          events.filter(
            (event) =>
              event.kind === 'reconciled' &&
              event.id === child &&
              event.retainedPendingCause === 'nested-recovery',
          ),
        ).toHaveLength(1)
        expect(
          events.filter(
            (event) =>
              event.kind === 'driver-attempt' &&
              event.id === child &&
              event.record.stop === 'terminal-error' &&
              event.record.pendingCause === 'request-rejected',
          ),
        ).toHaveLength(1)
        if (scenario === 'unsupported-descendant') {
          expect(
            events.some((event) => event.kind === 'spawned' && event.id === `${child}:s0`),
          ).toBe(true)
          const accepted = executionResults(events, child)
          expect(accepted).toHaveLength(1)
          await assertAcceptedNativeResult(fixture, accepted[0]!)
          expect(requests(await fixture.state(), 'descendant-steer-delivered')).toHaveLength(1)
          // The executor aborts and joins its descendants before recording nested recovery.
          // That owned cleanup must not become ordinary terminal settlement of the manager.
          expect(
            events.filter(
              (event) =>
                event.kind === 'settled' &&
                event.id === `${child}:s0` &&
                event.status === 'down' &&
                event.reason === 'driver stopped',
            ),
          ).toHaveLength(1)
          expect(
            (await fixture.state()).requests.some(
              (row) => row.kind === 'create' && row.profile === 'pending-grandchild',
            ),
          ).toBe(true)
        }
      })
    },
    45000,
  )
})

describe('accepted native recovery and historical identities', () => {
  it('rejoins the original root after repeated gateway timeouts while its admitted child works', async () => {
    await withFixture(
      'accepted',
      executables,
      async (fixture) => {
        const blobs = new FileResultBlobStore(join(fixture.directory, 'run', 'blobs'))
        const rootReads = (events: SpawnEvent[]) =>
          Promise.all(
            events.flatMap((event) =>
              event.kind === 'execution-evidence' && event.id === rootId
                ? [blobs.get(event.outRef)]
                : [],
            ),
          )
        await fixture.wait(
          'the root retrying its read with its native child admitted',
          async () => {
            expect(
              fixture.attempts().filter((row) => row.error !== undefined || row.stop !== undefined),
              'admitted read failures must stay in the original driver attempt',
            ).toEqual([])
            const events = await fixture.events()
            return (
              requests(await fixture.state(), 'root-read-timeout').length >= 4 &&
              events.some(
                (event) =>
                  event.kind === 'execution-admitted' &&
                  event.id === `${rootId}:s0` &&
                  event.admission.phase === 'dispatched',
              ) &&
              (await rootReads(events))
                .map(object)
                .some((value) => value.kind === 'retained-read' && value.state === 'waiting')
            )
          },
        )
        const held = await fixture.state()
        expect(held.runs).toHaveLength(2)
        const [root, leaf] = held.runs
        expect(leaf).toMatchObject({ status: 'running' })
        const refused = requests(held, 'root-read-timeout')
        expect(refused.length).toBeGreaterThanOrEqual(4)
        expect(new Set(refused.map((row) => row.executionId))).toEqual(new Set([root!.executionId]))
        expect(requests(held, 'dispatch')).toHaveLength(2)
        expect(requests(held, 'cancel')).toEqual([])
        expect(requests(held, 'delete')).toEqual([])
        expect(abandoned(await fixture.events())).toEqual([])

        await fixture.control({ rootReadOutage: false, finish: true })
        await fixture.wait(
          'original child committed its result and the pursuit settled',
          async () => fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        const events = await fixture.events()
        const result = executionResults(events, `${rootId}:s0`)
        expect(result).toHaveLength(1)
        await assertAcceptedNativeResult(fixture, result[0]!)
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'settled',
              id: `${rootId}:s0`,
              status: 'done',
              outRef: result[0]!.outRef,
            }),
          ]),
        )
        const firstRootResult = executionResults(events, rootId)[0]!
        expect(acceptedExecutionId(events, firstRootResult)).toBe(root!.executionId)
        expect(acceptedExecutionId(events, result[0]!)).toBe(leaf!.executionId)
        await assertAcceptedNativeResult(fixture, firstRootResult)
        expect(await rootReads(events)).toContainEqual(
          expect.objectContaining({
            kind: 'retained-read',
            executionId: root!.executionId,
            state: 'recovered',
            lastStatus: 504,
          }),
        )
        // A later pursuit turn can dispatch only after the original root has committed its result.
        expect(intents(events.slice(0, events.indexOf(firstRootResult)), rootId)).toHaveLength(1)
        expect(abandoned(events)).toEqual([])
        const acceptedIds = executionResults(events).map((row) => acceptedExecutionId(events, row))
        expect(new Set(acceptedIds).size).toBe(acceptedIds.length)
        const recovered = await fixture.state()
        const dispatchedIds = requests(recovered, 'dispatch').map((row) => row.executionId)
        expect(dispatchedIds.sort()).toEqual(acceptedIds.sort())
        expect(fixture.outcomes().find((row) => row.kind === 'settled')).toMatchObject({
          result: { result: { kind: 'winner' } },
        })
      },
      { rootReadOutage: true },
    )
  }, 120_000)

  /** Move the running root to another model, as an operator does. */
  async function moveRoot(fixture: ProcessFixture, boundary: 'next_turn' | 'next_model_request') {
    const journal = new FileSpawnJournal(join(fixture.directory, 'run', 'spawn-journal.jsonl'))
    const target = { journal, runId: rootId, nodeId: rootId }
    await fixture.wait(
      'first dispatch committed',
      async () => (await readActiveRetainedNodeControl(target)) !== null,
    )
    const run = (await readActiveRetainedNodeControl(target))!.controlRef
    const provider = fixtureProvider(fixture, run.provider)
    const handle = await reconnectRetainedRun({ provider, controlRef: run })
    const request = {
      operationId: 'select-second-model',
      run,
      modelChange: { model: 'fixture-next-model', boundary },
    }
    const acknowledgement = await handle?.changeModel?.(request)
    expect(acknowledgement).toMatchObject({ status: 'queued' })
    return { run, modelSelection: { request, acknowledgement } }
  }

  function modelsRun(state: ServiceState) {
    return state.runs.map((native) => object(object(native.backend.profile).model).default)
  }

  it('keeps an accepted model when its owner is killed and the box is lost before the next turn starts', async () => {
    await withFixture('model-selection', executables, async (fixture) => {
      await fixture.control({ holdSuccessor: true })
      const { modelSelection } = await moveRoot(fixture, 'next_model_request')
      await fixture.control({ finish: true })
      await fixture.wait(
        'the second turn is sent and gets no answer',
        async () => requests(await fixture.state(), 'successor-held').length > 0,
      )
      await fixture.killCoordinator()
      const [, sealed, ...more] = inputs(await fixture.events())
      expect(sealed?.modelSelection).toEqual(modelSelection)
      expect(more).toEqual([])
      await fixture.control({ holdSuccessor: false, lost: ['box-1'] })
      await fixture.resume()
      await fixture.wait('the replacement turns settle the run', async () =>
        fixture.outcomes().some((row) => row.kind === 'settled'),
      )
      const state = await fixture.state()
      expect(state.runs.map((native) => native.environmentId)).toEqual(['box-1', 'box-2', 'box-2'])
      expect(modelsRun(state)).toEqual([
        'fixture-model',
        'fixture-next-model',
        'fixture-next-model',
      ])
      const replacement = inputs(await fixture.events())[2]
      expect(replacement?.modelSelection).toEqual(modelSelection)
      expect(replacement).not.toHaveProperty('previousRun')
    })
  }, 120_000)

  it('waits for a staged model while the provider cannot say what its box supports', async () => {
    await withFixture('model-selection', executables, async (fixture) => {
      const { run, modelSelection } = await moveRoot(fixture, 'next_turn')
      await fixture.control({ discoveryUnavailable: true, finish: true })
      await fixture.wait('the read waits, or the next turn was sealed without it', async () => {
        const events = await fixture.events()
        if (inputs(events).length > 1) return true
        const blobs = new FileResultBlobStore(join(fixture.directory, 'run', 'blobs'))
        const evidence = await Promise.all(
          events.flatMap((event) =>
            event.kind === 'execution-evidence' ? [blobs.get(event.outRef)] : [],
          ),
        )
        return evidence
          .map(object)
          .some((row) => row.kind === 'retained-read' && row.operation === 'model-selection')
      })
      await fixture.control({ discoveryUnavailable: false })
      await fixture.wait('the run settles', async () =>
        fixture.outcomes().some((row) => row.kind === 'settled'),
      )
      expect(inputs(await fixture.events())[1]).toMatchObject({ modelSelection, previousRun: run })
      expect(modelsRun(await fixture.state())).toEqual([
        'fixture-model',
        'fixture-next-model',
        'fixture-next-model',
      ])
    })
  }, 120_000)

  it('stops repeated root gateway reads at the attempt limit when its caller allows no wait', async () => {
    await withFixture(
      'accepted',
      executables,
      async (fixture) => {
        await fixture.wait('supervisor recorded the final attempt', async () =>
          fixture.attempts().some((row) => row.stop !== undefined),
        )
        const attempts = fixture.attempts().filter((row) => row.error !== undefined)
        expect(attempts).toHaveLength(2)
        expect(attempts.at(-1)).toMatchObject({ classification: 'transient', stop: 'max-attempts' })
        const held = await fixture.state()
        const refused = requests(held, 'root-read-timeout')
        expect(refused.length).toBeGreaterThanOrEqual(2)
        expect(new Set(refused.map((row) => row.executionId))).toEqual(
          new Set([held.runs[0]!.executionId]),
        )
        expect(held.runs).toHaveLength(2)
        expect(requests(held, 'dispatch')).toHaveLength(2)
      },
      { rootReadOutage: true, maxDriverAttempts: 2, withoutRunDeadline: true },
    )
  }, 120_000)

  it.each([
    ['next_turn'],
    ['next_model_request'],
    ['next_model_request', 'its owner restarts'],
  ] as const)(
    'keeps a model accepted at %s for every later turn of the same native session (%s)',
    async (boundary, restart?: string) => {
      await withFixture('model-selection', executables, async (fixture) => {
        const journal = new FileSpawnJournal(join(fixture.directory, 'run', 'spawn-journal.jsonl'))
        const target = { journal, runId: rootId, nodeId: rootId }
        await fixture.wait(
          'first dispatch committed',
          async () =>
            intents(await fixture.events()).length > 0 &&
            (await readActiveRetainedNodeControl(target)) !== null,
        )
        const first = await readActiveRetainedNodeControl(target)
        if (!first) throw new Error('root has no current dispatch')
        const run = first.controlRef
        const provider = fixtureProvider(fixture, run.provider)
        const handle = await reconnectRetainedRun({ provider, controlRef: run })
        expect(await handle?.modelChangeCapability?.(run)).toMatchObject({
          run,
          boundary: 'next_turn',
        })
        const request = {
          operationId: 'select-second-model',
          run,
          modelChange: { model: 'fixture-next-model', boundary },
        }
        const acknowledgement = await handle?.changeModel?.(request)
        expect(acknowledgement).toMatchObject({
          status: 'queued',
          modelChange: request.modelChange,
        })
        const owner = await provider.get?.(run.environmentId)
        if (!owner?.dispatch) throw new Error('missing actual retained session dispatch')
        await expect(
          owner.dispatch({
            sessionId: run.sessionId,
            executionId: 'stale-caller-target',
            turnId: 'stale-caller-turn',
            prompt: 'This stale turn cannot run.',
            model: request.modelChange.model,
            previousRun: { ...run, executionId: 'superseded-source' },
          }),
        ).rejects.toThrow(/predecessor|previousRun|previous run/i)

        expect((await fixture.state()).runs).toHaveLength(1)
        if (restart !== undefined) {
          await fixture.killCoordinator()
          await fixture.resume()
        }
        await fixture.control({ finish: true })
        await fixture.wait('native third turn submitted', async () =>
          fixture.outcomes().some((row) => row.kind === 'settled'),
        )
        const state = await fixture.state()
        const posts = requests(state, 'stream-http-request')
        const selected = state.runs.map((native) => {
          const post = posts.find((row) => row.executionId === native.executionId)
          if (!post) throw new Error('admitted execution lacks a native dispatch')
          return object(post.input)
        })
        expect(readRecords(join(fixture.directory, 'successor-replay.jsonl'))).toEqual([
          { current: state.runs[1]?.runControlRef, replay: state.runs[1]?.runControlRef },
          { current: state.runs[2]?.runControlRef, replay: state.runs[1]?.runControlRef },
        ])
        expect(state.runs.map((native) => object(native.backend.model ?? {}).model)).toEqual([
          undefined,
          'fixture-next-model',
          'fixture-next-model',
        ])
        const profiles = state.runs.map((native) => object(object(native.backend.profile).model))
        expect(profiles.map((model) => model.default)).toEqual([
          'fixture-model',
          'fixture-next-model',
          'fixture-next-model',
        ])
        expect(state.runs.map((native) => native.sessionId)).toEqual([
          run.sessionId,
          run.sessionId,
          run.sessionId,
        ])
        expect(new Set(state.runs.map((native) => native.executionId)).size).toBe(3)
        expect(selected.map((input) => input.previousRun)).toEqual([
          undefined,
          state.runs[0]!.runControlRef,
          state.runs[1]!.runControlRef,
        ])
        const inputs = ((await journal.loadTree(rootId)) ?? []).filter(
          (event) => event.kind === 'execution-input',
        )
        expect(inputs.map((input) => input.previousRun)).toEqual([
          undefined,
          state.runs[0]!.runControlRef,
          state.runs[1]!.runControlRef,
        ])
        expect(inputs.map((input) => input.modelSelection)).toEqual([
          undefined,
          { request, acknowledgement },
          { request, acknowledgement },
        ])
        // The turn that accepted a live change records it; a choice staged for the next turn is that
        // turn's own input.
        expect(
          executionResults(await fixture.events(), rootId).map((result) => result.modelChanges),
        ).toEqual([
          boundary === 'next_model_request' ? [{ request, acknowledgement }] : undefined,
          undefined,
          undefined,
        ])
        expect(await readActiveRetainedNodeControl(target)).toBeNull()
      })
    },
    120_000,
  )

  it('attributes delayed provider replies across overlapping accepted model changes', async () => {
    await withFixture('overlapping-model-selection', executables, async (fixture) => {
      const journal = new FileSpawnJournal(join(fixture.directory, 'run', 'spawn-journal.jsonl'))
      const target = { journal, runId: rootId, nodeId: rootId }
      await fixture.wait(
        'retained dispatch committed',
        async () => !!(await readActiveRetainedNodeControl(target)),
      )
      const active = await readActiveRetainedNodeControl(target)
      if (!active) throw new Error('root has no active dispatch')
      const run = active.controlRef
      const handle = await reconnectRetainedRun({
        provider: fixtureProvider(fixture, run.provider),
        controlRef: run,
      })
      const models = ['fixture-b@revision-b', 'fixture-c@revision-c']
      for (const model of models) {
        const receipt = await handle?.changeModel?.({
          operationId: model,
          run,
          modelChange: { model, boundary: 'next_model_request' },
        })
        expect(receipt?.status).toBe('queued')
      }
      await fixture.control({ finish: true })
      await fixture.wait('delayed native reports settled', async () =>
        fixture.outcomes().some((row) => row.kind === 'settled'),
      )
      const reports = (await fixture.events()).flatMap((row) =>
        row.kind === 'metered' ? (row.providerModel?.attempts ?? []) : [],
      )
      expect(reports.flatMap((attempt) => attempt.providerReportedModels ?? [])).toEqual(models)
      expect(reports.some((attempt) => attempt.identityConflict)).toBe(false)
    })
  }, 120_000)

  it('UC7 accepted native result, descendant accounting and delivered-only finalizer survive process recovery', async () => {
    const recoverSteeredChild = async (fixture: ProcessFixture) => {
      await fixture.wait(
        'child admission durable',
        async () =>
          (await fixture.events()).some(
            (event) =>
              event.kind === 'execution-admitted' &&
              event.id === `${rootId}:s0` &&
              event.admission.phase === 'dispatched',
          ) &&
          requests(await fixture.state(), 'mcp-call').some((call) => call.name === 'steer_agent'),
      )
      const coordination = () =>
        readRecords(join(fixture.directory, 'run', 'coordination-log.jsonl')).map((row) =>
          object(row.event),
        )
      const instruction = object(
        coordination().find(
          (event) => event.type === 'instruction' && object(event.instruction).kind === 'steer',
        )?.instruction,
      )
      expect(instruction).toMatchObject({
        receiptId: expect.any(String),
        toWorker: `${rootId}:s0`,
        instruction: 'Record the second measurement before finishing.',
        interrupt: true,
      })
      await fixture.wait(
        'native admission acknowledged to the parent for the exact child',
        async () =>
          coordination().some(
            (event) =>
              event.type === 'acknowledgement' &&
              object(event.acknowledgement).messageId === instruction.receiptId,
          ),
      )
      const steeringState = await fixture.state()
      const steeredChild = steeringState.runs.find((run) => run.environmentId === 'box-2')!
      expect(steeredChild).toBeDefined()
      expect(coordination()).toContainEqual(
        expect.objectContaining({
          type: 'acknowledgement',
          acknowledgement: expect.objectContaining({
            by: 'queued',
            messageId: instruction.receiptId,
            attemptId: steeredChild.executionId,
          }),
        }),
      )
      expect(requests(steeringState, 'native-steer')).toEqual([
        expect.objectContaining({
          environmentId: steeredChild.environmentId,
          sessionId: steeredChild.sessionId,
          instruction: {
            run: steeredChild.runControlRef,
            operationId: instruction.receiptId,
            message: expect.stringContaining(String(instruction.instruction)),
            interrupt: true,
          },
        }),
      ])
      const journal = new FileSpawnJournal(join(fixture.directory, 'run', 'spawn-journal.jsonl'))
      const target = { journal, runId: rootId, nodeId: `${rootId}:s0` }
      const active = await readActiveRetainedNodeControl(target)
      if (!active?.profileRef) throw new Error('missing admitted worker or authored worker profile')
      expect(active.controlRef).toEqual(steeredChild.runControlRef)
      const authored = await new FileResultBlobStore(join(fixture.directory, 'run', 'blobs')).get(
        active.profileRef,
      )
      expect(authored).toMatchObject({ name: 'delivered-leaf' })
      const provider = fixtureProvider(fixture, active.controlRef.provider)
      const handle = await reconnectRetainedRun({ provider, controlRef: active.controlRef })
      if (!handle?.changeModel || !handle.modelChangeCapability)
        throw new Error('retained handle omitted native model inspection or control')
      // A legacy service advertises no boundary. A stale operator ref cannot steer the worker.
      expect(await handle.modelChangeCapability(active.controlRef)).toBeUndefined()
      expect(
        await handle.changeModel({
          run: { ...active.controlRef, executionId: 'obsolete-native-execution' },
          operationId: 'stale-selection',
          modelChange: { model: 'other-native-model', boundary: 'next_model_request' },
        }),
      ).toMatchObject({ status: 'not_live', run: { executionId: 'obsolete-native-execution' } })
      await fixture.control({ childSteerObserved: true })
      await fixture.wait(
        'parent native result committed',
        async () => executionResults(await fixture.events(), rootId).length > 0,
      )
      await fixture.killCoordinator()
      const committed = await fixture.events()
      const accepted = executionResults(committed)
      const dispatched = requests(await fixture.state(), 'dispatch')
      const heldState = await fixture.state()
      const heldChild = dispatched.find((row) => row.environmentId === 'box-2')!
      expect(heldChild).toBeDefined()
      const previousChildReads = heldState.requests.filter(
        (row) => row.kind === 'events' && row.executionId === heldChild.executionId,
      ).length
      const previousRegistrations = Object.keys(heldState.routes).map((key) => ({
        key,
        count: heldState.requests.filter((row) => row.kind === 'control' && row.routeKey === key)
          .length,
      }))
      await fixture.resume()
      await fixture.wait(
        'replacement owners registered and exact child actually rejoined',
        async () => {
          const state = await fixture.state()
          return (
            previousRegistrations.every(
              ({ key, count }) =>
                state.requests.filter((row) => row.kind === 'control' && row.routeKey === key)
                  .length > count,
            ) &&
            state.requests.filter(
              (row) => row.kind === 'events' && row.executionId === heldChild.executionId,
            ).length > previousChildReads
          )
        },
      )
      // The original native execution stays held until its replacement owner has restored
      // coordination authority and actually rejoined that exact child execution.
      await fixture.control({ finish: true })
      await fixture.wait('recovered child native result and settlement committed', async () => {
        const events = await fixture.events()
        return (
          events.some(
            (event) =>
              event.kind === 'settled' && event.id === `${rootId}:s0` && event.status === 'done',
          ) && executionResults(events, `${rootId}:s0`).length > 0
        )
      })
      const recovered = (await fixture.events()).filter(
        (event) =>
          (event.kind === 'execution-result' || event.kind === 'settled') &&
          event.id === `${rootId}:s0`,
      )
      for (const event of recovered) {
        expect(event.verdict?.valid, 'recovered leaf must preserve its delivery verdict').toBe(true)
      }
      await fixture.wait('pursuit settled through existing finalizer', async () =>
        fixture.outcomes().some((row) => row.kind === 'settled'),
      )
      const events = await fixture.events()
      for (const event of accepted) expect(events).toContainEqual(event)
      const child = `${rootId}:s0`
      expect(events.filter((event) => event.kind === 'spawned' && event.id === child)).toHaveLength(
        1,
      )
      expect(
        events.filter(
          (event) => event.kind === 'settled' && event.id === child && event.status === 'done',
        ),
      ).toHaveLength(1)
      const finalizers = readRecords(join(fixture.directory, 'finalizer.jsonl'))
      expect(
        finalizers.filter((row) => Array.isArray(row.delivered) && row.delivered.length === 1),
      ).toHaveLength(1)
      expect(executionResults(events, child)).toHaveLength(1)
      expect(await readActiveRetainedNodeControl(target)).toBeNull()
      const finalState = await fixture.state()
      expect(requests(finalState, 'native-steer')).toEqual(requests(steeringState, 'native-steer'))
      const allDispatches = requests(finalState, 'dispatch')
      const childDispatch = dispatched.find((row) => row.environmentId === 'box-2')!
      expect(childDispatch).toBeDefined()
      expect(
        allDispatches.filter((row) => row.executionId === childDispatch.executionId),
      ).toHaveLength(1)
      const settled = events.find(
        (event): event is Extract<SpawnEvent, { kind: 'settled' }> =>
          event.kind === 'settled' && event.id === child && event.status === 'done',
      )!
      // This explicitly authored ordinary leaf owns its native spend in its settlement.
      // No nested driver re-homes a second inference charge for the same native execution.
      expect(settled).toMatchObject({
        spent: { tokens: { input: 3, output: 2, cacheBreakdownKnown: false } },
      })
      const parentEvents = (await new FileSpawnJournal(
        join(fixture.directory, 'run', 'spawn-journal.jsonl'),
      ).loadTree(rootId))!
      expect(
        parentEvents.filter((event) => event.kind === 'metered' && event.id === child),
      ).toHaveLength(0)
      const nativeResult = executionResults(parentEvents, child)[0]!
      expect(nativeResult).toBeDefined()
      expect(settled.outRef).toBe(nativeResult.outRef)
      await assertAcceptedNativeResult(fixture, nativeResult)
      const leafCreate = (await fixture.state()).requests.find(
        (row) => row.kind === 'create' && row.profile === 'delivered-leaf',
      )!
      expect(leafCreate).toBeDefined()
      const leafProfile = object(object(object(leafCreate.rawCreateBody).backend).profile)
      expect(leafProfile).not.toHaveProperty('seats')
      expect(
        Object.keys(object(leafProfile.tools ?? {})).filter((name) =>
          name.startsWith('agent_runtime_coordination_'),
        ),
      ).toHaveLength(0)
      const outcomes = fixture.outcomes().filter((row) => row.kind === 'settled')
      expect(outcomes).toHaveLength(1)
      const pursuit = outcomes[0]!.result as {
        result: {
          kind: string
          spentTotal: {
            tokens: { input: number; output: number; cacheBreakdownKnown?: false }
            tokensKnown: boolean
            usdKnown: boolean
          }
          tree: { inFlight: number }
        }
      }
      expect(pursuit.result.kind).toBe('winner')
      const acceptedResults = executionResults(events)
      for (const result of acceptedResults) await assertAcceptedNativeResult(fixture, result)
      const acceptedExecutions = new Set(
        acceptedResults.map((result) => acceptedExecutionId(events, result)),
      )
      expect(acceptedExecutions.size).toBe(acceptedResults.length)
      const completedExecutions = new Set(
        (await fixture.state()).runs
          .filter((run) => run.status === 'completed')
          .map((run) => run.executionId),
      )
      expect(acceptedExecutions).toEqual(completedExecutions)
      expect(pursuit.result.spentTotal.tokens).toEqual({
        input: acceptedExecutions.size * 3,
        output: acceptedExecutions.size * 2,
        cacheBreakdownKnown: false,
      })
      // On failure, name each node's recorded spend: CI keeps no fixture directory to inspect.
      expect(
        pursuit.result.spentTotal.tokensKnown,
        JSON.stringify({
          spentTotal: pursuit.result.spentTotal,
          nodes: events.flatMap((event) =>
            event.kind === 'execution-result' || event.kind === 'settled'
              ? [{ kind: event.kind, id: event.id, spent: event.spent }]
              : [],
          ),
        }),
      ).toBe(true)
      const acceptance = finalizers.filter(
        (row) => Array.isArray(row.delivered) && row.delivered.length === 1,
      )[0]!
      expect(acceptance.budget).toMatchObject({
        reservedTokens: 0,
        tokensLeft: 10000 - acceptedExecutions.size * 5,
      })
      expect(pursuit.result.spentTotal.usdKnown).toBe(false)
      expect(pursuit.result.tree.inFlight).toBe(0)
      expect(abandoned(events)).toHaveLength(0)
    }
    await withFixture('accepted', executables, recoverSteeredChild, { steerAcceptedChild: true })
  }, 45000)

  it('UC8 historical uncertain abandonment remains closed without rewriting or claiming cleanup', async () => {
    await withFixture('historical', executables, async (fixture) => {
      await fixture.wait(
        'original real SDK intent',
        async () => intents(await fixture.events()).length === 1,
      )
      await fixture.killCoordinator()
      const previous = await fixture.events()
      const input = inputs(previous)[0]!
      const oldIdentity = intents(previous)[0]!
      const journal = new FileSpawnJournal(join(fixture.directory, 'run', 'spawn-journal.jsonl'))
      // A compatibility fixture models an ALREADY-CLOSED historical record. It does not invent
      // a provider error or claim that the current implementation should publish this record.
      const historical: Extract<SpawnEvent, { kind: 'execution-abandoned' }> = {
        kind: 'execution-abandoned',
        id: rootId,
        inputSeq: input.seq,
        pendingCause: 'transport',
        failures: 2,
        detail: 'historical unresolved create; physical allocation remains unknown',
        outcome: 'uncertain',
        seq: Math.max(...previous.map((event) => event.seq)) + 1,
        at: new Date().toISOString(),
      }
      await journal.appendEvent(rootId, historical)
      const prefix = await readFile(join(fixture.directory, 'run', 'spawn-journal.jsonl'))
      await fixture.resume()
      await fixture.wait(
        'later historical-compatible invocation admitted',
        async () => intents(await fixture.events()).length >= 2,
      )
      await fixture.killCoordinator()
      const after = await fixture.events()
      expect(after).toContainEqual(historical)
      expect(
        after.filter((event) => event.kind === 'execution-input' && event.seq === input.seq),
      ).toEqual([input])
      expect(intents(after).at(-1)?.idempotencyKey).not.toBe(oldIdentity.idempotencyKey)
      expect(
        (await readFile(join(fixture.directory, 'run', 'spawn-journal.jsonl'))).subarray(
          0,
          prefix.length,
        ),
      ).toEqual(prefix)
      expect(
        (await fixture.state()).requests.filter(
          (row) => row.kind === 'cancel' || row.kind === 'delete',
        ),
      ).toHaveLength(0)
    })
  }, 45000)
})
