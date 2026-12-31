import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { createTangleProvider } from '@tangle-network/agent-provider-tangle'
import { Sandbox } from '@tangle-network/sandbox'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  createExecutor,
  createFileRunContext,
  createSupervisor,
  readActiveRetainedNodeControl,
  reconnectRetainedRun,
} from '../../src/runtime'
import {
  type Executables,
  ProcessFixture,
  prepareExecutables,
} from './fixtures/uncertain-create-harness'
import { object, readRecords } from './fixtures/uncertain-create-protocol'

let bundle: string
let executables: Executables
beforeAll(async () => {
  ;({ bundle, executables } = await prepareExecutables())
}, 180_000)
afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true })
})

it.each([
  ['chunk', 'success'],
  ['header', 'success'],
  ['header', 'caller'],
  ['chunk', 'untyped'],
  ['chunk', 'success', 'moved, then its computer is suspended'],
  ['chunk', 'success', 'moved, but its turn reported no native session'],
  ['chunk', 'success', 'moved, then its provider cannot be asked once'],
  ['chunk', 'success', 'not moved, and its session cannot be read'],
  ['chunk', 'success', 'not moved, and its provider cannot be asked'],
] as const)(
  'retains transport continuation authority through SDK HTTP (%s/%s, %s)',
  async (phase, mode, between?: string) => {
    const nextModel = between?.startsWith('moved') ? 'offline-next-model' : undefined
    const continues = mode === 'success'
    const invocations = continues ? 2 : 1
    // This fixture proves the Runtime boundary using a real HTTP peer and work
    // processes. The producer separately proves real OpenCode/local upstream timeouts.
    const fixture = await ProcessFixture.start(
      `json-observation-long-transport-${phase}-${mode}`,
      executables,
      { coordinator: false },
    )
    try {
      // Answer the environment DELETE. Held, each case waited out the Sandbox SDK's 30 s request
      // timeout on the leaf's destroy, then the 5.25 s bound on the supervisor's teardown retry.
      await fixture.control({ finish: true })
      // How many lookups the suspended computer sleeps through; undefined while it runs.
      let sleepsThrough: number | undefined
      // Tangle answers a failed capability request with an environment that controls no run.
      const outage = between?.includes('cannot be asked') ? 'discoveryUnavailable' : 'suspended'
      const suspend = async (lookups: number) => {
        await fixture.control({ [outage]: true })
        sleepsThrough = lookups
      }
      const tangle = createTangleProvider({
        client: new Sandbox({
          apiKey: 'offline-not-a-secret',
          baseUrl: fixture.url,
          platformUrl: fixture.url,
          trustLocalCliAuth: false,
          directExec: false,
        }),
      })
      // This provider wakes a suspended computer on a chosen lookup, and never on a session read.
      const provider: typeof tangle = {
        ...tangle,
        get: async (id, options) => {
          if (sleepsThrough !== undefined && sleepsThrough-- === 0) {
            sleepsThrough = undefined
            await fixture.control({ [outage]: false })
          }
          return tangle.get!(id, options)
        },
      }
      // Long enough for an operator to reach the worker between its two turns.
      const pauseMs = between === undefined ? 1 : 5_000
      const executorFactory = createExecutor({
        backend: 'provider',
        provider,
        unavailablePause: { unavailablePauseMs: pauseMs, maxUnavailablePauseMs: pauseMs },
        ...(between?.startsWith('not moved') && { capacityRetryWindowMs: 100 }),
      })
      const profile = {
        name: 'fetch-pr',
        harness: 'opencode' as const,
        model: { provider: 'offline', default: 'offline-test-model' },
      }
      let deliveredKind: string | undefined
      let committedTokens: number | undefined
      /** What the lead read about its waiting worker. */
      const notes = new Set<string | undefined>()
      const context = createFileRunContext(join(fixture.directory, 'run'))
      const runId = `transport-${phase}-${mode}`
      let changed: Awaited<ReturnType<typeof changeModelBetweenTurns>> | undefined
      const waitBetweenTurns = async () => {
        const target = { journal: context.journal, runId, nodeId: `${runId}:s0` }
        const lastTurn = { ...target, betweenTurns: true }
        await fixture.wait(
          'the refused worker waits between turns',
          async () => (await readActiveRetainedNodeControl(lastTurn))?.turnEnded === true,
        )
        // A reader that does not ask still sees no dispatch in flight.
        expect(await readActiveRetainedNodeControl(target)).toBeNull()
        return (await readActiveRetainedNodeControl(lastTurn))!.controlRef
      }
      const changeModelBetweenTurns = async (model: string) => {
        const run = await waitBetweenTurns()
        const handle = await reconnectRetainedRun({ provider, controlRef: run })
        const request = {
          operationId: 'move-the-refused-worker',
          run,
          modelChange: { model, boundary: 'next_turn' as const },
        }
        const acknowledgement = await handle?.changeModel?.(request)
        expect(acknowledgement).toMatchObject({ status: 'queued' })
        const unreported = between?.includes('no native session')
        if (unreported) await fixture.control({ nativeSessionUnreported: true })
        else await suspend(outage === 'suspended' ? 0 : 1)
        return {
          modelSelection: { request, acknowledgement },
          ...(!unreported && { previousRun: run }),
        }
      }
      await createSupervisor().run(
        {
          name: 'root',
          async act(_task, scope) {
            const spawned = scope.spawn(
              {
                name: 'fetch-pr',
                act: async () => {
                  throw new Error('executor owns execution')
                },
                executorSpec: { profile, harness: null, executorFactory },
              },
              'Complete the original retained task.',
              { budget: { maxIterations: 2, maxTokens: 100 } },
            )
            expect(spawned.ok).toBe(true)
            if (nextModel !== undefined) changed = await changeModelBetweenTurns(nextModel)
            else if (between !== undefined) {
              await waitBetweenTurns()
              // The look for a staged model finds it asleep; the dispatch's own lookup wakes it.
              await suspend(1)
            }
            let settled = false
            const watching = (async () => {
              for (; !settled; await sleep(50)) notes.add(scope.progress(`${runId}:s0`)?.note)
            })()
            const delivered = await scope.next()
            settled = true
            await watching
            deliveredKind = delivered?.kind
            committedTokens = scope.budget.committedTokens
            return 'observed'
          },
        },
        null,
        {
          ...context,
          runId: `transport-${phase}-${mode}`,
          rootIdentity: {
            profileDigest: canonicalCandidateDigest({ name: 'root' }),
            taskDigest: canonicalCandidateDigest(null),
          },
          retainedAtSettlement: 'keep',
          workerSlots: 1,
          teardownConfirmMs: 0,
          budget: { maxIterations: 3, maxTokens: 200 },
          signal: AbortSignal.timeout(30_000),
        },
      )
      const state = await fixture.state()
      const reopened = await createFileRunContext(join(fixture.directory, 'run')).journal.loadTree(
        `transport-${phase}-${mode}`,
      )
      const results = reopened?.filter((row) => row.kind === 'execution-result') ?? []
      if (mode === 'untyped') {
        expect(results[0]).toMatchObject({ outcome: { success: false } })
        expect(results[0]).toHaveProperty(
          'outcome.error',
          expect.stringContaining('SSE read timed out'),
        )
        expect(results[0]).not.toHaveProperty('outcome.failure')
      } else {
        expect(results[0]).toMatchObject({
          outcome: {
            success: false,
            error: expect.stringContaining(
              phase === 'chunk'
                ? 'SSE read timed out'
                : 'Provider response headers timed out after 250ms',
            ),
            failure: { kind: mode === 'caller' ? 'caller' : 'infra', code: 'TRANSPORT_LOST' },
          },
        })
      }
      expect(
        state.runs.every((run) => run.status === 'completed' && run.processResult?.exitCode === 0),
      ).toBe(true)
      expect(deliveredKind).toBe(continues ? 'done' : 'down')
      if (continues) expect(committedTokens).toBe(10)
      expect(state.failures).toEqual([])
      expect(state.boxes).toHaveLength(1)
      expect(state.runs).toHaveLength(invocations)
      expect(new Set(state.runs.map((run) => run.environmentId)).size).toBe(1)
      expect(new Set(state.runs.map((run) => run.sessionId)).size).toBe(1)
      expect(new Set(state.runs.map((run) => run.executionId)).size).toBe(invocations)
      const workers = readRecords(join(fixture.directory, 'json-worker-processes.jsonl'))
      expect(workers).toHaveLength(invocations)
      expect(new Set(workers.map((worker) => worker.pid)).size).toBe(invocations)
      const pauses = reopened?.filter((row) => row.kind === 'paused') ?? []
      expect(pauses).toHaveLength(continues ? 1 : 0)
      if (continues) expect(pauses[0]).toMatchObject({ signal: 'TRANSPORT_LOST' })
      const inputs = reopened?.filter((row) => row.kind === 'execution-input') ?? []
      expect(inputs).toHaveLength(invocations)
      if (between !== undefined) {
        const refused = state.requests.map((row) => row.kind)
        expect(refused.includes('suspended-session-read')).toBe(
          nextModel === undefined && outage === 'suspended',
        )
        expect(refused.includes('capabilities-refused')).toBe(outage === 'discoveryUnavailable')
        // A worker that goes on without an answer says so in its journal.
        const evidence = await Promise.all(
          (reopened ?? []).flatMap((row) =>
            row.kind === 'execution-evidence' ? [context.blobs.get(row.outRef)] : [],
          ),
        )
        const unread = evidence.filter(
          (row) => (row as { kind?: unknown } | undefined)?.kind === 'model-selection-unread',
        )
        expect(unread).toMatchObject(
          nextModel === undefined
            ? [
                {
                  kind: 'model-selection-unread',
                  executionId: state.runs[0]!.executionId,
                  reason: outage === 'suspended' ? 'failed' : 'unanswered',
                },
              ]
            : [],
        )
      }
      if (changed !== undefined) {
        expect(inputs[1]).toMatchObject(changed)
        expect(Object.hasOwn(inputs[1]!, 'previousRun')).toBe('previousRun' in changed)
        expect(state.runs.map((run) => object(run.backend.model ?? {}).model)).toEqual([
          undefined,
          nextModel,
        ])
        if (outage === 'discoveryUnavailable')
          expect([...notes]).toContain(
            'waiting for the provider to say which model the next turn runs on',
          )
      }
      expect(reopened?.filter((row) => row.kind === 'execution-result')).toHaveLength(invocations)
      // The answered DELETE is the leaf's one destroy, and the child's teardown is confirmed.
      expect(state.requests.filter((row) => row.kind === 'delete')).toHaveLength(1)
      expect(state.lost).toEqual([state.boxes[0]!.id])
      expect(reopened?.filter((row) => row.kind === 'teardown-confirmed')).toEqual([
        expect.objectContaining({ id: `transport-${phase}-${mode}:s0` }),
      ])
      expect(
        reopened?.filter(
          (row) =>
            row.kind === 'settled' &&
            row.status === (continues ? 'done' : 'down') &&
            row.id !== `transport-${phase}-${mode}`,
        ),
      ).toHaveLength(1)
      console.info('retained transport SDK boundary', {
        phase,
        mode,
        environments: state.boxes.length,
        invocations: state.runs.length,
        nativeSessions: new Set(state.runs.map((run) => run.sessionId)).size,
        pauses: pauses.length,
      })
    } finally {
      await fixture.captureCheckedFrontier('transport-continuation')
      await fixture.close()
    }
  },
  180_000,
)
