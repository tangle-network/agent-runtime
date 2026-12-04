import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { SandboxError } from '@tangle-network/sandbox'
import { expect, it, onTestFinished } from 'vitest'
import { supervisePursuit } from '../../src/durable/supervise-pursuit'
import type { DriverAttemptRecord } from '../../src/runtime/supervise/driver-attempt-evidence'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { nativeSeatProvider } from '../helpers/native-seat-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

function ofKind<K extends SpawnEvent['kind']>(
  events: readonly SpawnEvent[],
  kind: K,
): Array<Extract<SpawnEvent, { kind: K }>> {
  return events.filter((event): event is Extract<SpawnEvent, { kind: K }> => event.kind === kind)
}

const DELETED = 'Snapshot not found — The requested snapshot was deleted'

/**
 * A settled pursuit reopened with its root box still running, or gone.
 *
 * Record: Discovery run real-work-benchmark-20261129b (Runtime 10.0.22 on Tangle Sandbox,
 * retention preserve). Its root driver's turns failed (spawn journal rows 358 and 365) and the run
 * settled. The settlement release deleted the root's two newest checkpoints at
 * 20:37:59-20:38:00Z (rows 367-368). Sandbox answered both deletes 200 and removed both, but
 * answered the first one's outcome `unknown`, which Runtime journaled as unconfirmed. At 20:45Z,
 * `disco resume --reopen` found the box, lost its session, and retired the box (row 383). It then
 * created a new box from that unconfirmed checkpoint, the newest one the journal did not show as
 * deleted. Sandbox refused the create with HTTP 404 "Snapshot not found — The requested snapshot
 * was deleted" (row 388), and the run's workspace was lost, the builder's state.json with it.
 *
 * The provider is the offline native seat with a workspace per box, the real coordination
 * listener (each call it serves takes the owner's checkpoint), and Sandbox's checkpoint
 * semantics: a delete removes the checkpoint even when its answer is `unknown`, and a create from
 * a removed checkpoint is refused as above.
 * - keeps: settlement with `retainRestorePoint` keeps the root's restore point and
 *   box; the box is gone by the reopen, which restores the checkpoint in a new box.
 * - survives: the same settlement, and the box is still running at the reopen, which continues in
 *   it.
 * - release: the default settlement keeps nothing, and the reopen never creates from the
 *   checkpoint whose delete was answered `unknown`; it starts in a fresh box.
 */
it.each([
  'keeps',
  'survives',
  'release',
  'resume_generation_unconfirmed',
  'held batch',
  'mismatched acknowledgement',
  'snapshot_delete_in_flight',
  'transient',
] as const)(
  'a reopened pursuit continues its root workspace and never restores a deleted checkpoint (%s)',
  async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'settled-restore-point-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const runId = 'settled-restore-point'
    const runDir = join(directory, 'run')
    // first: the segment whose driver fails and settles. gone: the first box no longer exists.
    let phase: 'first' | 'gone' = 'first'
    let clockOffset = 0
    let port = 0
    let token = ''
    const files = new Map<string, Map<string, string>>()
    const filesOf = (id: string) => {
      const held = files.get(id) ?? new Map<string, string>()
      files.set(id, held)
      return held
    }
    let taken = 0
    const checkpoints = new Map<string, ReadonlyMap<string, string>>()
    const deleted: string[] = []
    const deleteCalls: string[] = []
    const singleHold = mode === 'resume_generation_unconfirmed'
    const held = singleHold || mode === 'held batch'
    const survivesReopen = mode === 'survives' || singleHold
    const savedState = mode === 'release' ? undefined : singleHold ? '{"stage":1}' : '{"stage":2}'
    const refusedCleanup =
      held ||
      mode === 'mismatched acknowledgement' ||
      mode === 'snapshot_delete_in_flight' ||
      mode === 'transient'
    const optedIn: boolean[] = []
    const creates: Array<{ environmentId: string; checkpointId?: string }> = []
    const dispatched: Array<{ environmentId: string; state: string | undefined }> = []
    const attempts: DriverAttemptRecord[] = []
    let firstBox: string | undefined
    let firstTurn: Promise<void> | undefined

    const journal = async () =>
      (await createFileRunContext(runDir).journal.loadTree(runId)) ?? ([] as SpawnEvent[])
    const rootCheckpoints = async () =>
      ofKind(await journal(), 'workspace-checkpoint').filter((event) => event.id === runId)
    // What a failure message shows: each box, checkpoint, delete, teardown and driver attempt.
    const field = (value: unknown, ...path: string[]): unknown =>
      path.reduce<unknown>(
        (at, key) =>
          at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined,
        value,
      )
    const told = [
      'execution-admitted',
      'environment-teardown',
      'workspace-checkpoint',
      'workspace-checkpoint-cleanup',
      'driver-attempt',
      'reopened',
      'root-reentered',
    ]
    const story = async () =>
      JSON.stringify({
        creates,
        events: (await journal())
          .filter((event) => told.includes(event.kind))
          .map((event) =>
            [
              event.kind,
              field(event, 'admission', 'phase'),
              field(event, 'environmentId') ??
                field(event, 'admission', 'environmentId') ??
                field(event, 'admission', 'controlRef', 'environmentId'),
              field(event, 'checkpoint', 'checkpointId') ?? field(event, 'checkpointId'),
              field(event, 'destroyed') ?? field(event, 'confirmed'),
              String(
                field(event, 'detail') ??
                  field(event, 'refused') ??
                  field(event, 'record', 'error') ??
                  '',
              ).slice(0, 160),
            ].filter((part) => part !== undefined && part !== ''),
          ),
      })
    // One coordination call, as the builder's tool calls make them.
    const coordinate = async () => {
      const response = await fetch(`http://127.0.0.1:${port}/manager`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `read-${Date.now()}`,
          method: 'tools/call',
          params: { name: 'read_journal', arguments: {} },
        }),
      })
      await response.arrayBuffer()
    }
    const untilCheckpoints = async (count: number) => {
      for (let waited = 0; (await rootCheckpoints()).length < count; waited += 20) {
        if (waited > 10_000) throw new Error(`workspace checkpoint ${count} was never journaled`)
        await coordinate()
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    // The builder saves its state twice, a checkpoint after each; the second supersedes the first.
    const firstTurnWork = async (environmentId: string) => {
      filesOf(environmentId).set('state.json', '{"stage":1}')
      await untilCheckpoints(1)
      if (mode === 'resume_generation_unconfirmed') return
      clockOffset += 61_000
      filesOf(environmentId).set('state.json', '{"stage":2}')
      await untilCheckpoints(2)
      if (refusedCleanup) {
        clockOffset += 61_000
        await untilCheckpoints(3)
      }
    }

    // The first segment's turns fail as real-work-benchmark-20261129b's did; the reopen's succeed.
    const failing = nativeSeatProvider(directory, { recordOutput: true, success: false })
    const working = nativeSeatProvider(directory, { recordOutput: true })
    const native = () => (phase === 'first' ? failing : working)
    const wrap = (environment: AgentEnvironment): AgentEnvironment => ({
      ...environment,
      read: async (path) => {
        const content = filesOf(environment.id).get(path)
        if (content === undefined) throw new Error(`${path} does not exist`)
        return content
      },
      write: async (path, content) => {
        filesOf(environment.id).set(path, content)
      },
      workspaceBranching: {
        checkpoint: async (request) => {
          taken += 1
          const checkpointId = `checkpoint-${taken}`
          checkpoints.set(checkpointId, new Map(filesOf(environment.id)))
          return {
            status: 'created',
            idempotencyKey: request.idempotencyKey,
            requestDigest: request.requestDigest,
            checkpoint: {
              checkpointId,
              provider: environment.provider,
              source: request.source,
              idempotencyKey: request.idempotencyKey,
              requestDigest: request.requestDigest,
              createdAt: new Date().toISOString(),
            },
          }
        },
        lookupCheckpoint: async (input) => ({ ...input, status: 'not_found' }),
        deleteCheckpoint: async (request, options) => {
          deleteCalls.push(request.targetId)
          if (refusedCleanup && phase === 'first' && request.targetId === 'checkpoint-1') {
            if (held || mode === 'mismatched acknowledgement') {
              optedIn.push(options?.onRetained === 'return')
              return {
                ...request,
                operationId:
                  mode === 'mismatched acknowledgement' ? 'another-operation' : request.operationId,
                status: 'retained',
                httpStatus: 409,
                providerCode: 'RESUME_SNAPSHOT_RETAINED',
                reason: 'resume_generation_unconfirmed',
                message: 'Wait for the platform to confirm the resume generation.',
              }
            }
            if (mode === 'transient') {
              return {
                ...request,
                status: 'transport_failure',
                message: 'temporary upstream failure',
                retryable: true,
              }
            }
            throw new SandboxError('Concurrent snapshot deletion', {
              status: 409,
              code: 'RESUME_SNAPSHOT_RETAINED',
              reason: 'snapshot_delete_in_flight',
            })
          }
          checkpoints.delete(request.targetId)
          deleted.push(request.targetId)
          // Sandbox removes the newest one and answers that it cannot say which.
          const unattested = mode === 'release' && request.targetId === 'checkpoint-2'
          return unattested
            ? { ...request, status: 'unknown', message: 'deletion not attested', retryable: true }
            : { ...request, status: 'deleted' }
        },
        fork: async () => {
          throw new Error('not used')
        },
        lookupFork: async () => {
          throw new Error('not used')
        },
        destroyFork: async () => {
          throw new Error('not used')
        },
      },
      dispatch: async (turn) => {
        dispatched.push({
          environmentId: environment.id,
          state: filesOf(environment.id).get('state.json'),
        })
        return environment.dispatch!(turn)
      },
      session: (id, options) => {
        const session = environment.session!(id, options)
        if (phase !== 'first') return session
        const work = () => {
          firstTurn ??= firstTurnWork(environment.id)
          return firstTurn
        }
        return {
          ...session,
          async *events(eventOptions) {
            await work()
            yield* session.events!(eventOptions)
          },
          result: async () => {
            await work()
            return session.result()
          },
        }
      },
    })
    const provider: AgentEnvironmentProvider = {
      ...working,
      capabilities: async () => ({
        ...(await native().capabilities()),
        create: { runtimeAttachments: { mcp: true }, workspaceCheckpoint: true },
      }),
      create: async (input) => {
        token = input.env?.AGENT_RUNTIME_COORDINATION_TOKEN ?? token
        const checkpointId = input.workspace?.checkpoint?.checkpointId
        creates.push({
          environmentId: '',
          ...(checkpointId === undefined ? {} : { checkpointId }),
        })
        const restored = checkpointId === undefined ? undefined : checkpoints.get(checkpointId)
        if (checkpointId !== undefined && restored === undefined)
          throw Object.assign(new Error(DELETED), { name: 'NotFoundError', status: 404 })
        const environment = await native().create(input)
        creates[creates.length - 1] = {
          environmentId: environment.id,
          ...(checkpointId === undefined ? {} : { checkpointId }),
        }
        if (restored !== undefined) files.set(environment.id, new Map(restored))
        return wrap(environment)
      },
      get: async (id, options) => {
        if (phase === 'gone' && id === firstBox && !survivesReopen) return null
        const environment = await native().get!(id, options)
        return environment && wrap(environment)
      },
    }
    const backend = { backend: 'provider' as const, provider }
    const profile = testAgentProfile('root', {
      harness: 'opencode',
      model: { provider: 'fixture', default: 'fixture/native' },
    })
    const options = {
      pursuitId: runId,
      runId,
      runDir,
      backend,
      driverBackend: backend,
      budget: { maxTokens: 1000, maxIterations: 20 },
      // The first segment settles on its first driver failure, as the record's did after retries.
      driverRetry: { enabled: false },
      continuation: testContinuation(),
      maxDepth: 0,
      now: () => Date.now() + clockOffset,
      ...(mode === 'release' || refusedCleanup ? {} : { retainRestorePoint: true }),
      coordination: {
        authentication: {
          signingKeys: {
            activeKeyId: 'integration',
            keys: { integration: 'integration-secret-'.repeat(4) },
          },
        },
        publicUrl: (address: { port: number }) => {
          port = address.port
          return `http://127.0.0.1:${address.port}/manager`
        },
      },
      finalizer: () => 'done',
      // The reopened builder's work passes in the kept box or a new one, with its saved state
      // wherever it was kept.
      deliverable: {
        check: async (value: unknown) => {
          const last = dispatched.at(-1)
          return (
            value === 'done' &&
            phase === 'gone' &&
            last !== undefined &&
            (last.environmentId === firstBox) === survivesReopen &&
            last.state === savedState
          )
        },
      },
      onDriverAttempt: (record: DriverAttemptRecord) => {
        attempts.push(record)
      },
    }
    const task = 'Continue the builder from its saved state.'

    const first = await supervisePursuit(profile, task, options)
    expect(first.result.kind, JSON.stringify(first.result)).toBe('no-winner')
    expect(attempts.some((record) => record.error?.includes('native fixture work failed'))).toBe(
      true,
    )
    // The first segment ran in one box, and its driver failure settled it there.
    expect(creates, await story()).toHaveLength(1)
    firstBox = creates[0]?.environmentId
    expect(firstBox).toBeTruthy()
    expect((await rootCheckpoints()).map((event) => event.checkpoint.checkpointId)).toEqual([
      'checkpoint-1',
      ...(mode === 'resume_generation_unconfirmed' ? [] : ['checkpoint-2']),
      ...(refusedCleanup && mode !== 'resume_generation_unconfirmed' ? ['checkpoint-3'] : []),
    ])
    const settled = await journal()
    const boxReceipts = ofKind(settled, 'environment-teardown').filter(
      (event) => event.environmentId === firstBox,
    )
    if (refusedCleanup) {
      // With three checkpoints, the first delete belongs to rotation, the rest to settlement.
      const first = mode === 'resume_generation_unconfirmed' ? [] : ['checkpoint-1']
      expect(deleteCalls).toEqual([...first, 'checkpoint-1', ...(held ? [] : ['checkpoint-2'])])
      expect(deleted).toEqual(held ? [] : ['checkpoint-2'])
      expect(checkpoints.has('checkpoint-1')).toBe(true)
      expect(boxReceipts).toMatchObject([{ destroyed: false }])
      const cleanups = ofKind(settled, 'workspace-checkpoint-cleanup')
      if (held) {
        expect(optedIn.every(Boolean)).toBe(true)
        for (const event of cleanups)
          expect(event).toMatchObject({
            checkpointId: 'checkpoint-1',
            confirmed: false,
            refusal: {
              status: 'retained',
              httpStatus: 409,
              providerCode: 'RESUME_SNAPSHOT_RETAINED',
              reason: 'resume_generation_unconfirmed',
            },
            refused: expect.stringContaining('resume_generation_unconfirmed'),
          })
        expect(
          ofKind(settled, 'teardown-unconfirmed')
            .map((event) => event.detail)
            .join(' '),
        ).toContain('resume_generation_unconfirmed')
      }
      if (mode === 'mismatched acknowledgement') {
        expect(cleanups[0]).not.toHaveProperty('refusal')
        expect(cleanups[0]?.refused).toContain('did not match')
        expect(cleanups[0]?.refused).not.toContain('resume_generation_unconfirmed')
      }
      if (mode === 'transient')
        expect(cleanups[0]).toMatchObject({
          refusal: { status: 'transport_failure', retryable: true },
          refused: expect.stringContaining('temporary upstream failure'),
        })
      if (!singleHold) return
    } else if (mode !== 'release') {
      // Settlement deleted the superseded checkpoint and kept the restore point and its box.
      expect(deleted, `the restore point was deleted at settlement: ${await story()}`).toEqual([
        'checkpoint-1',
      ])
      expect(boxReceipts).toMatchObject([
        { destroyed: false, detail: 'kept for reopen: restore point checkpoint-2' },
      ])
      expect(boxReceipts[0]?.retired).toBeUndefined()
      expect(ofKind(settled, 'teardown-unconfirmed')).toEqual([])
    } else {
      // Both were deleted; the newest one's answer could not say so, which keeps the box.
      expect(deleted).toEqual(['checkpoint-1', 'checkpoint-2'])
      expect(
        ofKind(settled, 'workspace-checkpoint-cleanup').map((event) => [
          event.checkpointId,
          event.confirmed,
        ]),
      ).toEqual([
        ['checkpoint-1', true],
        ['checkpoint-2', false],
      ])
    }

    phase = 'gone'
    const createsBefore = creates.length
    const attemptsBefore = attempts.length
    // The reopen retries its driver, as disco's does: its first attempt answers the settled
    // segment's recorded failure, and the retry runs the next turn in the kept box or a new one.
    const reopened = await supervisePursuit(profile, task, {
      ...options,
      driverRetry: { initialBackoffMs: 10, maxBackoffMs: 10 },
      reopen: { operator: 'integration', reason: 'continue the builder', operationId: 'reopen-1' },
    })
    const refused = attempts
      .slice(attemptsBefore)
      .flatMap((record) => (record.error?.includes(DELETED) ? [record.error] : []))
    expect(refused, `the reopen created from a deleted checkpoint: ${await story()}`).toEqual([])
    expect(reopened.result.kind, await story()).toBe('winner')
    // The kept box when it still runs; else one new box, from the kept checkpoint or, with nothing
    // kept, from no checkpoint at all.
    const reopenedCreates = creates.slice(createsBefore)
    if (survivesReopen) expect(reopenedCreates, await story()).toEqual([])
    else
      expect(reopenedCreates, await story()).toEqual([
        {
          environmentId: expect.any(String),
          ...(mode === 'keeps' ? { checkpointId: 'checkpoint-2' } : {}),
        },
      ])
    expect(dispatched.at(-1)).toEqual({
      environmentId: survivesReopen ? firstBox : reopenedCreates[0]?.environmentId,
      state: savedState,
    })
    if (singleHold) {
      const releases = ofKind(await journal(), 'workspace-checkpoint-cleanup').filter(
        (event) => event.environmentId === firstBox && event.checkpointId === 'checkpoint-1',
      )
      expect(releases.map((event) => event.confirmed)).toEqual([false, true])
    }
  },
  240_000,
)
