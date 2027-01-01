/**
 * A finished manager was refused `submit_result` because a worker that waited for its model seat
 * counted as "still running", with no word on the seat or on when it reopens (agent-runtime#3215).
 * Another sent such workers 7 steers, was told of no gate, and was not woken for one.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalCandidateDigest } from '@tangle-network/agent-interface'
import { expect, it, onTestFinished } from 'vitest'
import type { ManagerWake } from '../../src/mcp/tools/coordination-events'
import { createCoordinationTools } from '../../src/mcp/tools/coordination-manager'
import { createFileRunContext, createSupervisor } from '../../src/runtime'
import { driverChild } from '../../src/runtime/supervise/driver-executor'
import { ManagerDriveSession } from '../../src/runtime/supervise/manager-drive-session'
import { SeatPauseError } from '../../src/runtime/supervise/seat-chain'
import { durableRetainedProvider } from '../helpers/durable-retained-provider'
import { testAgentProfile } from '../kernel/test-agent-profile'

const MINUTE = 60_000
const DEADLINE = 10 * MINUTE

interface Case {
  readonly reopensInMs: number
  /** The worker's own time box, when it is shorter than the run. */
  readonly timeBoxMs?: number
  /** The time box stops the worker rather than telling it. */
  readonly stops?: true
  /** The seat really reopens, and the worker works on. */
  readonly works?: true
  /** The manager may not finish without it. */
  readonly open: boolean
}

it.each<[string, Case]>([
  ['reopens within its deadline', { reopensInMs: MINUTE, open: true }],
  ['reopens after its deadline', { reopensInMs: 60 * MINUTE, open: false }],
  [
    'reopens after its own time box and before the deadline',
    { reopensInMs: 3_000, timeBoxMs: 500, works: true, open: true },
  ],
  [
    'reopens after the time box that stops it',
    { reopensInMs: 2 * MINUTE, timeBoxMs: MINUTE, stops: true, open: false },
  ],
])('a worker whose seat %s', { timeout: 60_000 }, async (_when, expected) => {
  const { reopensInMs, timeBoxMs, stops, works, open } = expected
  const directory = await mkdtemp(join(tmpdir(), 'seat-submit-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const context = createFileRunContext(directory, { withDriver: true })
  const provider = durableRetainedProvider(join(directory, 'provider.json'))
  // Counted from the worker's first ask, however late a busy host lets it ask.
  let resumeAt: string | undefined
  const seat = { harness: 'opencode', provider: 'fixture', model: 'fixture/model' } as const
  const profile = testAgentProfile('seat-worker', {
    harness: 'opencode',
    model: { provider: 'fixture', default: 'fixture/model' },
    seats: [{ ...seat, selector: { kind: 'all-eligible' } }],
  })
  const paused = Promise.withResolvers<void>()
  const worked = Promise.withResolvers<number>()
  /** The manager has read what it is told of a worker whose seat is closed. */
  const checked = Promise.withResolvers<void>()
  const worker = driverChild(
    profile,
    {
      name: 'seat-worker',
      // It takes the message at its time box, as a real manager does.
      deliver: () => true,
      async act(task, scope) {
        const session = new ManagerDriveSession({ backend: 'provider', provider }, 'seat-run')
        try {
          await session.selectSeat(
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
                const first = resumeAt === undefined
                resumeAt ??= new Date(Date.now() + reopensInMs).toISOString()
                if (first || !works) throw new SeatPauseError(resumeAt)
                await checked.promise
                return { seat: 'local-seat', backend: { backend: 'provider', provider } }
              },
              onPause: async (_id, _at, phase) => {
                if (phase === 'paused') paused.resolve()
              },
              onSegment: async () => {},
            },
            'seat-run',
            Date.now,
          )
          worked.resolve(Date.now())
        } finally {
          await session.closeSeatSegment('completed')
        }
      },
    },
    context.journal,
  )
  let observed = false
  let workerId = ''
  let submitted: unknown
  let steered: unknown
  let wake: ManagerWake | undefined
  const result = await createSupervisor().run(
    {
      name: 'root',
      async act(_task, scope) {
        const { tools, awaitWake } = createCoordinationTools({
          scope,
          blobs: context.blobs,
          makeWorkerAgent: () => worker,
          perWorker: {
            maxTokens: 50,
            maxIterations: 5,
            ...(timeBoxMs === undefined ? {} : { deadlineMs: timeBoxMs }),
          },
          deliverable: { check: () => true },
        })
        const call = (name: string, args: object) =>
          tools.find((tool) => tool.name === name)!.handler(args)
        const spawnedAt = Date.now()
        const spawned = await call('spawn_worker', { profile, task: 'wait for a seat' })
        expect(spawned).toMatchObject({ workerId: expect.any(String) })
        workerId = (spawned as { workerId: string }).workerId
        await paused.promise
        // Runtime's note about the worker is unread here, and holds up no submission.
        try {
          submitted = await call('submit_result', { result: 'done' })
          steered = await call('steer_agent', { workerId, instruction: 'go on without it' })
          wake = await awaitWake({ signal: scope.signal, heartbeatMs: 300, debounceMs: 0 })
        } finally {
          checked.resolve()
        }
        if (!works) {
          // The advice in the refusal is a way out.
          expect(await call('cancel_worker', { workerId })).not.toHaveProperty('error')
        } else if (!(submitted as { accepted: boolean }).accepted) {
          // The refusal was right: the worker works on after its time box.
          expect(await worked.promise).toBeGreaterThan(spawnedAt + timeBoxMs!)
        }
        await scope.next()
        observed = true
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
      ...(stops ? { deadlineCheckIn: false } : {}),
    },
  )
  expect(observed, JSON.stringify(result)).toBe(true)
  expect(steered).toMatchObject({
    delivered: true,
    gate: 'seat',
    resumeAt,
    willRunInThisRun: open,
    ...(open ? {} : { waitNote: expect.stringContaining('will not run in this run') }),
  })
  if (!open) {
    expect(submitted).toMatchObject({ accepted: true })
    expect(wake).toMatchObject({
      reason: 'events',
      events: [
        {
          fromWorker: workerId,
          findings: { state: 'waiting-for-seat', gate: 'seat', resumeAt, willRunInThisRun: false },
        },
      ],
    })
    return
  }
  // A worker that goes on by itself costs its manager no wake.
  expect(wake).toMatchObject({ events: [] })
  expect(submitted).toMatchObject({
    accepted: false,
    error: 'open-work',
    running: [{ id: workerId, gate: 'seat', resumeAt, willRunInThisRun: true }],
  })
  const { reason } = submitted as { reason: string }
  expect(reason).toContain(`${workerId} waits on the seat gate until ${resumeAt}`)
  expect(reason).not.toContain('still running')
})
