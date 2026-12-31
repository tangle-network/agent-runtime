import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentEnvironment,
  AgentEnvironmentProvider,
} from '@tangle-network/agent-interface/environment-provider'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalCandidateDigest } from '../../src/candidate-execution/digest'
import {
  type EnvironmentDeletion,
  type EnvironmentPresence,
  type EnvironmentTarget,
  NoSettleRecordError,
  reconcileUnconfirmedTeardowns,
} from '../../src/durable/reconcile-unconfirmed-teardowns'
import {
  acquireRunDirectoryLock,
  RunDirectoryLockedError,
  runDirectoryHolderIsLive,
} from '../../src/durable/run-lock'
import { writeSettleRecord } from '../../src/durable/settle-record'
import { bindScopeRetainedOwnerProvider } from '../../src/runtime/supervise/retained-scope-owner'
import { createFileRunContext } from '../../src/runtime/supervise/run-context'
import { createSupervisor } from '../../src/runtime/supervise/supervisor'
import type { SpawnEvent } from '../../src/runtime/supervise/types'
import { forbiddenCheckpointForks } from '../helpers/checkpoint-capture'

const PROVIDER = 'tangle-sandbox'
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function runDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'reconcile-unconfirmed-'))
  dirs.push(dir)
  return dir
}

function target(environmentId: string): EnvironmentTarget {
  return { provider: PROVIDER, environmentId }
}

function node(id: string, environments?: readonly Record<string, string>[]) {
  return {
    id,
    label: id,
    runtime: 'sandbox',
    status: 'down',
    ...(environments === undefined ? {} : { environments }),
  }
}

/** An in-memory provider. Each id is read and deleted directly; nothing lists the fleet. */
function fixturePort(present: readonly string[]) {
  const held = new Set(present)
  const reads: string[] = []
  const deletes: string[] = []
  const port = {
    reads,
    deletes,
    held,
    async read(item: EnvironmentTarget): Promise<EnvironmentPresence> {
      reads.push(item.environmentId)
      if (item.environmentId === 'env-unread') return { state: 'unknown', detail: 'timeout' }
      if (item.environmentId === 'env-throws') throw new Error('socket reset')
      return { state: held.has(item.environmentId) ? 'present' : 'absent' }
    },
    async delete(item: EnvironmentTarget): Promise<EnvironmentDeletion> {
      deletes.push(item.environmentId)
      if (item.environmentId === 'env-stuck')
        return { state: 'unknown', detail: 'delete answered 409' }
      held.delete(item.environmentId)
      return { state: 'deleted' }
    },
  }
  return port
}

/** A cloud root that leaves two environments: the first still has a checkpoint. */
async function settleRootWithTwoEnvironments(dir: string) {
  const runId = 'root'
  const at = new Date(0).toISOString()
  const environment = (id: string): AgentEnvironment => ({
    id,
    provider: PROVIDER,
    status: async () => 'running',
    async *stream() {},
    destroy: async () => {
      throw new Error('409 Conflict: environment is still stopping')
    },
    workspaceBranching: {
      checkpoint: async () => {
        throw new Error('not used')
      },
      lookupCheckpoint: async () => {
        throw new Error('not used')
      },
      deleteCheckpoint: async (request) => ({
        ...request,
        status: 'unknown',
        message: 'deletion not attested',
        retryable: true,
      }),
      ...forbiddenCheckpointForks,
    },
  })
  const provider: AgentEnvironmentProvider = {
    name: PROVIDER,
    capabilities: async () => ({}),
    create: async () => {
      throw new Error('not used')
    },
    get: async (id) => environment(id),
  }
  const { journal, ...context } = createFileRunContext(dir)
  const digest = `sha256:${'a'.repeat(64)}` as const
  const source = (environmentId: string) => ({
    provider: PROVIDER,
    environmentId,
    sessionId: 'root-session',
    executionId: `${environmentId}-execution`,
  })
  /** What the journal holds of one turn that got its environment. */
  const turn = (environmentId: string, seq: number): SpawnEvent[] => {
    const { environmentId: _created, ...identity } = source(environmentId)
    const request = { idempotencyKey: `${environmentId}-key`, turnId: `${environmentId}-turn` }
    return [
      { kind: 'execution-input', id: runId, taskRef: digest, seq, at },
      {
        kind: 'execution-admitted',
        id: runId,
        admission: {
          phase: 'intent',
          ...identity,
          ...request,
          runId,
          requestedProfileDigest: digest,
          requestDigest: digest,
        },
        seq: seq + 1,
        at,
      },
      {
        kind: 'execution-admitted',
        id: runId,
        admission: { phase: 'environment', ...source(environmentId), ...request },
        seq: seq + 2,
        at,
      },
    ]
  }
  const first = 'env-checkpointed'
  const recorded: SpawnEvent[] = [
    ...turn(first, 1),
    {
      kind: 'workspace-checkpoint',
      id: runId,
      provider: PROVIDER,
      environmentId: first,
      checkpoint: {
        checkpointId: 'checkpoint-1',
        provider: PROVIDER,
        source: { runId, ...source(first), requestDigest: digest },
        idempotencyKey: 'checkpoint-1-key',
        requestDigest: digest,
        createdAt: at,
      },
      seq: 4,
      at,
    },
    // The root goes on in a second environment once the first is retired.
    {
      kind: 'environment-teardown',
      id: runId,
      provider: PROVIDER,
      environmentId: first,
      destroyed: false,
      retired: true,
      seq: 5,
      at,
    },
    ...turn('env-left', 6),
  ]
  const result = await createSupervisor<unknown, unknown>().run(
    {
      name: 'root',
      async act(_task, scope) {
        bindScopeRetainedOwnerProvider(scope, provider)
        for (const event of recorded) await journal.appendEvent(runId, event)
        return 'done'
      },
    },
    'root task',
    {
      ...context,
      journal,
      runId,
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest('root task'),
      },
      budget: { maxIterations: 2, maxTokens: 10 },
      retainedAtSettlement: 'release',
      teardownConfirmMs: 0,
    },
  )
  return { result, events: (await journal.loadTree(runId)) ?? [] }
}

describe('reconcileUnconfirmedTeardowns', () => {
  it('finds the environment a cloud root left beside a checkpoint that was not deleted', async () => {
    const dir = await runDir()
    const { result, events } = await settleRootWithTwoEnvironments(dir)
    // The root's release has one row for its environments and one for the checkpoint. Each names
    // the same node, and the run names that node once, with everything.
    const row = {
      id: 'root',
      environments: [target('env-left')],
      kept: [{ ...target('env-checkpointed'), keptFor: 'evidence' }],
      detail: expect.stringMatching(/still stopping; checkpoint cleanup unconfirmed: checkpoint-1/),
    }
    expect(result.teardownUnconfirmed).toMatchObject([row])
    expect(events.filter((event) => event.kind === 'teardown-unconfirmed')).toMatchObject([row])
    await writeSettleRecord(dir, result)
    const port = fixturePort(['env-left', 'env-checkpointed'])
    const swept = await reconcileUnconfirmedTeardowns(dir, port)
    expect(swept.deleted).toEqual([{ nodeId: 'root', ...target('env-left') }])
    expect(port.held).toEqual(new Set(['env-checkpointed']))
  })

  it('refuses a live directory lock and does not read any environment', async () => {
    const dir = await runDir()
    await writeSettleRecord(dir, {
      kind: 'no-winner',
      tree: { root: 'root' },
      teardownUnconfirmed: [node('live', [target('env-live')])],
    })
    const lock = await acquireRunDirectoryLock(dir, 'root')
    const port = fixturePort(['env-live'])
    await expect(reconcileUnconfirmedTeardowns(dir, port)).rejects.toBeInstanceOf(
      RunDirectoryLockedError,
    )
    expect(port.reads).toEqual([])
    expect(port.deletes).toEqual([])
    expect(port.held.has('env-live')).toBe(true)
    await lock.release()
  })

  it('refuses a directory with no settle record and does not read any environment', async () => {
    const dir = await runDir()
    const port = fixturePort(['env-live'])
    await expect(reconcileUnconfirmedTeardowns(dir, port)).rejects.toBeInstanceOf(
      NoSettleRecordError,
    )
    expect(port.reads).toEqual([])
    expect(port.deletes).toEqual([])
  })

  it('reads each unconfirmed id, deletes only what the provider still holds, and releases the lock', async () => {
    const dir = await runDir()
    await writeSettleRecord(dir, {
      kind: 'no-winner',
      tree: { root: 'root' },
      teardownUnconfirmed: [
        node('gone', [target('env-gone')]),
        { ...node('unproven', [target('env-unproven')]), stopUnproven: true },
        node('live', [target('env-live')]),
        node('same', [target('env-live')]),
        node('unread', [target('env-unread')]),
        node('stuck', [target('env-stuck')]),
        node('throws', [target('env-throws')]),
        {
          id: 'kept',
          label: 'kept',
          runtime: 'sandbox',
          status: 'down',
          kept: [{ ...target('env-kept'), keptFor: 'evidence' }],
        },
        {
          id: 'both',
          label: 'both',
          runtime: 'sandbox',
          status: 'down',
          environments: [target('env-both')],
          kept: [{ ...target('env-both'), keptFor: 'resume' }],
        },
        node('intent'),
      ],
    })
    const port = fixturePort(['env-live', 'env-stuck', 'env-kept', 'env-both'])
    const first = await reconcileUnconfirmedTeardowns(dir, port)
    expect(first.confirmed).toEqual([{ nodeId: 'gone', ...target('env-gone') }])
    expect(first.deleted).toEqual([
      { nodeId: 'live', ...target('env-live') },
      { nodeId: 'same', ...target('env-live') },
    ])
    expect(first.unknown).toEqual([
      {
        nodeId: 'unproven',
        ...target('env-unproven'),
        detail: expect.stringMatching(/not found.*it may still be running/),
      },
      { nodeId: 'unread', ...target('env-unread'), detail: 'timeout' },
      { nodeId: 'stuck', ...target('env-stuck'), detail: 'delete answered 409' },
      { nodeId: 'throws', ...target('env-throws'), detail: 'socket reset' },
      { nodeId: 'intent', detail: 'no environment id' },
    ])
    expect(port.reads).toEqual([
      'env-gone',
      'env-unproven',
      'env-live',
      'env-unread',
      'env-stuck',
      'env-throws',
    ])
    expect(port.deletes).toEqual(['env-live', 'env-stuck'])
    expect(port.held.has('env-kept')).toBe(true)
    expect(port.held.has('env-both')).toBe(true)
    expect(port.held.has('env-live')).toBe(false)
    expect((await runDirectoryHolderIsLive(dir)).live).toBe(false)

    const second = await reconcileUnconfirmedTeardowns(dir, port)
    expect(second.confirmed.map((row) => row.nodeId)).toEqual(['gone', 'live', 'same'])
    expect(second.deleted).toEqual([])
    expect(port.deletes).toEqual(['env-live', 'env-stuck', 'env-stuck'])
  })

  it('does not delete when the settle record is corrupt', async () => {
    const dir = await runDir()
    await writeFile(join(dir, 'result.json'), '{"kind":"no-winner"}\n')
    const port = fixturePort(['env-live'])
    await expect(reconcileUnconfirmedTeardowns(dir, port)).rejects.toThrow(/not a settle record/)
    expect(port.reads).toEqual([])
    expect(port.deletes).toEqual([])
    expect((await runDirectoryHolderIsLive(dir)).live).toBe(false)
  })
})
