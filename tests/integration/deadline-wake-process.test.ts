import { once } from 'node:events'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { supervisePursuit } from '../../src/durable'
import { FileSpawnJournal } from '../../src/durable/spawn-journal/journal-store'
import { connectHttpMcp } from '../../src/runtime/http-mcp-client'
import type { Agent, AgentSpec } from '../../src/runtime/supervise/types'
import { testContinuation } from '../helpers/continuation'
import { physicalState, withInPlaceProcess } from '../helpers/in-place-process-fixture'
import { within } from '../helpers/observable-state'
import { runtimeToolDeclarations, testAgentProfile } from '../kernel/test-agent-profile'

it.skipIf(process.platform === 'win32').for(['wait', 'submit', 'debounce'] as const)(
  'delivers one deadline notice over MCP with admitted live processes (%s)',
  async (mode, { signal }) => {
    await withInPlaceProcess(
      'waiting',
      async (blocking) => {
        const prove = async (workers: (typeof blocking)[]) => {
          const abort = new AbortController()
          const tasks: string[] = []
          const workerIds: string[] = []
          const settledWorkers = new Set<string>()
          const deadlineMs = mode === 'debounce' ? 15_000 : 6_000
          const warningMs = 1_500
          // Freeze the epoch clock while real processes, MCP and teardown use native timers.
          const startedAt = Date.now()
          const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt)
          // Once the manager submits or reaches its cutoff, cleanup needs elapsed time again.
          const resumeAt = (at: number) => {
            const resumedAt = performance.now()
            clock.mockImplementation(() => at + Math.floor(performance.now() - resumedAt))
          }
          let run: ReturnType<typeof supervisePursuit> | undefined
          try {
            run = supervisePursuit(
              testAgentProfile('deadline-root', {
                tools: runtimeToolDeclarations('spawn_worker', 'submit_result'),
              }),
              'wait for the deadline notice',
              {
                pursuitId: 'deadline-proof',
                runId: 'deadline-proof',
                runDir: blocking.directory,
                signal: AbortSignal.any([signal, abort.signal]),
                onCoordinationEvent: (_context, _eventId, { event }) => {
                  if (event.type === 'settled') settledWorkers.add(event.worker.id)
                },
                budget: { maxIterations: 10, maxTokens: 10_000, deadlineMs },
                wake: {
                  deadlineWarningMs: warningMs,
                  heartbeatMs: 60_000,
                  debounceMs: mode === 'debounce' ? deadlineMs : 0,
                },
                continuation: testContinuation({ deadline: 1 }),
                driverRetry: { enabled: false },
                deliverable: {
                  check: (out: unknown) =>
                    (out as { answer?: string } | undefined)?.answer === 'best-so-far',
                },
                makeWorkerAgent: (profile) => {
                  const fixture = workers.find((worker) => worker.profile.name === profile.name)
                  if (!fixture) throw new Error('unknown worker')
                  return {
                    name: profile.name,
                    act: async () => {
                      throw new Error('native executor owns execution')
                    },
                    executorSpec: {
                      profile,
                      harness: null,
                      executorFactory: (_spec, context) => {
                        if (!context.node) throw new Error('Scope attempt missing')
                        return fixture.constructExecutor(context.node.attemptId)
                      },
                    },
                  } satisfies Agent<unknown, unknown> & { executorSpec: AgentSpec }
                },
                driveHarness: async ({
                  coordinationMcpUrl: url,
                  coordinationMcpHeaders: protectedHeaders,
                  task,
                  scope,
                }) => {
                  const connection = await connectHttpMcp({
                    url,
                    protectedHeaders,
                    headers: { connection: 'close' },
                  })
                  const call = async (name: string, args: Record<string, unknown>) =>
                    JSON.parse(await connection.callTool(name, args))
                  try {
                    tasks.push(String(task))
                    if (tasks.length === 1) {
                      for (const worker of workers) {
                        const admitted = await call('spawn_worker', {
                          profile: worker.profile,
                          task: 'remain alive until cancellation',
                        })
                        expect(admitted.workerId).toBeTypeOf('string')
                        workerIds.push(admitted.workerId)
                        scope.signal.throwIfAborted()
                        await Promise.race([
                          worker.ready(),
                          once(scope.signal, 'abort').then(() => {
                            throw scope.signal.reason
                          }),
                        ])
                        expect(physicalState(worker.readyValue!)).toMatchObject({
                          leaderPresent: true,
                          childPresent: true,
                          groupPresent: true,
                        })
                      }
                      expect(
                        await call('submit_result', { result: { answer: 'too-early' } }),
                      ).toMatchObject({ accepted: false, error: 'open-work' })
                      const warningAt = scope.budget.deadlineMs - warningMs
                      if (mode === 'debounce') {
                        process.kill(-workers[1]!.readyValue!.leader, 'SIGTERM')
                        await expect.poll(() => scope.view.inFlight).toBe(1)
                        // The queued settlement must ride the debounce capped at the warning.
                        clock.mockReturnValue(warningAt - 1)
                      } else {
                        clock.mockReturnValue(warningAt)
                      }
                      return
                    }
                    expect(String(task)).toContain("The run's deadline is in")
                    expect(String(task)).toContain('Submit your best result now with submit_result')
                    expect(String(task)).toContain(`Workers running: ${workerIds[0]}`)
                    expect(physicalState(blocking.readyValue!)).toMatchObject({
                      leaderPresent: true,
                      childPresent: true,
                      groupPresent: true,
                    })
                    if (mode === 'debounce') {
                      expect(settledWorkers.has(workerIds[1]!)).toBe(true)
                      expect(physicalState(workers[1]!.readyValue!)).toMatchObject({
                        leaderPresent: false,
                        childPresent: false,
                        groupPresent: false,
                      })
                    }
                    expect(scope.signal.aborted).toBe(false)
                    if (mode === 'wait') {
                      const expired = once(scope.signal, 'abort')
                      resumeAt(scope.budget.deadlineMs)
                      await expired
                    } else {
                      expect(
                        await call('submit_result', { result: { answer: 'best-so-far' } }),
                      ).toMatchObject({ accepted: true })
                      resumeAt(Date.now())
                    }
                  } finally {
                    await connection.close()
                  }
                },
              },
            )
            const { result } = await run
            expect(tasks, JSON.stringify(result)).toHaveLength(2)
            if (mode === 'wait')
              expect(result).toMatchObject({ kind: 'no-winner', reason: 'deadline' })
            else expect(result).toMatchObject({ kind: 'winner', out: { answer: 'best-so-far' } })
            const events = await new FileSpawnJournal(
              join(blocking.directory, 'spawn-journal.jsonl'),
            ).loadTree('deadline-proof')
            for (const id of workerIds)
              expect(
                events?.filter((event) => event.kind === 'spawned' && event.id === id),
              ).toHaveLength(1)
            for (const worker of workers) {
              await within(worker.executor.teardown('infinity'))
              expect(physicalState(worker.readyValue!)).toEqual({
                leaderPresent: false,
                childPresent: false,
                groupPresent: false,
                inputPresent: false,
              })
            }
          } finally {
            clock.mockRestore()
            abort.abort(new Error('deadline process proof cleanup'))
            await run?.catch(() => undefined)
          }
        }
        if (mode === 'debounce')
          await withInPlaceProcess(
            'waiting',
            (finishing) => prove([blocking, finishing]),
            'finishing',
          )
        else await prove([blocking])
      },
      'blocking',
    )
  },
)
