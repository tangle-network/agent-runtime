/**
 * A finished manager was refused `submit_result` because a worker that waited for its model seat
 * counted as "still running", with no word on the seat or on when it reopens (agent-runtime#3215).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished } from 'vitest'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { createFileRunContext, createSupervisor } from '../../src/runtime'
import { driverChild } from '../../src/runtime/supervise/driver-executor'
import { ManagerDriveSession } from '../../src/runtime/supervise/manager-drive-session'
import { SeatPauseError } from '../../src/runtime/supervise/seat-chain'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const MINUTE = 60_000
const DEADLINE = 10 * MINUTE

it.each([
  ['reopens within its deadline', MINUTE],
  ['reopens after its deadline', 60 * MINUTE],
])('a worker whose seat %s', { timeout: 60_000 }, async (_when, reopensInMs) => {
  const directory = await mkdtemp(join(tmpdir(), 'seat-submit-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const context = createFileRunContext(directory, { withDriver: true })
  const provider = durableRetainedProvider(join(directory, 'provider.json'))
  const resumeAt = new Date(Date.now() + reopensInMs).toISOString()
  const seat = { harness: 'opencode', provider: 'fixture', model: 'fixture/model' } as const
  const profile = testAgentProfile('seat-worker', {
    harness: 'opencode',
    model: { provider: 'fixture', default: 'fixture/model' },
    seats: [{ ...seat, selector: { kind: 'all-eligible' } }],
  })
  const paused = Promise.withResolvers<void>()
  const worker = driverChild(
    profile,
    {
      name: 'seat-worker',
      async act(task, scope) {
        await new ManagerDriveSession({ backend: 'provider', provider }, 'seat-run').selectSeat(
          {
            profile,
            authoredProfile: profile,
            scope,
            task,
            coordinationMcpUrl: 'http://127.0.0.1/unused',
            coordinationTools: [],
          },
          {
            journal: context.journal,
            rootId: 'root',
            select: async () => {
              throw new SeatPauseError(resumeAt)
            },
            onPause: async (_id, _at, phase) => {
              if (phase === 'paused') paused.resolve()
            },
            onSegment: async () => {},
          },
          'seat-run',
          Date.now,
        )
      },
    },
    context.journal,
  )
  let observed = false
  const result = await createSupervisor().run(
    {
      name: 'root',
      async act(_task, scope) {
        const spawned = scope.spawn(worker, 'wait for a seat', {
          budget: { maxTokens: 50, maxIterations: 5 },
        })
        if (!spawned.ok) throw new Error('the worker was refused')
        await paused.promise
        const { tools } = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent: () => worker,
          perWorker: { maxTokens: 10, maxIterations: 1 },
          deliverable: { check: () => true },
        })
        const call = (name: string, args: object) =>
          tools.find((tool) => tool.name === name)!.handler(args)
        const submitted = await call('submit_result', { result: 'done' })
        if (reopensInMs > DEADLINE) {
          expect(submitted).toMatchObject({ accepted: true })
        } else {
          expect(submitted).toMatchObject({
            accepted: false,
            error: 'open-work',
            running: [{ id: spawned.handle.id, gate: 'seat', resumeAt, willRunInThisRun: true }],
          })
          const { reason } = submitted as { reason: string }
          expect(reason).toContain(`${spawned.handle.id} waits on the seat gate until ${resumeAt}`)
          expect(reason).not.toContain('still running')
          // The advice in the refusal is a way out.
          await call('cancel_worker', { workerId: spawned.handle.id })
          await scope.next()
        }
        observed = true
        spawned.handle.abort('the manager is done')
        return 'done'
      },
    },
    null,
    {
      ...context,
      runId: 'root',
      rootIdentity: {
        profileDigest: canonicalCandidateDigest({ name: 'root' }),
        taskDigest: canonicalCandidateDigest(null),
      },
      budget: { maxTokens: 100, maxIterations: 10, deadlineMs: DEADLINE },
      workerSlots: 1,
    },
  )
  expect(observed, JSON.stringify(result)).toBe(true)
})
